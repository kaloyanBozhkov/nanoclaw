/**
 * NanoClaw Agent Runner
 * Runs inside a container, receives config via stdin, outputs result to stdout
 *
 * Input protocol:
 *   Stdin: Full ContainerInput JSON (read until EOF, like before)
 *   IPC:   Follow-up messages written as JSON files to /workspace/ipc/input/
 *          Files: {type:"message", text:"..."}.json — polled and consumed
 *          Sentinel: /workspace/ipc/input/_close — signals session end
 *
 * Stdout protocol:
 *   Each result is wrapped in OUTPUT_START_MARKER / OUTPUT_END_MARKER pairs.
 *   Multiple results may be emitted (one per agent teams result).
 *   Final marker after loop ends signals completion.
 */

import fs from 'fs';
import path from 'path';
import {
  query,
  HookCallback,
  PreCompactHookInput,
  PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import { fileURLToPath } from 'url';
import { retry } from '@koko420/shared';
import { getNotionAccessToken } from './notion-token.js';
import {
  checkGitSafetyToolUse,
  GIT_SAFETY_RULES,
  GIT_SAFETY_TOOL_MATCHER,
} from './git-safety.js';
import { readRoleFiles, toSubagentDefinitions } from './agent-defs.js';

/** Anthropic's per-image limit is 5MB of base64. */
const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;

// Transient failures worth retrying: rate limits, overloads, and network
// blips. Permanent failures (refusal, auth, dead session) are not matched —
// retrying them just wastes attempts before the same error surfaces.
const RETRYABLE_ERROR =
  /\b(429|5\d\d)\b|rate.?limit|overloaded|timeout|timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed|network|stream (?:error|closed)|premature close/i;

function isRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return RETRYABLE_ERROR.test(msg);
}

interface ContainerInput {
  prompt: string;
  sessionId?: string;
  groupFolder: string;
  chatJid: string;
  isMain: boolean;
  isScheduledTask?: boolean;
  assistantName?: string;
  /** Image file paths (container-relative) to pass as vision input */
  images?: string[];
  /** Block branch-changing git commands. Absent (older host) means on. */
  gitSafety?: boolean;
  /** Optional MCP servers switched off for this chat via /tools. */
  disabledMcpServers?: string[];
  /** Shared CLAUDE.md files above this chat's mounts, enabled via /docs. */
  scopedDocs?: { source: string; content: string }[];
}

interface ContainerOutput {
  status: 'success' | 'error';
  result: string | null;
  newSessionId?: string;
  error?: string;
  /** Liveness ping during long tool calls — host resets idle/hard timers, no result shown to user. */
  heartbeat?: boolean;
}

const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;

interface SessionEntry {
  sessionId: string;
  fullPath: string;
  summary: string;
  firstPrompt: string;
}

interface SessionsIndex {
  entries: SessionEntry[];
}

type ContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: {
        type: 'base64';
        media_type: 'image/png' | 'image/webp' | 'image/gif' | 'image/jpeg';
        data: string;
      };
    };

interface SDKUserMessage {
  type: 'user';
  message: { role: 'user'; content: string | ContentBlock[] };
  parent_tool_use_id: null;
  session_id: string;
}

const IPC_INPUT_DIR = '/workspace/ipc/input';
const IPC_INPUT_CLOSE_SENTINEL = path.join(IPC_INPUT_DIR, '_close');
const IPC_MESSAGES_DIR = '/workspace/ipc/messages';
const IPC_POLL_MS = 500;

/** How long to hold a turn open waiting for an answer to AskUserQuestion. */
const ASK_ANSWER_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Set while the AskUserQuestion bridge is waiting for a reply.
 *
 * The query's own IPC poll and the bridge read the same input directory, and
 * whichever drains first wins. Without this the user's answer would be piped
 * into the message stream as a brand-new turn while the tool call that asked
 * for it sat there unanswered.
 */
let ipcReservedForAnswer = false;

// The model the SDK runs on. Initialized from the spawn-time env var and
// updated live when the host sends a {type:'setmodel'} IPC signal (from the
// /model chat command). Passed as options.model to every query().
let currentModel: string | undefined = process.env.ANTHROPIC_MODEL || undefined;

// Handle to the in-flight query so a model switch can apply mid-run via
// setModel(). Null between queries; the next query() picks up currentModel.
let activeQuery: ReturnType<typeof query> | null = null;

function applyModelSwitch(model: string): void {
  currentModel = model;
  log(`Model switch requested via IPC: ${model}`);
  // Apply to a running query too, taking effect on its next model turn.
  // Fire-and-forget; between turns the next query() reads currentModel.
  activeQuery
    ?.setModel(model)
    .then(() => log(`setModel applied to running query: ${model}`))
    .catch((err) =>
      log(
        `setModel failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
}

// /tools switches pushed live by the host ({type:'setmcp'}). Once set it
// replaces the spawn-time containerInput.disabledMcpServers for the running
// query and every later one in this container.
let disabledMcpOverride: string[] | null = null;

// Set while a query runs: applies a new off-list to it via setMcpServers().
// Null between queries — the next query() reads disabledMcpOverride itself.
let applyMcpToActiveQuery: ((disabled: string[]) => Promise<void>) | null =
  null;

function applyMcpSwitch(disabled: string[]): void {
  disabledMcpOverride = disabled;
  log(`MCP switch requested via IPC; off: ${disabled.join(', ') || 'none'}`);
  applyMcpToActiveQuery?.(disabled).catch((err) =>
    log(
      `MCP switch failed: ${err instanceof Error ? err.message : String(err)}`,
    ),
  );
}

/**
 * Push-based async iterable for streaming user messages to the SDK.
 * Keeps the iterable alive until end() is called, preventing isSingleUserTurn.
 */
class MessageStream {
  private queue: SDKUserMessage[] = [];
  private waiting: (() => void) | null = null;
  private done = false;

  push(text: string): void {
    this.queue.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: '',
    });
    this.waiting?.();
  }

  pushWithImages(text: string, imagePaths: string[]): void {
    const textBlock = { type: 'text' as const, text };
    const content: ContentBlock[] = [textBlock];
    for (const imgPath of imagePaths) {
      try {
        if (!fs.existsSync(imgPath)) {
          log(`Image not found: ${imgPath}`);
          continue;
        }
        const data = fs.readFileSync(imgPath).toString('base64');
        // The API rejects the whole message over one oversized image.
        if (data.length > MAX_IMAGE_BASE64) {
          log(`Image too large for the API, skipped: ${imgPath}`);
          textBlock.text += `\n[Image ${path.basename(imgPath)} was too large to view — it is at ${imgPath}]`;
          continue;
        }
        const ext = path.extname(imgPath).toLowerCase();
        const mediaType =
          ext === '.png'
            ? 'image/png'
            : ext === '.webp'
              ? 'image/webp'
              : ext === '.gif'
                ? 'image/gif'
                : 'image/jpeg';
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: mediaType, data },
        });
        log(`Loaded image: ${imgPath} (${mediaType})`);
      } catch (err) {
        log(`Failed to load image ${imgPath}: ${err}`);
      }
    }
    this.queue.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: '',
    });
    this.waiting?.();
  }

  end(): void {
    this.done = true;
    this.waiting?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.done) return;
      await new Promise<void>((r) => {
        this.waiting = r;
      });
      this.waiting = null;
    }
  }
}

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

function writeOutput(output: ContainerOutput): void {
  console.log(OUTPUT_START_MARKER);
  console.log(JSON.stringify(output));
  console.log(OUTPUT_END_MARKER);
}

/**
 * Emit a liveness marker every HEARTBEAT_INTERVAL_MS while a query is running.
 * The host parses this marker and resets the container hard timeout + host idle
 * timer, so long-running tool calls (E2E tests, big builds) don't get killed.
 */
function startHeartbeat(): () => void {
  const id = setInterval(() => {
    writeOutput({ status: 'success', result: null, heartbeat: true });
  }, HEARTBEAT_INTERVAL_MS);
  return () => clearInterval(id);
}

function log(message: string): void {
  console.error(`[agent-runner] ${message}`);
}

/**
 * Keep a dead pipe from taking the process down before the real error is told.
 *
 * When the SDK's CLI subprocess exits — which is exactly what a failed session
 * resume makes it do — anything still writing to its stdin raises EPIPE on a
 * socket nobody is listening to. Node turns that into an uncaught 'error' event
 * and kills us mid-throw, so the actual failure never reaches stdout and the
 * host only ever saw a stack trace. The pipe being gone is not news here: the
 * query is already failing and its error is on its way up.
 */
process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
    log(`Ignoring ${err.code} from a transport whose peer has already exited`);
    return;
  }
  log(`Uncaught exception: ${err?.stack || String(err)}`);
  writeOutput({
    status: 'error',
    result: null,
    error: `Uncaught exception: ${err?.message || String(err)}`,
  });
  process.exit(1);
});

function getSessionSummary(
  sessionId: string,
  transcriptPath: string,
): string | null {
  const projectDir = path.dirname(transcriptPath);
  const indexPath = path.join(projectDir, 'sessions-index.json');

  if (!fs.existsSync(indexPath)) {
    log(`Sessions index not found at ${indexPath}`);
    return null;
  }

  try {
    const index: SessionsIndex = JSON.parse(
      fs.readFileSync(indexPath, 'utf-8'),
    );
    const entry = index.entries.find((e) => e.sessionId === sessionId);
    if (entry?.summary) {
      return entry.summary;
    }
  } catch (err) {
    log(
      `Failed to read sessions index: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return null;
}

/**
 * Archive the full transcript to conversations/ before compaction.
 */
function createPreCompactHook(assistantName?: string): HookCallback {
  return async (input, _toolUseId, _context) => {
    const preCompact = input as PreCompactHookInput;
    const transcriptPath = preCompact.transcript_path;
    const sessionId = preCompact.session_id;

    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      log('No transcript found for archiving');
      return {};
    }

    try {
      const content = fs.readFileSync(transcriptPath, 'utf-8');
      const messages = parseTranscript(content);

      if (messages.length === 0) {
        log('No messages to archive');
        return {};
      }

      const summary = getSessionSummary(sessionId, transcriptPath);
      const name = summary ? sanitizeFilename(summary) : generateFallbackName();

      const conversationsDir = '/workspace/group/conversations';
      fs.mkdirSync(conversationsDir, { recursive: true });

      const date = new Date().toISOString().split('T')[0];
      const filename = `${date}-${name}.md`;
      const filePath = path.join(conversationsDir, filename);

      const markdown = formatTranscriptMarkdown(
        messages,
        summary,
        assistantName,
      );
      fs.writeFileSync(filePath, markdown);

      log(`Archived conversation to ${filePath}`);
    } catch (err) {
      log(
        `Failed to archive transcript: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {};
  };
}

function sanitizeFilename(summary: string): string {
  return summary
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
}

function generateFallbackName(): string {
  const time = new Date();
  return `conversation-${time.getHours().toString().padStart(2, '0')}${time.getMinutes().toString().padStart(2, '0')}`;
}

interface ParsedMessage {
  role: 'user' | 'assistant';
  content: string;
}

function parseTranscript(content: string): ParsedMessage[] {
  const messages: ParsedMessage[] = [];

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === 'user' && entry.message?.content) {
        const text =
          typeof entry.message.content === 'string'
            ? entry.message.content
            : entry.message.content
                .map((c: { text?: string }) => c.text || '')
                .join('');
        if (text) messages.push({ role: 'user', content: text });
      } else if (entry.type === 'assistant' && entry.message?.content) {
        const textParts = entry.message.content
          .filter((c: { type: string }) => c.type === 'text')
          .map((c: { text: string }) => c.text);
        const text = textParts.join('');
        if (text) messages.push({ role: 'assistant', content: text });
      }
    } catch {}
  }

  return messages;
}

function formatTranscriptMarkdown(
  messages: ParsedMessage[],
  title?: string | null,
  assistantName?: string,
): string {
  const now = new Date();
  const formatDateTime = (d: Date) =>
    d.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });

  const lines: string[] = [];
  lines.push(`# ${title || 'Conversation'}`);
  lines.push('');
  lines.push(`Archived: ${formatDateTime(now)}`);
  lines.push('');
  lines.push('---');
  lines.push('');

  for (const msg of messages) {
    const sender = msg.role === 'user' ? 'User' : assistantName || 'Assistant';
    const content =
      msg.content.length > 2000
        ? msg.content.slice(0, 2000) + '...'
        : msg.content;
    lines.push(`**${sender}**: ${content}`);
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Check for _close sentinel.
 */
function shouldClose(): boolean {
  if (fs.existsSync(IPC_INPUT_CLOSE_SENTINEL)) {
    try {
      fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL);
    } catch {
      /* ignore */
    }
    return true;
  }
  return false;
}

/**
 * Background tasks (subagents, backgrounded Bash) still running in the current
 * query. Replaced wholesale by every `background_tasks_changed` message, as the
 * SDK asks. Closing the container while this is non-empty kills them
 * mid-tool-call and hands each one Claude Code's "The user doesn't want to take
 * this action right now. STOP…" text, which the agent then reads as the user
 * telling it to stop.
 */
let liveBackgroundTasks = new Set<string>();

/**
 * Ending the input stream doesn't stop the CLI at once — it finishes the turn
 * in flight — but every tool call made after it is cancelled with that same
 * STOP text, because the hook round-trip needs the stream. So a close also
 * waits for the main agent to finish its turn and stay quiet this long: the
 * last background task ending queues a notification that starts a new turn
 * a moment later.
 */
const CLOSE_QUIET_MS = 15 * 1000;

/**
 * Stop holding a close once the query has been silent this long — a task that
 * never settles. Measured from the last SDK message, not from the close
 * request: a healthy autonomous run can keep agents busy for hours.
 */
const CLOSE_STALL_CAP_MS = 45 * 60 * 1000;

/**
 * Drain all pending IPC input messages.
 * Returns messages found, or empty array.
 */
interface IpcMessage {
  text: string;
  images?: string[];
}

function drainIpcInput(): IpcMessage[] {
  try {
    fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });
    const files = fs
      .readdirSync(IPC_INPUT_DIR)
      .filter((f) => f.endsWith('.json'))
      .sort();

    const messages: IpcMessage[] = [];
    for (const file of files) {
      const filePath = path.join(IPC_INPUT_DIR, file);
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        fs.unlinkSync(filePath);
        if (data.type === 'message' && data.text) {
          messages.push({ text: data.text, images: data.images });
        } else if (data.type === 'setmodel' && data.model) {
          // Live model switch from the /model chat command.
          applyModelSwitch(data.model);
        } else if (data.type === 'setmcp' && Array.isArray(data.disabled)) {
          // Live MCP server switch from the /tools chat command.
          applyMcpSwitch(data.disabled);
        }
      } catch (err) {
        log(
          `Failed to process input file ${file}: ${err instanceof Error ? err.message : String(err)}`,
        );
        try {
          fs.unlinkSync(filePath);
        } catch {
          /* ignore */
        }
      }
    }
    return messages;
  } catch (err) {
    log(`IPC drain error: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Wait for a new IPC message or _close sentinel.
 * Returns the messages as a single string, or null if _close.
 */
function waitForIpcMessage(): Promise<IpcMessage | null> {
  return new Promise((resolve) => {
    const poll = () => {
      if (shouldClose()) {
        resolve(null);
        return;
      }
      const messages = drainIpcInput();
      if (messages.length > 0) {
        // Merge all drained messages into one
        const text = messages.map((m) => m.text).join('\n');
        const images = messages.flatMap((m) => m.images || []);
        resolve({ text, images: images.length > 0 ? images : undefined });
        return;
      }
      setTimeout(poll, IPC_POLL_MS);
    };
    poll();
  });
}

/**
 * Send a message to the chat, the same way the nanoclaw MCP `send_message`
 * tool does — the host watches this directory and delivers what lands there.
 */
function sendChatMessage(
  chatJid: string,
  groupFolder: string,
  text: string,
): void {
  fs.mkdirSync(IPC_MESSAGES_DIR, { recursive: true });
  const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
  const filepath = path.join(IPC_MESSAGES_DIR, filename);
  const tempPath = `${filepath}.tmp`;
  fs.writeFileSync(
    tempPath,
    JSON.stringify(
      {
        type: 'message',
        chatJid,
        text,
        groupFolder,
        timestamp: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  fs.renameSync(tempPath, filepath);
}

/**
 * Wait for the user's reply to a question, without consuming `_close`.
 *
 * The sentinel is left on disk deliberately: the query loop owns shutdown, and
 * swallowing it here would leave the container running after the host asked it
 * to stop.
 */
function waitForAnswer(
  timeoutMs: number,
): Promise<
  { status: 'answered'; message: IpcMessage } | { status: 'closed' | 'timeout' }
> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const poll = () => {
      if (fs.existsSync(IPC_INPUT_CLOSE_SENTINEL)) {
        resolve({ status: 'closed' });
        return;
      }
      const messages = drainIpcInput();
      if (messages.length > 0) {
        const text = messages.map((m) => m.text).join('\n');
        const images = messages.flatMap((m) => m.images || []);
        resolve({
          status: 'answered',
          message: { text, images: images.length > 0 ? images : undefined },
        });
        return;
      }
      if (Date.now() >= deadline) {
        resolve({ status: 'timeout' });
        return;
      }
      setTimeout(poll, IPC_POLL_MS);
    };
    poll();
  });
}

interface AskQuestion {
  question?: string;
  header?: string;
  multiSelect?: boolean;
  options?: { label?: string; description?: string }[];
}

/** Render AskUserQuestion's input as something answerable in a chat message. */
function formatQuestionsForChat(questions: AskQuestion[]): string {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const lines: string[] = [];

  questions.forEach((q, qi) => {
    const n = qi + 1;
    const heading = q.header ? `${n}. *${q.header}*` : `${n}.`;
    lines.push(heading);
    lines.push(q.question || '');
    for (const [oi, opt] of (q.options || []).entries()) {
      const bullet = `${n}${letters[oi] || oi + 1}`;
      const desc = opt.description ? ` — ${opt.description}` : '';
      lines.push(`   ${bullet}) ${opt.label || ''}${desc}`);
    }
    if (q.multiSelect) lines.push('   _(pick as many as apply)_');
    lines.push('');
  });

  const hint =
    questions.length > 1
      ? 'Reply in one message — e.g. "1a, 2b" — or just say it in your own words.'
      : 'Reply with an option (e.g. "1a") or just say it in your own words.';
  lines.push(hint);

  return lines.join('\n');
}

/**
 * Make AskUserQuestion work on channels that have no widget to render it.
 *
 * Left alone, the tool fails instantly with "Answer questions?" and the
 * question text — which lives inside the tool input — never leaves the
 * container, so the chat goes quiet and the agent carries on unanswered. This
 * hook forwards the questions as an ordinary message, waits for the reply, and
 * hands it back as the tool's result. Denying is how a PreToolUse hook returns
 * content to the model; the wording matters more than the verdict.
 */
function createAskUserQuestionHook(
  chatJid: string,
  groupFolder: string,
): HookCallback {
  return async (input) => {
    const toolInput = (input as PreToolUseHookInput).tool_input as {
      questions?: AskQuestion[];
    };
    const questions = toolInput?.questions || [];

    if (questions.length === 0) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            'AskUserQuestion is unavailable on this channel. Ask your question as a normal message instead.',
        },
      };
    }

    log(`AskUserQuestion intercepted (${questions.length} question(s))`);
    sendChatMessage(chatJid, groupFolder, formatQuestionsForChat(questions));

    ipcReservedForAnswer = true;
    let outcome: Awaited<ReturnType<typeof waitForAnswer>>;
    try {
      outcome = await waitForAnswer(ASK_ANSWER_TIMEOUT_MS);
    } finally {
      ipcReservedForAnswer = false;
    }

    if (outcome.status === 'answered') {
      log(`AskUserQuestion answered (${outcome.message.text.length} chars)`);
      const attached = outcome.message.images?.length
        ? `\n\n(The user also attached: ${outcome.message.images.join(', ')} — read them if relevant.)`
        : '';
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `The user answered in chat — treat this as the answer to your question and continue, without asking again:\n\n${outcome.message.text}${attached}`,
        },
      };
    }

    log(`AskUserQuestion unanswered (${outcome.status})`);
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          outcome.status === 'closed'
            ? 'The chat session was closed before the user answered. Stop and wait for the next message.'
            : 'The user did not answer in time. Proceed with the most reasonable default, say which assumption you made, and ask again in plain text if it turns out to matter.',
      },
    };
  };
}

// The host shadows build output in the user's repos with container-only
// copies (see collectArtifactMounts in the host's container-runner.ts).
const BUILD_ARTIFACTS_NOTE = `## Build artifacts (container-only)

In repos under /workspace/extra/, node_modules, .next and generated Prisma clients (a gitignored generator \`output\`, e.g. packages/prisma/client) are container-only Linux copies — separate from the user's Mac copies, and empty the first time. If a Prisma client is missing or stale, run \`prisma generate\` itself (e.g. \`pnpm exec prisma generate\`, or a script whose body is exactly that) before typechecking or building — check package.json first: in some repos \`db:generate\` means \`prisma migrate dev\`, which changes the database and must never be run without the owner asking. When you change schema.prisma, the host regenerates the user's Mac client automatically after your turn — don't ask them to.`;

/**
 * Refuse git commands that would move the agent off the user's checked-out
 * branch or discard their uncommitted work (see git-safety.ts).
 */
function createGitSafetyHook(): HookCallback {
  return async (input) => {
    const { tool_name, tool_input } = input as PreToolUseHookInput;
    const reason = checkGitSafetyToolUse(tool_name, tool_input);
    if (!reason) return {};
    log(`Git safety blocked ${tool_name}`);
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
  };
}

/**
 * Run a single query and stream results via writeOutput.
 * Uses MessageStream (AsyncIterable) to keep isSingleUserTurn=false,
 * allowing agent teams subagents to run to completion.
 * Also pipes IPC messages into the stream during the query.
 */
async function runQuery(
  prompt: string,
  sessionId: string | undefined,
  mcpServerPath: string,
  containerInput: ContainerInput,
  sdkEnv: Record<string, string | undefined>,
  resumeAt?: string,
  attemptGuard?: { producedOutput: boolean },
): Promise<{
  newSessionId?: string;
  lastAssistantUuid?: string;
  closedDuringQuery: boolean;
}> {
  const stream = new MessageStream();
  if (containerInput.images?.length) {
    stream.pushWithImages(prompt, containerInput.images);
  } else {
    stream.push(prompt);
  }

  // Poll IPC for follow-up messages and _close sentinel during the query
  let ipcPolling = true;
  let closedDuringQuery = false;
  // The background-task level is per CLI process, and each query starts one.
  liveBackgroundTasks = new Set();
  let turnInProgress = true; // the prompt is already queued
  let lastActivityAt = Date.now();
  let closeHeld = false;
  let pendingToolsNote: string | null = null;
  const pollIpcDuringQuery = () => {
    if (!ipcPolling) return;
    // An AskUserQuestion is on screen waiting for its answer. Draining here
    // would steal that answer and replay it as a new turn instead.
    if (ipcReservedForAnswer) {
      setTimeout(pollIpcDuringQuery, IPC_POLL_MS);
      return;
    }
    // The host asks to close as soon as a turn ends — to make way for a
    // scheduled task, or on idle — even when that turn left background agents
    // working. Leave the sentinel in place until they and the main agent are
    // done (or the query stalls), and keep piping messages in meanwhile.
    let holdClose = false;
    if (fs.existsSync(IPC_INPUT_CLOSE_SENTINEL)) {
      const quietMs = Date.now() - lastActivityAt;
      const busy =
        liveBackgroundTasks.size > 0 ||
        turnInProgress ||
        quietMs < CLOSE_QUIET_MS;
      if (busy && quietMs < CLOSE_STALL_CAP_MS) {
        holdClose = true;
        if (!closeHeld) {
          closeHeld = true;
          log(
            `Close requested with ${liveBackgroundTasks.size} background task(s) running${turnInProgress ? ' and a turn in progress' : ''}, holding it until they finish`,
          );
        }
      } else if (busy) {
        log(
          `No activity for ${CLOSE_STALL_CAP_MS / 60000} min with ${liveBackgroundTasks.size} background task(s) open, closing anyway`,
        );
      }
    }
    if (!holdClose && shouldClose()) {
      log('Close sentinel detected during query, ending stream');
      closedDuringQuery = true;
      stream.end();
      ipcPolling = false;
      return;
    }
    const messages = drainIpcInput();
    for (const msg of messages) {
      log(
        `Piping IPC message into active query (${msg.text.length} chars, ${msg.images?.length || 0} images)`,
      );
      const text = pendingToolsNote
        ? `${pendingToolsNote}\n\n${msg.text}`
        : msg.text;
      pendingToolsNote = null;
      if (msg.images?.length) {
        stream.pushWithImages(text, msg.images);
      } else {
        stream.push(text);
      }
      turnInProgress = true;
      lastActivityAt = Date.now();
    }
    setTimeout(pollIpcDuringQuery, IPC_POLL_MS);
  };
  setTimeout(pollIpcDuringQuery, IPC_POLL_MS);

  let newSessionId: string | undefined;
  let lastAssistantUuid: string | undefined;
  let messageCount = 0;
  let resultCount = 0;

  // Resolve `@<file>.md` import markers in global CLAUDE.md against the shared
  // read-only /workspace/rules directory (e.g. `@CODE_BIBLE.md`). Tokens that
  // don't resolve to an existing rules file — including package names like
  // `@koko420/ai-tools` or `@t3-oss/env-nextjs`, which don't end in `.md` — are
  // left untouched. Single-level resolution only (imported files aren't scanned).
  const RULES_DIR = '/workspace/rules';
  const resolveRuleImports = (text: string): string =>
    text.replace(/@([A-Za-z0-9_\-./]+\.md)\b/g, (match, rel: string) => {
      if (rel.includes('..')) return match;
      const filePath = path.join(RULES_DIR, rel);
      if (!filePath.startsWith(RULES_DIR + path.sep)) return match;
      if (!fs.existsSync(filePath)) return match;
      return fs.readFileSync(filePath, 'utf-8');
    });

  // Load global CLAUDE.md as additional system context (shared across all groups)
  const globalClaudeMdPath = '/workspace/global/CLAUDE.md';
  let globalClaudeMd: string | undefined;
  if (!containerInput.isMain && fs.existsSync(globalClaudeMdPath)) {
    globalClaudeMd = resolveRuleImports(
      fs.readFileSync(globalClaudeMdPath, 'utf-8'),
    );
  }

  // Shared CLAUDE.md files the chat opted into with /docs — the ones sitting
  // above its mounts, which the SDK's additionalDirectories never reaches.
  const scopedDocsNote =
    (containerInput.scopedDocs ?? [])
      .map(
        (d) =>
          `## Shared project context: ${d.source}\n\nApplies to every project mounted under that folder.\n\n${d.content}`,
      )
      .join('\n\n') || undefined;

  // SSH keys the chat added with /ssh-add (mounted only while /ssh is on).
  const sshDir = '/home/node/.ssh';
  const sshKeys = fs.existsSync(path.join(sshDir, 'config'))
    ? fs
        .readdirSync(sshDir)
        .filter((f) => !/^(config|host_config|known_hosts.*|.*\.pub)$/.test(f))
    : [];
  const sshNote =
    sshKeys.length > 0
      ? `## SSH\n\nThe operator gave this chat SSH keys in ~/.ssh: ${sshKeys.join(', ')}. ~/.ssh/config already offers them to every host and includes the operator's host aliases, so plain \`ssh\`, \`scp\`, \`ssh -L\` tunnels and git over SSH work. Never print, copy or send the key files anywhere.`
      : undefined;

  // Git safety applies to every group, main included, so its rules ride on
  // the system prompt rather than in global CLAUDE.md (which main skips).
  const gitSafety = containerInput.gitSafety !== false;
  // Tell the agent what's switched off, so it asks for it instead of
  // concluding the capability doesn't exist or working around it.
  const offNames = (
    disabledMcpOverride ??
    containerInput.disabledMcpServers ??
    []
  ).filter((n) => n !== 'nanoclaw');
  const toolsOffNote =
    offNames.length > 0
      ? `## Switched-off tools\n\nThese tool servers are switched off for this chat: ${offNames.join(', ')}. If a task needs one of them, don't work around it or say the capability doesn't exist — stop and ask the user to send \`/tools <name> on\` (e.g. \`/tools ${offNames[0]} on\`), then continue on their next message.`
      : undefined;
  const systemAppend =
    [
      globalClaudeMd,
      scopedDocsNote,
      sshNote,
      BUILD_ARTIFACTS_NOTE,
      gitSafety ? GIT_SAFETY_RULES : undefined,
      toolsOffNote,
    ]
      .filter(Boolean)
      .join('\n\n') || undefined;

  // Servers switched off with /tools. nanoclaw is chat I/O and never dropped.
  const toDisabledSet = (names: string[]) =>
    new Set(names.filter((n) => n !== 'nanoclaw'));
  // `let`: a live /tools switch replaces it mid-query (applyMcpToActiveQuery).
  let disabled = toDisabledSet(
    disabledMcpOverride ?? containerInput.disabledMcpServers ?? [],
  );
  if (disabled.size > 0) log(`MCP servers off: ${[...disabled].join(', ')}`);
  const withoutDisabled = <T extends Record<string, unknown>>(servers: T): T =>
    Object.fromEntries(
      Object.entries(servers).filter(([name]) => !disabled.has(name)),
    ) as T;

  // Dev-team roles from groups/global/agents/*.md, registered as subagent
  // types so their full definitions never sit in the orchestrator's prompt.
  // Subagents don't inherit this prompt's appended sections, so the Git Safety
  // rules ride on each role too — the hook blocks them either way, but this
  // way they know why and ask instead of retrying.
  const subagents = toSubagentDefinitions(
    readRoleFiles(),
    [scopedDocsNote, gitSafety ? GIT_SAFETY_RULES : undefined]
      .filter(Boolean)
      .join('\n\n') || undefined,
  );
  if (Object.keys(subagents).length > 0) {
    log(`Subagent types: ${Object.keys(subagents).join(', ')}`);
  }

  // Discover additional directories mounted at /workspace/extra/*
  // These are passed to the SDK so their CLAUDE.md files are loaded automatically
  const extraDirs: string[] = [];
  const extraBase = '/workspace/extra';
  if (fs.existsSync(extraBase)) {
    for (const entry of fs.readdirSync(extraBase)) {
      const fullPath = path.join(extraBase, entry);
      if (fs.statSync(fullPath).isDirectory()) {
        extraDirs.push(fullPath);
      }
    }
  }
  if (extraDirs.length > 0) {
    log(`Additional directories: ${extraDirs.join(', ')}`);
  }

  // Refresh & load Notion access token (null if not mounted for this group).
  // Captured once per query; if the session lasts >55min the token will expire
  // mid-flight and Notion MCP calls will 401 — user can retry with a new turn.
  let notionAccessToken: string | null = null;
  try {
    notionAccessToken = await getNotionAccessToken();
    if (notionAccessToken) log('Notion MCP enabled');
  } catch (err) {
    log(
      `Notion token load/refresh failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Every MCP server this container could run, before /tools filtering. A
  // function so a live /tools switch can rebuild it (and pick up a refreshed
  // Notion token) for setMcpServers().
  const buildMcpServers = () => ({
    nanoclaw: {
      command: 'node',
      args: [mcpServerPath],
      env: {
        NANOCLAW_CHAT_JID: containerInput.chatJid,
        NANOCLAW_GROUP_FOLDER: containerInput.groupFolder,
        NANOCLAW_IS_MAIN: containerInput.isMain ? '1' : '0',
      },
      // Used nearly every turn (acks via send_message). Deferred behind
      // tool search, the agent guessed its parameters and the first
      // call failed; its schemas are small enough to always carry.
      alwaysLoad: true,
    },
    context7: {
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp@latest'],
    },
    playwright: {
      command: 'npx',
      args: ['@playwright/mcp@latest', '--headless'],
    },
    ...(process.env.PENCIL_MCP_URL
      ? {
          pencil: {
            type: 'http',
            url: process.env.PENCIL_MCP_URL,
          } as any,
        }
      : {}),
    // Claude Design lives on api.anthropic.com, which ANTHROPIC_BASE_URL
    // already points at the host credential proxy — so the placeholder
    // Authorization below is swapped for the real OAuth token on the way
    // out and no credential ever enters the container. Requires the
    // account to have granted the `agent_design_projects` consent at
    // claude.ai/design/settings; without it every call returns
    // {"error":"needs_consent"}.
    ...(process.env.ANTHROPIC_BASE_URL
      ? {
          design: {
            type: 'http' as const,
            url: `${process.env.ANTHROPIC_BASE_URL.replace(/\/$/, '')}/v1/design/mcp`,
            // Send the SAME routing key the host gave this container, so
            // the proxy resolves it to this chat's Anthropic identity.
            // Hardcoding a literal here silently authenticated every
            // group as the default identity, regardless of /switch.
            headers: {
              Authorization: `Bearer ${
                process.env.CLAUDE_CODE_OAUTH_TOKEN ||
                process.env.ANTHROPIC_API_KEY ||
                'placeholder'
              }`,
            },
          },
        }
      : {}),
    ...(notionAccessToken
      ? {
          notion: {
            type: 'http' as const,
            url: 'https://mcp.notion.com/mcp',
            headers: { Authorization: `Bearer ${notionAccessToken}` },
          },
        }
      : {}),
  });

  const stopHeartbeat = startHeartbeat();
  try {
    const q = query({
      prompt: stream,
      options: {
        model: currentModel,
        cwd: '/workspace/group',
        additionalDirectories: extraDirs.length > 0 ? extraDirs : undefined,
        resume: sessionId,
        resumeSessionAt: resumeAt,
        systemPrompt: systemAppend
          ? {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              append: systemAppend,
            }
          : undefined,
        allowedTools: [
          'Bash',
          'Read',
          'Write',
          'Edit',
          'Glob',
          'Grep',
          'WebSearch',
          'WebFetch',
          'Task',
          'TaskOutput',
          'TaskStop',
          'TeamCreate',
          'TeamDelete',
          'SendMessage',
          'TodoWrite',
          'ToolSearch',
          'Skill',
          'NotebookEdit',
          'mcp__nanoclaw__*',
          'mcp__context7__*',
          'mcp__playwright__*',
          'mcp__pencil__*',
          'mcp__notion__*',
          'mcp__design__*',
        ],
        // Notion's hosted MCP server (v1.2.0, 2026-08) serves this tool with a
        // top-level `anyOf` in its input schema, which the Anthropic API
        // rejects — a single bad schema 400s EVERY request from the session
        // ("tools.N.custom.input_schema does not support oneOf/allOf/anyOf at
        // the top level"). Deny-listing removes it from the tool list sent to
        // the API. Revisit when Notion fixes their schema.
        disallowedTools: ['mcp__notion__notion-create-attachment'],
        env: sdkEnv,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        settingSources: ['project', 'user'],
        agents: subagents,
        mcpServers: withoutDisabled(buildMcpServers()),
        hooks: {
          PreCompact: [
            { hooks: [createPreCompactHook(containerInput.assistantName)] },
          ],
          PreToolUse: [
            {
              matcher: 'AskUserQuestion',
              hooks: [
                createAskUserQuestionHook(
                  containerInput.chatJid,
                  containerInput.groupFolder,
                ),
              ],
            },
            ...(gitSafety
              ? [
                  {
                    matcher: GIT_SAFETY_TOOL_MATCHER,
                    hooks: [createGitSafetyHook()],
                  },
                ]
              : []),
          ],
        },
      },
    });
    activeQuery = q;
    applyMcpToActiveQuery = async (names) => {
      const before = disabled;
      disabled = toDisabledSet(names);
      const turnedOn = [...before].filter((n) => !disabled.has(n));
      const turnedOff = [...disabled].filter((n) => !before.has(n));
      if (turnedOn.length === 0 && turnedOff.length === 0) return;
      if (turnedOn.includes('notion')) {
        try {
          notionAccessToken = await getNotionAccessToken();
        } catch (err) {
          log(
            `Notion token refresh failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const result = await q.setMcpServers(withoutDisabled(buildMcpServers()));
      log(
        `setMcpServers applied: added=[${result.added.join(', ')}] removed=[${result.removed.join(', ')}] errors=${JSON.stringify(result.errors)}`,
      );
      const failed = Object.entries(result.errors);
      const connected = turnedOn.filter(
        (n) => !(n in result.errors) && result.added.includes(n),
      );
      // On but not in the table at all (e.g. notion with no token, pencil
      // with no PENCIL_MCP_URL): say so rather than claim it connected.
      const unavailable = turnedOn.filter(
        (n) => !(n in result.errors) && !result.added.includes(n),
      );
      const lines: string[] = [];
      if (connected.length > 0)
        lines.push(
          `🟢 Connected to the running session: ${connected.join(', ')}.`,
        );
      if (turnedOff.length > 0)
        lines.push(`⚪️ Disconnected: ${turnedOff.join(', ')}.`);
      for (const [name, error] of failed)
        lines.push(`⚠️ ${name} failed to connect: ${error}`);
      if (unavailable.length > 0)
        lines.push(
          `⚠️ Not available in this container: ${unavailable.join(', ')}.`,
        );
      if (lines.length > 0)
        sendChatMessage(
          containerInput.chatJid,
          containerInput.groupFolder,
          lines.join('\n'),
        );
      const nowOff = [...disabled];
      pendingToolsNote =
        `[Tool servers changed mid-session via /tools. Ignore the "Switched-off tools" list in your system prompt; it is out of date.` +
        (connected.length > 0 ? ` Now ON: ${connected.join(', ')}.` : '') +
        ` Now OFF: ${nowOff.join(', ') || 'none'}.]`;
    };
    for await (const message of q) {
      messageCount++;
      lastActivityAt = Date.now();
      // Subagents stream their messages through here too, tagged with the
      // tool call that spawned them; only the main agent's own count as a turn.
      if (message.type === 'result') turnInProgress = false;
      else if (
        (message.type === 'assistant' || message.type === 'user') &&
        !message.parent_tool_use_id
      )
        turnInProgress = true;
      const msgType =
        message.type === 'system'
          ? `system/${(message as { subtype?: string }).subtype}`
          : message.type;
      log(`[msg #${messageCount}] type=${msgType}`);

      if (message.type === 'assistant' && 'uuid' in message) {
        lastAssistantUuid = (message as { uuid: string }).uuid;
        // The agent has started producing real work this attempt (text or
        // tool calls). From here on a retry could re-run non-idempotent tool
        // calls or double-send messages, so mark the attempt non-replayable.
        if (attemptGuard) attemptGuard.producedOutput = true;
      }

      if (message.type === 'system' && message.subtype === 'init') {
        newSessionId = message.session_id;
        log(`Session initialized: ${newSessionId}`);
      }

      if (
        message.type === 'system' &&
        (message as { subtype?: string }).subtype === 'task_notification'
      ) {
        const tn = message as {
          task_id: string;
          status: string;
          summary: string;
        };
        log(
          `Task notification: task=${tn.task_id} status=${tn.status} summary=${tn.summary}`,
        );
      }

      if (
        message.type === 'system' &&
        (message as { subtype?: string }).subtype === 'background_tasks_changed'
      ) {
        const { tasks } = message as {
          tasks: { task_id: string; ambient?: boolean }[];
        };
        // Ambient tasks are watchers, not work — they never settle on their own.
        liveBackgroundTasks = new Set(
          tasks.filter((t) => !t.ambient).map((t) => t.task_id),
        );
      }

      if (message.type === 'result') {
        resultCount++;
        const textResult =
          'result' in message ? (message as { result?: string }).result : null;
        log(
          `Result #${resultCount}: subtype=${message.subtype}${textResult ? ` text=${textResult.slice(0, 200)}` : ''}`,
        );

        // A non-success subtype (error_during_execution, error_max_turns) is a
        // failed turn. Reporting it as success told the host "nothing to say"
        // while the exit code said otherwise, so the real reason never reached
        // the logs and a dead session retried until the group gave up.
        if (message.subtype !== 'success') {
          const detail =
            textResult ||
            (message as { error?: string }).error ||
            message.subtype;
          // Nothing came back before the failure on a session we were resuming:
          // the transcript is gone or unreadable, not a mid-turn error. Tag it
          // so the host drops the session id instead of resuming it forever.
          const resumeFailed = sessionId && !attemptGuard?.producedOutput;
          throw new Error(
            `Claude Code returned an error result: ${detail}${
              resumeFailed ? ' [SESSION_RESUME_FAILED]' : ''
            }`,
          );
        }

        writeOutput({
          status: 'success',
          result: textResult || null,
          newSessionId,
        });
      }
    }
  } finally {
    stopHeartbeat();
    activeQuery = null;
    applyMcpToActiveQuery = null;
  }

  ipcPolling = false;
  log(
    `Query done. Messages: ${messageCount}, results: ${resultCount}, lastAssistantUuid: ${lastAssistantUuid || 'none'}, closedDuringQuery: ${closedDuringQuery}`,
  );
  return { newSessionId, lastAssistantUuid, closedDuringQuery };
}

async function main(): Promise<void> {
  let containerInput: ContainerInput;

  try {
    const stdinData = await readStdin();
    containerInput = JSON.parse(stdinData);
    try {
      fs.unlinkSync('/tmp/input.json');
    } catch {
      /* may not exist */
    }
    log(
      `Received input for group: ${containerInput.groupFolder}, images: ${JSON.stringify(containerInput.images || [])}`,
    );
  } catch (err) {
    writeOutput({
      status: 'error',
      result: null,
      error: `Failed to parse input: ${err instanceof Error ? err.message : String(err)}`,
    });
    process.exit(1);
  }

  // Credentials are injected by the host's credential proxy via ANTHROPIC_BASE_URL.
  // No real secrets exist in the container environment.
  const sdkEnv: Record<string, string | undefined> = { ...process.env };

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const mcpServerPath = path.join(__dirname, 'ipc-mcp-stdio.js');

  let sessionId = containerInput.sessionId;
  fs.mkdirSync(IPC_INPUT_DIR, { recursive: true });

  // Clean up stale _close sentinel from previous container runs
  try {
    fs.unlinkSync(IPC_INPUT_CLOSE_SENTINEL);
  } catch {
    /* ignore */
  }

  // Build initial prompt (drain any pending IPC messages too)
  let prompt = containerInput.prompt;
  if (containerInput.isScheduledTask) {
    prompt = `[SCHEDULED TASK - The following message was sent automatically and is not coming directly from the user or group.]\n\n${prompt}`;
  }
  const pending = drainIpcInput();
  if (pending.length > 0) {
    log(`Draining ${pending.length} pending IPC messages into initial prompt`);
    prompt += '\n' + pending.map((m) => m.text).join('\n');
    // Merge any images from pending messages into containerInput
    const pendingImages = pending.flatMap((m) => m.images || []);
    if (pendingImages.length > 0) {
      containerInput.images = [
        ...(containerInput.images || []),
        ...pendingImages,
      ];
    }
  }

  // Query loop: run query → wait for IPC message → run new query → repeat
  let resumeAt: string | undefined;
  try {
    while (true) {
      log(
        `Starting query (session: ${sessionId || 'new'}, resumeAt: ${resumeAt || 'latest'})...`,
      );

      // Retry transient failures (rate limits, overloads, network blips) with
      // exponential backoff so a momentary hiccup no longer kills the session
      // mid-work. The guard makes retries safe: once the agent has produced
      // any output this turn, we stop replaying (a fresh query() could re-run
      // tool calls or double-send messages) and let the error surface.
      const attemptGuard = { producedOutput: false };
      const queryResult = await retry(
        async () => {
          if (attemptGuard.producedOutput) {
            throw new Error(
              'not retrying after partial agent output (avoids replaying tool calls)',
            );
          }
          try {
            return await runQuery(
              prompt,
              sessionId,
              mcpServerPath,
              containerInput,
              sdkEnv,
              resumeAt,
              attemptGuard,
            );
          } catch (err) {
            if (!attemptGuard.producedOutput && isRetryable(err)) {
              log(
                `Transient query error, will retry: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            throw err;
          }
        },
        3,
        true,
      );
      if (queryResult.newSessionId) {
        sessionId = queryResult.newSessionId;
      }
      if (queryResult.lastAssistantUuid) {
        resumeAt = queryResult.lastAssistantUuid;
      }

      // If _close was consumed during the query, exit immediately.
      // Don't emit a session-update marker (it would reset the host's
      // idle timer and cause a 30-min delay before the next _close).
      if (queryResult.closedDuringQuery) {
        log('Close sentinel consumed during query, exiting');
        break;
      }

      // Emit session update so host can track it
      writeOutput({ status: 'success', result: null, newSessionId: sessionId });

      log('Query ended, waiting for next IPC message...');

      // Wait for the next message or _close sentinel
      const nextMessage = await waitForIpcMessage();
      if (nextMessage === null) {
        log('Close sentinel received, exiting');
        break;
      }

      log(
        `Got new message (${nextMessage.text.length} chars, ${nextMessage.images?.length || 0} images), starting new query`,
      );
      prompt = nextMessage.text;
      // Update containerInput images for the next runQuery call
      containerInput.images = nextMessage.images;
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log(`Agent error: ${errorMessage}`);
    // Don't re-persist the session ID if the conversation was not found —
    // returning it would cause the host to save a dead session, creating
    // an infinite retry loop after /new clears session files. SESSION_RESUME_FAILED
    // covers the other shape of the same problem: a transcript still on disk
    // but stripped of its conversation entries, which fails without ever
    // saying "no conversation found".
    const isDeadSession = /no conversation found|SESSION_RESUME_FAILED/i.test(
      errorMessage,
    );
    writeOutput({
      status: 'error',
      result: null,
      newSessionId: isDeadSession ? undefined : sessionId,
      error: errorMessage,
    });
    process.exit(1);
  }
}

main();
