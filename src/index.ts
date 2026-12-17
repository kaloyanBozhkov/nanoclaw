import { exec } from 'child_process';
import fs from 'fs';
import path from 'path';

import {
  AGENT_MODEL,
  ASSISTANT_NAME,
  AVAILABLE_MODELS,
  CONTAINER_TIMEOUT,
  CREDENTIAL_PROXY_PORT,
  DATA_DIR,
  DEFAULT_ORG_NAME,
  EPHEMERAL_GROUP_DIRS,
  GROUPS_DIR,
  IDLE_TIMEOUT,
  isOwnerSender,
  listOrgs,
  modelLabel,
  POLL_INTERVAL,
  resolveGroupOrg,
  resolveModelChoice,
  resolveOrg,
  TIMEZONE,
  TRIGGER_PATTERN,
} from './config.js';
import { stopContainer } from './container-runtime.js';
import { startCredentialProxy } from './credential-proxy.js';
import { startDesignLoginKeeper } from './design-login.js';
import './channels/index.js';
import {
  getChannelFactory,
  getRegisteredChannelNames,
} from './channels/registry.js';
import {
  ContainerOutput,
  runContainerAgent,
  writeGroupsSnapshot,
  writeTasksSnapshot,
  hostReposForGroup,
} from './container-runner.js';
import {
  cleanupOrphans,
  ensureContainerRuntimeRunning,
  PROXY_BIND_HOST,
} from './container-runtime.js';
import {
  getAllChats,
  getAllRegisteredGroups,
  getAllSessions,
  getAllTasks,
  getMessagesSince,
  getNewMessages,
  getRegisteredGroup,
  getRouterState,
  initDatabase,
  setRegisteredGroup,
  setRouterState,
  deleteSession,
  setSession,
  storeChatMetadata,
  storeMessage,
} from './db.js';
import {
  formatConsumablesMenu,
  getConsumed,
  listConsumables,
  readConsumable,
  recordConsumed,
  resolveConsumable,
  wrapConsumable,
  approxTokens,
} from './consumables.js';
import { LOG_CHECK_INTERVAL_MS, startLogRotation } from './log-rotate.js';
import { getGodModeStatus, setGodMode } from './godmode.js';
import { getSimulatorStatus, setSimulator } from './simulator.js';
import { getGitSafetyStatus, setGitSafety } from './git-safety.js';
import { describeGitInfo } from './git-info.js';
import { formatHelp } from './help.js';
import { formatAgents, listAgentRoles } from './agents.js';
import {
  disabledMcpServers,
  findMcpTool,
  formatToolsStatus,
  formatToolResumePrompt,
  formatToolWaiting,
  isMcpEnabled,
  RESUME_REACTION,
  mcpUnavailableReason,
  designLoginMissing,
  TOGGLEABLE_MCP,
  withMcpSetting,
  formatResetToolsNote,
  withResetToolDefaults,
} from './mcp-tools.js';
import { addMount, formatMounts, removeMount } from './mounts.js';
import {
  addKeys,
  formatKeyList,
  formatSshStatus,
  isSshEnabled,
  removeKeys,
  withSshEnabled,
} from './ssh-keys.js';
import {
  clearInjectedDocs,
  findScopedDocs,
  formatDocsStatus,
  getInjectedDocs,
  readScopedDoc,
  recordInjectedDoc,
  resolveScopedDoc,
  withDocSetting,
  wrapDocOff,
  wrapDocOn,
} from './scoped-docs.js';
import {
  formatSyncOutcomes,
  setHostPrismaNotifier,
  syncHostPrisma,
} from './host-prisma.js';
import { restartContainerRuntime } from './container-runtime.js';
import { GroupQueue } from './group-queue.js';
import { resolveGroupFolderPath } from './group-folder.js';
import {
  collectResetTargets,
  previewReset,
  shouldPersistSessionId,
  type ResetScope,
} from './session-reset.js';
import { addPin, formatPinList, listPins, removePin } from './pinned.js';
import { takeRestartNotice, writeRestartNotice } from './restart.js';
import { fetchOrgUsage, formatUsage } from './usage.js';
import { activeRuns, stopAllRuns } from './host-run.js';
import { sweepGroupFiles } from './group-cleanup.js';
import { startIpcWatcher } from './ipc.js';
import { findChannel, formatMessages, formatOutbound } from './router.js';
import {
  restoreRemoteControl,
  startRemoteControl,
  stopRemoteControl,
} from './remote-control.js';
import {
  isSenderAllowed,
  isTriggerAllowed,
  loadSenderAllowlist,
  shouldDropMessage,
} from './sender-allowlist.js';
import { startSchedulerLoop } from './task-scheduler.js';
import { TelegramRelay } from './telegram-relay.js';
import { Channel, NewMessage, RegisteredGroup } from './types.js';
import { logger } from './logger.js';

// Re-export for backwards compatibility during refactor
export { escapeXml, formatMessages } from './router.js';

let lastTimestamp = '';
let sessions: Record<string, string> = {};

/**
 * When each group's session was last cleared by `/new`, keyed by group folder.
 *
 * `/new` deletes the transcript and asks the container to stop, but the stop is
 * a graceful `_close` — a container mid-turn keeps running and, on exit, still
 * reports the session id it was using. Persisting that id resurrects the very
 * session `/new` just destroyed, and every later message then tries to resume a
 * transcript that is no longer on disk: the resume fails instantly, forever.
 * Comparing this stamp against the container's start time tells us the id is
 * from before the reset, so it can be dropped instead of saved.
 */
const sessionResetAt: Record<string, number> = {};
let registeredGroups: Record<string, RegisteredGroup> = {};
let lastAgentTimestamp: Record<string, string> = {};
let messageLoopRunning = false;
/**
 * Consumables requested with /consume while no container was live, keyed by
 * chat JID. Prepended to the next run's prompt so the document still lands —
 * the alternative, refusing unless an agent happens to be running, makes the
 * command useless at the start of a session.
 */
const pendingConsumables: Record<string, string[]> = {};

/**
 * Prompt for a chat's next session, set when the owner stops an agent only to
 * restart it (see handleToolsCommand). Starts a session even with no new
 * messages. Used once and never retried, so /stop still stops a resumed agent.
 */
const pendingResumes: Record<string, string> = {};

const channels: Channel[] = [];
const queue = new GroupQueue();
/** Telegram bots linked to rooms with `/telegram link`; set once channels connect. */
let telegramRelay: TelegramRelay | null = null;

function loadState(): void {
  lastTimestamp = getRouterState('last_timestamp') || '';
  const agentTs = getRouterState('last_agent_timestamp');
  try {
    lastAgentTimestamp = agentTs ? JSON.parse(agentTs) : {};
  } catch {
    logger.warn('Corrupted last_agent_timestamp in DB, resetting');
    lastAgentTimestamp = {};
  }
  sessions = getAllSessions();
  registeredGroups = getAllRegisteredGroups();
  logger.info(
    { groupCount: Object.keys(registeredGroups).length },
    'State loaded',
  );
}

function saveState(): void {
  setRouterState('last_timestamp', lastTimestamp);
  setRouterState('last_agent_timestamp', JSON.stringify(lastAgentTimestamp));
}

function registerGroup(jid: string, group: RegisteredGroup): void {
  let groupDir: string;
  try {
    groupDir = resolveGroupFolderPath(group.folder);
  } catch (err) {
    logger.warn(
      { jid, folder: group.folder, err },
      'Rejecting group registration with invalid folder',
    );
    return;
  }

  registeredGroups[jid] = group;
  setRegisteredGroup(jid, group);

  // Create group folder
  fs.mkdirSync(path.join(groupDir, 'logs'), { recursive: true });

  logger.info(
    { jid, name: group.name, folder: group.folder },
    'Group registered',
  );
}

/**
 * Get available groups list for the agent.
 * Returns groups ordered by most recent activity.
 */
export function getAvailableGroups(): import('./container-runner.js').AvailableGroup[] {
  const chats = getAllChats();
  const registeredJids = new Set(Object.keys(registeredGroups));

  return chats
    .filter((c) => c.jid !== '__group_sync__' && c.is_group)
    .map((c) => ({
      jid: c.jid,
      name: c.name,
      lastActivity: c.last_message_time,
      isRegistered: registeredJids.has(c.jid),
    }));
}

/** @internal - exported for testing */
export function _setRegisteredGroups(
  groups: Record<string, RegisteredGroup>,
): void {
  registeredGroups = groups;
}

/**
 * Process all pending messages for a group.
 * Called by the GroupQueue when it's this group's turn.
 */
async function processGroupMessages(chatJid: string): Promise<boolean> {
  const group = registeredGroups[chatJid];
  if (!group) return true;

  const channel = findChannel(channels, chatJid);
  if (!channel) {
    logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
    return true;
  }

  const isMainGroup = group.isMain === true;

  const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
  const missedMessages = getMessagesSince(
    chatJid,
    sinceTimestamp,
    ASSISTANT_NAME,
  );

  const resumePrompt = pendingResumes[chatJid];
  delete pendingResumes[chatJid];
  if (missedMessages.length === 0 && !resumePrompt) return true;

  // For non-main groups, check if trigger is required and present
  if (!resumePrompt && !isMainGroup && group.requiresTrigger !== false) {
    const allowlistCfg = loadSenderAllowlist();
    const hasTrigger = missedMessages.some(
      (m) =>
        TRIGGER_PATTERN.test(m.content.trim()) &&
        (m.is_from_me || isTriggerAllowed(chatJid, m.sender, allowlistCfg)),
    );
    if (!hasTrigger) return true;
  }

  const queuedDocs = pendingConsumables[chatJid] ?? [];
  delete pendingConsumables[chatJid];
  const prompt = [
    ...queuedDocs,
    ...(resumePrompt ? [resumePrompt] : []),
    ...(missedMessages.length > 0
      ? [formatMessages(missedMessages, TIMEZONE)]
      : []),
  ].join('\n\n');

  // Advance cursor so the piping path in startMessageLoop won't re-fetch
  // these messages. Save the old cursor so we can roll back on error.
  const previousCursor = lastAgentTimestamp[chatJid] || '';
  if (missedMessages.length > 0) {
    lastAgentTimestamp[chatJid] =
      missedMessages[missedMessages.length - 1].timestamp;
    saveState();
  }

  logger.info(
    {
      group: group.name,
      messageCount: missedMessages.length,
      resuming: !!resumePrompt,
    },
    'Processing messages',
  );
  if (missedMessages.length > 0) {
    telegramRelay?.noteBatch(chatJid, missedMessages);
  }

  // Track idle timer for closing stdin when agent is idle
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger.debug(
        { group: group.name },
        'Idle timeout, closing container stdin',
      );
      queue.closeStdin(chatJid);
    }, IDLE_TIMEOUT);
  };

  await channel.setTyping?.(chatJid, true);
  let hadError = false;
  let outputSentToUser = false;

  // Collect image paths from messages and translate to container paths
  const groupDir = resolveGroupFolderPath(group.folder);
  const rawImages = missedMessages.flatMap((m) => m.images || []);
  const allImages = rawImages
    .filter((p) => fs.existsSync(p))
    .map((hostPath) => {
      // Translate host path (groups/{folder}/images/...) to container path (/workspace/group/images/...)
      const rel = path.relative(groupDir, hostPath);
      return `/workspace/group/${rel}`;
    });
  if (rawImages.length > 0) {
    logger.info(
      { group: group.name, rawImages, allImages },
      'Image attachments found',
    );
  }

  const output = await runAgent(
    group,
    prompt,
    chatJid,
    async (result) => {
      // Heartbeat from a long tool call — keep the idle timer alive but
      // don't send anything to the user and don't notify the queue as idle.
      if (result.heartbeat) {
        resetIdleTimer();
        return;
      }
      // Streaming output callback — called for each agent result
      if (result.result) {
        const raw =
          typeof result.result === 'string'
            ? result.result
            : JSON.stringify(result.result);
        // Strip <internal>...</internal> blocks — agent uses these for internal reasoning
        const text = raw.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
        logger.info(
          { group: group.name },
          `Agent output: ${raw.slice(0, 200)}`,
        );
        if (text) {
          await channel.sendMessage(chatJid, text);
          outputSentToUser = true;
          await telegramRelay?.mirrorText(chatJid, text);
        }
        // Only reset idle timer on actual results, not session-update markers (result: null)
        resetIdleTimer();
      }

      if (result.status === 'success') {
        queue.notifyIdle(chatJid);
      }

      if (result.status === 'error') {
        hadError = true;
      }
    },
    allImages.length > 0 ? allImages : undefined,
  );

  await channel.setTyping?.(chatJid, false);
  if (idleTimer) clearTimeout(idleTimer);

  if (output === 'error' || hadError) {
    // If we already sent output to the user, don't roll back the cursor —
    // the user got their response and re-processing would send duplicates.
    if (outputSentToUser) {
      logger.warn(
        { group: group.name },
        'Agent error after output was sent, skipping cursor rollback to prevent duplicates',
      );
      return true;
    }
    // Roll back cursor so retries can re-process these messages
    lastAgentTimestamp[chatJid] = previousCursor;
    saveState();
    logger.warn(
      { group: group.name },
      'Agent error, rolled back message cursor for retry',
    );
    return false;
  }

  return true;
}

/**
 * Read the most recent assistant activity from the SDK transcript so we can
 * tell the user what the agent was doing when /stop hit. Returns null when no
 * transcript exists for the group's current session.
 */
function extractLastActivity(
  groupFolder: string,
  sessionId: string,
): {
  lastText: string | null;
  lastTool: { name: string; input: unknown } | null;
} | null {
  const projectsDir = path.join(
    DATA_DIR,
    'sessions',
    groupFolder,
    '.claude',
    'projects',
  );
  if (!fs.existsSync(projectsDir)) return null;

  let transcriptPath: string | null = null;
  for (const project of fs.readdirSync(projectsDir)) {
    const candidate = path.join(projectsDir, project, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) {
      transcriptPath = candidate;
      break;
    }
  }
  if (!transcriptPath) return null;

  const content = fs.readFileSync(transcriptPath, 'utf-8');
  const lines = content.split('\n').filter((l) => l.trim());

  let lastText: string | null = null;
  let lastTool: { name: string; input: unknown } | null = null;

  // Walk the tail of the transcript so we always pick up the most recent
  // text + tool_use blocks regardless of how many turns happened.
  for (const line of lines.slice(-100)) {
    try {
      const entry = JSON.parse(line);
      if (entry.type !== 'assistant' || !entry.message?.content) continue;
      const blocks = Array.isArray(entry.message.content)
        ? entry.message.content
        : [];
      for (const block of blocks) {
        if (block.type === 'text' && block.text) {
          lastText = block.text;
        } else if (block.type === 'tool_use') {
          lastTool = { name: block.name, input: block.input };
        }
      }
    } catch {
      /* skip malformed line */
    }
  }

  return { lastText, lastTool };
}

function formatStopSummary(
  activity: ReturnType<typeof extractLastActivity>,
): string {
  const parts: string[] = ['⛔ Stopped.'];
  if (activity?.lastText) {
    const snippet = activity.lastText.slice(0, 400);
    parts.push(
      `\n**Last message:**\n${snippet}${activity.lastText.length > 400 ? '…' : ''}`,
    );
  }
  if (activity?.lastTool) {
    const inputStr = JSON.stringify(activity.lastTool.input).slice(0, 200);
    parts.push(
      `\n*Last action:* \`${activity.lastTool.name}\`\n\`${inputStr}\``,
    );
  }
  parts.push('\nReply with what to do next, or send new instructions.');
  return parts.join('\n');
}

interface SubagentActivity {
  agentId: string;
  teammateId: string | null;
  summary: string | null;
  lastText: string | null;
  lastTool: { name: string; input: unknown } | null;
}

/**
 * Walk subagent JSONLs for a session and return their last activity.
 * Subagents persist under <sessionId>/subagents/agent-*.jsonl.
 */
function extractSubagentActivity(
  groupFolder: string,
  sessionId: string,
): SubagentActivity[] {
  const projectsDir = path.join(
    DATA_DIR,
    'sessions',
    groupFolder,
    '.claude',
    'projects',
  );
  if (!fs.existsSync(projectsDir)) return [];

  let subagentsDir: string | null = null;
  for (const project of fs.readdirSync(projectsDir)) {
    const candidate = path.join(projectsDir, project, sessionId, 'subagents');
    if (fs.existsSync(candidate)) {
      subagentsDir = candidate;
      break;
    }
  }
  if (!subagentsDir) return [];

  const out: SubagentActivity[] = [];
  for (const file of fs.readdirSync(subagentsDir)) {
    if (!file.endsWith('.jsonl')) continue;
    const fullPath = path.join(subagentsDir, file);
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) continue;
    const lines = fs
      .readFileSync(fullPath, 'utf-8')
      .split('\n')
      .filter((l) => l.trim());
    if (lines.length === 0) continue;

    let teammateId: string | null = null;
    let summary: string | null = null;
    try {
      const first = JSON.parse(lines[0]);
      const content =
        typeof first?.message?.content === 'string'
          ? first.message.content
          : '';
      const m = content.match(
        /<teammate-message[^>]*teammate_id="([^"]+)"[^>]*summary="([^"]+)"/,
      );
      if (m) {
        teammateId = m[1];
        summary = m[2];
      }
    } catch {
      /* skip */
    }

    let lastText: string | null = null;
    let lastTool: { name: string; input: unknown } | null = null;
    for (const line of lines.slice(-50)) {
      try {
        const entry = JSON.parse(line);
        if (entry.type !== 'assistant' || !entry.message?.content) continue;
        const blocks = Array.isArray(entry.message.content)
          ? entry.message.content
          : [];
        for (const block of blocks) {
          if (block.type === 'text' && block.text) lastText = block.text;
          else if (block.type === 'tool_use')
            lastTool = { name: block.name, input: block.input };
        }
      } catch {
        /* skip */
      }
    }

    out.push({
      agentId: file.replace(/\.jsonl$/, ''),
      teammateId,
      summary,
      lastText,
      lastTool,
    });
  }
  return out;
}

/**
 * Parse the millisecond timestamp suffix from container names like
 * "nanoclaw-telegram-main-1777208528560". Returns null on parse failure.
 */
function parseContainerStartedAt(containerName: string): Date | null {
  const m = containerName.match(/-(\d{13})$/);
  if (!m) return null;
  const ms = parseInt(m[1], 10);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms);
}

function formatUptime(startedAt: Date): string {
  const elapsedSec = Math.max(
    0,
    Math.floor((Date.now() - startedAt.getTime()) / 1000),
  );
  if (elapsedSec < 60) return `${elapsedSec}s`;
  const min = Math.floor(elapsedSec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

function formatToolLine(tool: { name: string; input: unknown }): string {
  const inputStr = JSON.stringify(tool.input).slice(0, 140);
  return `\`${tool.name}\` ${inputStr}`;
}

function formatInfoSummary(
  containerName: string,
  mainActivity: ReturnType<typeof extractLastActivity>,
  subagents: SubagentActivity[],
): string {
  const parts: string[] = ['ℹ️ **Status**'];
  const startedAt = parseContainerStartedAt(containerName);
  if (startedAt) {
    parts.push(`Container running for ${formatUptime(startedAt)}.`);
  }

  parts.push('\n**Main agent:**');
  if (mainActivity?.lastTool) {
    parts.push(formatToolLine(mainActivity.lastTool));
  }
  if (mainActivity?.lastText) {
    const snippet = mainActivity.lastText.slice(0, 220);
    parts.push(`"${snippet}${mainActivity.lastText.length > 220 ? '…' : ''}"`);
  }
  if (!mainActivity?.lastTool && !mainActivity?.lastText) {
    parts.push('_(no activity in transcript yet)_');
  }

  if (subagents.length === 0) {
    parts.push('\n_No subagents running._');
  } else {
    parts.push(`\n**Subagents (${subagents.length}):**`);
    for (const sa of subagents) {
      const label = sa.teammateId ?? sa.agentId;
      const summary = sa.summary ? ` — ${sa.summary}` : '';
      parts.push(`\n• *${label}*${summary}`);
      if (sa.lastTool) parts.push(`  ↳ ${formatToolLine(sa.lastTool)}`);
      if (sa.lastText) {
        const snippet = sa.lastText.slice(0, 180);
        parts.push(`  ↳ "${snippet}${sa.lastText.length > 180 ? '…' : ''}"`);
      }
      if (!sa.lastTool && !sa.lastText) {
        parts.push('  ↳ _(no activity yet)_');
      }
    }
  }

  return parts.join('\n');
}

async function runAgent(
  group: RegisteredGroup,
  prompt: string,
  chatJid: string,
  onOutput?: (output: ContainerOutput) => Promise<void>,
  images?: string[],
): Promise<'success' | 'error'> {
  const isMain = group.isMain === true;
  const sessionId = sessions[group.folder];

  // Update tasks snapshot for container to read (filtered by group)
  const tasks = getAllTasks();
  writeTasksSnapshot(
    group.folder,
    isMain,
    tasks.map((t) => ({
      id: t.id,
      groupFolder: t.group_folder,
      prompt: t.prompt,
      schedule_type: t.schedule_type,
      schedule_value: t.schedule_value,
      status: t.status,
      next_run: t.next_run,
    })),
  );

  // Update available groups snapshot (main group only can see all groups)
  const availableGroups = getAvailableGroups();
  writeGroupsSnapshot(
    group.folder,
    isMain,
    availableGroups,
    new Set(Object.keys(registeredGroups)),
  );

  // A session id reported by this container is only valid if no `/new` landed
  // after the container started — otherwise it names a transcript that has
  // since been deleted, and saving it would strand the group in a resume loop.
  const containerStartedAt = Date.now();
  const persistSession = (newSessionId: string): void => {
    const resetAt = sessionResetAt[group.folder];
    if (!shouldPersistSessionId(resetAt, containerStartedAt)) {
      logger.info(
        { group: group.name, newSessionId, resetAt, containerStartedAt },
        'Ignoring session id from a container that predates /new',
      );
      return;
    }
    sessions[group.folder] = newSessionId;
    setSession(group.folder, newSessionId);
  };

  // Wrap onOutput to track session ID from streamed results
  const wrappedOnOutput = onOutput
    ? async (output: ContainerOutput) => {
        if (output.newSessionId) {
          persistSession(output.newSessionId);
        }
        await onOutput(output);
      }
    : undefined;

  try {
    const output = await runContainerAgent(
      group,
      {
        prompt,
        sessionId,
        groupFolder: group.folder,
        chatJid,
        isMain,
        assistantName: ASSISTANT_NAME,
        images,
      },
      (proc, containerName) =>
        queue.registerProcess(chatJid, proc, containerName, group.folder),
      wrappedOnOutput,
      (reschedule) => queue.registerHardTimer(chatJid, reschedule),
    );

    if (output.newSessionId) {
      persistSession(output.newSessionId);
    }

    if (output.status === 'error') {
      // If the session was not found, clear it so the next attempt starts fresh
      // instead of retrying the dead session forever. A transcript that exists
      // but has no conversation entries left in it (what `/new` racing a live
      // container leaves behind) fails differently, so the runner tags those
      // with SESSION_RESUME_FAILED rather than a message we'd have to guess at.
      if (
        output.error &&
        /no conversation found|SESSION_RESUME_FAILED/i.test(output.error) &&
        sessions[group.folder]
      ) {
        logger.warn(
          { group: group.name, sessionId: sessions[group.folder] },
          'Clearing dead session after "No conversation found" error',
        );
        deleteSession(group.folder);
        delete sessions[group.folder];
      }
      logger.error(
        { group: group.name, error: output.error },
        'Container agent error',
      );
      return 'error';
    }

    return 'success';
  } catch (err) {
    logger.error({ group: group.name, err }, 'Agent error');
    return 'error';
  }
}

async function startMessageLoop(): Promise<void> {
  if (messageLoopRunning) {
    logger.debug('Message loop already running, skipping duplicate start');
    return;
  }
  messageLoopRunning = true;

  logger.info(`NanoClaw running (trigger: @${ASSISTANT_NAME})`);

  while (true) {
    try {
      const jids = Object.keys(registeredGroups);
      const { messages, newTimestamp } = getNewMessages(
        jids,
        lastTimestamp,
        ASSISTANT_NAME,
      );

      if (messages.length > 0) {
        logger.info({ count: messages.length }, 'New messages');

        // Advance the "seen" cursor for all messages immediately
        lastTimestamp = newTimestamp;
        saveState();

        // Deduplicate by group
        const messagesByGroup = new Map<string, NewMessage[]>();
        for (const msg of messages) {
          const existing = messagesByGroup.get(msg.chat_jid);
          if (existing) {
            existing.push(msg);
          } else {
            messagesByGroup.set(msg.chat_jid, [msg]);
          }
        }

        for (const [chatJid, groupMessages] of messagesByGroup) {
          const group = registeredGroups[chatJid];
          if (!group) continue;

          const channel = findChannel(channels, chatJid);
          if (!channel) {
            logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
            continue;
          }

          const isMainGroup = group.isMain === true;
          const needsTrigger = !isMainGroup && group.requiresTrigger !== false;

          // For non-main groups, only act on trigger messages.
          // Non-trigger messages accumulate in DB and get pulled as
          // context when a trigger eventually arrives.
          if (needsTrigger) {
            const allowlistCfg = loadSenderAllowlist();
            const hasTrigger = groupMessages.some(
              (m) =>
                TRIGGER_PATTERN.test(m.content.trim()) &&
                (m.is_from_me ||
                  isTriggerAllowed(chatJid, m.sender, allowlistCfg)),
            );
            if (!hasTrigger) continue;
          }

          // Pull all messages since lastAgentTimestamp so non-trigger
          // context that accumulated between triggers is included.
          const allPending = getMessagesSince(
            chatJid,
            lastAgentTimestamp[chatJid] || '',
            ASSISTANT_NAME,
          );
          const messagesToSend =
            allPending.length > 0 ? allPending : groupMessages;
          const formatted = formatMessages(messagesToSend, TIMEZONE);

          // Collect images from piped messages and translate to container paths
          const pipeGroup = registeredGroups[chatJid];
          const pipedImages = pipeGroup
            ? messagesToSend
                .flatMap((m) => m.images || [])
                .filter((p) => fs.existsSync(p))
                .map((hostPath) => {
                  const gDir = resolveGroupFolderPath(pipeGroup.folder);
                  const rel = path.relative(gDir, hostPath);
                  return `/workspace/group/${rel}`;
                })
            : [];

          if (
            queue.sendMessage(
              chatJid,
              formatted,
              pipedImages.length > 0 ? pipedImages : undefined,
            )
          ) {
            logger.debug(
              { chatJid, count: messagesToSend.length },
              'Piped messages to active container',
            );
            lastAgentTimestamp[chatJid] =
              messagesToSend[messagesToSend.length - 1].timestamp;
            saveState();
            telegramRelay?.noteBatch(chatJid, messagesToSend);
            // Show typing indicator while the container processes the piped message
            channel
              .setTyping?.(chatJid, true)
              ?.catch((err) =>
                logger.warn({ chatJid, err }, 'Failed to set typing indicator'),
              );
          } else {
            // No active container — enqueue for a new one
            queue.enqueueMessageCheck(chatJid);
          }
        }
      }
    } catch (err) {
      logger.error({ err }, 'Error in message loop');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}

/**
 * Startup recovery: check for unprocessed messages in registered groups.
 * Handles crash between advancing lastTimestamp and processing messages.
 */
function recoverPendingMessages(): void {
  for (const [chatJid, group] of Object.entries(registeredGroups)) {
    const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
    const pending = getMessagesSince(chatJid, sinceTimestamp, ASSISTANT_NAME);
    if (pending.length > 0) {
      logger.info(
        { group: group.name, pendingCount: pending.length },
        'Recovery: found unprocessed messages',
      );
      queue.enqueueMessageCheck(chatJid);
    }
  }
}

function ensureContainerSystemRunning(): void {
  ensureContainerRuntimeRunning();
  cleanupOrphans();
}

async function main(): Promise<void> {
  ensureContainerSystemRunning();
  initDatabase();
  logger.info('Database initialized');
  loadState();
  restoreRemoteControl();

  // Start credential proxy (containers route API calls through this)
  const proxyServer = await startCredentialProxy(
    CREDENTIAL_PROXY_PORT,
    PROXY_BIND_HOST,
  );

  // Keep the launchd service log bounded — nothing else does, and an
  // unbounded log on a full disk is how this service last went down.
  startLogRotation();
  // Old per-group logs and API image copies — same hourly cadence.
  const sweep = () =>
    sweepGroupFiles(
      GROUPS_DIR,
      activeRuns().map((r) => r.logFile),
    );
  sweep();
  setInterval(sweep, LOG_CHECK_INTERVAL_MS).unref();

  // The old Claude Design MCP probe (design-probe.ts) is gone with standalone
  // Claude Design; design chats now sign in themselves (design-login.ts), and
  // the host keeps each org's login renewed so they never race to renew it.
  startDesignLoginKeeper();

  // Graceful shutdown handlers
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutdown signal received');
    proxyServer.close();
    await queue.shutdown(10000);
    stopAllRuns();
    telegramRelay?.stop();
    for (const ch of channels) await ch.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Handle /stop command — hard-kill the running container and tell the user
  // where the agent was, so they can resume by sending the next message.
  /** Resolves true when there was a running agent to stop. */
  async function handleStop(chatJid: string): Promise<boolean> {
    const group = registeredGroups[chatJid];
    if (!group) return false;
    const channel = findChannel(channels, chatJid);
    if (!channel) return false;

    const info = queue.getActiveContainer(chatJid);
    if (!info) {
      await channel.sendMessage(chatJid, '⚠️ Nothing running to stop.');
      return false;
    }

    // Read transcript BEFORE killing so we have the agent's most recent state.
    const sessionId = sessions[group.folder];
    const activity = sessionId
      ? extractLastActivity(group.folder, sessionId)
      : null;

    logger.info(
      { chatJid, containerName: info.containerName },
      '/stop received, killing container',
    );
    killContainer(chatJid, info);

    await channel.sendMessage(chatJid, formatStopSummary(activity));
    return true;
  }

  // Graceful runtime stop first, force-kill the host child as a fallback.
  function killContainer(
    chatJid: string,
    info: NonNullable<ReturnType<typeof queue.getActiveContainer>>,
  ): void {
    exec(stopContainer(info.containerName), { timeout: 10000 }, (err) => {
      if (err && !info.proc.killed) {
        logger.warn(
          { chatJid, containerName: info.containerName, err },
          'Graceful stop failed, force-killing host process',
        );
        info.proc.kill('SIGKILL');
      }
    });
  }

  /**
   * Stop the session in `containerName` and start a new one that carries on,
   * opening with `prompt`. Does nothing when that session has already ended.
   */
  async function stopAndResume(
    chatJid: string,
    containerName: string,
    prompt: string,
  ): Promise<void> {
    const channel = findChannel(channels, chatJid);
    const info = queue.getActiveContainer(chatJid);
    if (!info || info.containerName !== containerName) {
      await channel?.sendMessage(
        chatJid,
        'That session already ended, so there was nothing to stop. The change applies from your next message.',
      );
      return;
    }
    logger.info({ chatJid, containerName }, 'Stopping agent to resume it');
    // Queued before the kill: the queue starts the next session as soon as
    // this container exits.
    pendingResumes[chatJid] = prompt;
    queue.enqueueMessageCheck(chatJid);
    killContainer(chatJid, info);
    await channel?.sendMessage(
      chatJid,
      '🔄 Stopped the agent. Resuming it in a new session…',
    );
  }

  // /info — non-destructive status report. Shows what the main agent and any
  // running subagents are currently doing so the user can tell if a long run
  // is making progress or stuck.
  async function handleInfo(chatJid: string): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    const info = queue.getActiveContainer(chatJid);
    if (!info) {
      await channel.sendMessage(chatJid, 'ℹ️ Bot is idle. Nothing running.');
      return;
    }

    const sessionId = sessions[group.folder];
    const mainActivity = sessionId
      ? extractLastActivity(group.folder, sessionId)
      : null;
    const subagents = sessionId
      ? extractSubagentActivity(group.folder, sessionId)
      : [];

    await channel.sendMessage(
      chatJid,
      formatInfoSummary(info.containerName, mainActivity, subagents),
    );
  }

  async function handleUsage(chatJid: string): Promise<void> {
    const channel = findChannel(channels, chatJid);
    if (!channel) return;
    const org = resolveGroupOrg(
      registeredGroups[chatJid]?.containerConfig?.org,
    );
    if (!org) {
      await channel.sendMessage(
        chatJid,
        '⚠️ This chat is set to an org that no longer exists in .env.',
      );
      return;
    }
    try {
      const usage = await fetchOrgUsage(org);
      await channel.sendMessage(
        chatJid,
        formatUsage(org.name, usage, new Date(), TIMEZONE),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await channel.sendMessage(
        chatJid,
        `⚠️ Couldn't get usage for ${org.name}: ${msg}`,
      );
    }
  }

  // "nosleep" / "yessleep" — configure this group's hard container runtime cap.
  //   nosleep  → no cap (only the idle timeout can reap the container)
  //   yessleep → restore the default cap (CONTAINER_TIMEOUT)
  // Persists per-group and live-applies to a container that is already running,
  // so it can rescue an in-progress long task.
  async function handleSleepConfig(
    chatJid: string,
    noSleep: boolean,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    const containerConfig = { ...group.containerConfig, noSleep };
    if (!noSleep) delete containerConfig.timeout; // yessleep → default cap
    const updated = { ...group, containerConfig };

    try {
      setRegisteredGroup(chatJid, updated);
      registeredGroups[chatJid] = updated;
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist sleep config');
      await channel.sendMessage(chatJid, '⚠️ Failed to save sleep setting.');
      return;
    }

    // Live-apply to the running container, if any.
    const capMs = noSleep ? null : CONTAINER_TIMEOUT;
    const applied = queue.rescheduleHardTimer(chatJid, capMs);

    const hours = Math.round((CONTAINER_TIMEOUT / 3_600_000) * 10) / 10;
    const scope = applied ? ' (applied to the running agent too)' : '';
    await channel.sendMessage(
      chatJid,
      noSleep
        ? `🌙 nosleep: this chat's agent will run with no time cap${scope}. Send "yessleep" to restore the ${hours}h cap.`
        : `😴 yessleep: this chat's agent is capped at ${hours}h again${scope}.`,
    );
  }

  // "/godmode" (status), "/godmode on", "/godmode off" — host terminal access.
  //
  // Main chat only, and only the owner may flip it: while it is on, the agent
  // can run commands on this Mac as the user, outside the container sandbox.
  // The state file lives in ~/.config/nanoclaw and is re-read on every command
  // the agent asks for, so "off" revokes a container that is already running.
  async function handleGodModeCommand(
    chatJid: string,
    arg: string,
    isOwner: boolean,
    sender: string,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    if (!group.isMain) {
      await channel.sendMessage(
        chatJid,
        '⚠️ godmode is only available in the main chat.',
      );
      return;
    }

    const status = getGodModeStatus(group.folder);
    const describe = () => {
      const since = status.changedAt
        ? ` since ${new Date(status.changedAt).toLocaleString('en-GB', { timeZone: TIMEZONE })}`
        : '';
      return status.enabled
        ? `🔓 godmode is ON${since} — I can run terminal commands on this machine. Send /godmode off to revoke.`
        : `🔒 godmode is OFF${since ? ` (last change${since})` : ''} — terminal commands on this machine are refused. Send /godmode on to allow them.`;
    };

    // No argument → report status. Anyone in the main chat may ask.
    if (!arg) {
      await channel.sendMessage(chatJid, describe());
      return;
    }

    if (arg !== 'on' && arg !== 'off') {
      await channel.sendMessage(
        chatJid,
        'Usage: /godmode (status), /godmode on, /godmode off.',
      );
      return;
    }

    if (!isOwner) {
      await channel.sendMessage(
        chatJid,
        '⚠️ Only the owner can change godmode.',
      );
      return;
    }

    const enabled = arg === 'on';
    if (enabled === status.enabled) {
      await channel.sendMessage(chatJid, `Already ${arg}. ${describe()}`);
      return;
    }

    try {
      setGodMode(group.folder, enabled, sender);
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist godmode state');
      await channel.sendMessage(chatJid, '⚠️ Failed to save godmode setting.');
      return;
    }

    await channel.sendMessage(
      chatJid,
      enabled
        ? '🔓 godmode ON. I can now run terminal commands on this machine — as your user, outside the container sandbox, with whatever access you have. ' +
            'Ask me in plain language ("check what\'s on port 3000", "restart the service") and I\'ll run it and report back. Send /godmode off when you\'re done.'
        : '🔒 godmode OFF. Terminal commands on this machine are refused again, including from an agent that is still running.',
    );
  }

  // "/docker-restart" — force-restart the container runtime. Owner only, any
  // chat: a wedged Docker daemon stalls every group at once, and the owner
  // should be able to kick it from whichever chat they noticed it in.
  async function handleDockerRestartCommand(
    chatJid: string,
    isOwner: boolean,
  ): Promise<void> {
    const channel = findChannel(channels, chatJid);
    if (!channel) return;
    if (!isOwner) {
      await channel.sendMessage(
        chatJid,
        '⚠️ Only the owner can restart Docker.',
      );
      return;
    }
    await channel.sendMessage(
      chatJid,
      '🐳 Restarting Docker… every running agent will be cut off and their messages retried once it is back. This usually takes 30–60s.',
    );
    const result = await restartContainerRuntime();
    await channel.sendMessage(
      chatJid,
      result.ok
        ? `🐳 Docker is back (server ${result.version}) after ${Math.round(result.durationMs / 1000)}s. Agents will pick up pending messages on the next incoming message in each chat.`
        : `⚠️ Docker restart failed after ${Math.round(result.durationMs / 1000)}s: ${result.error}\nSteps taken: ${result.steps.join(' → ')}`,
    );
  }

  // "/simulator" (status), "/simulator on", "/simulator off" — iOS Simulator
  // access through Maestro. Any chat may be enabled; only the owner may flip
  // it. Re-read per request, so "off" revokes a running container.
  async function handleSimulatorCommand(
    chatJid: string,
    arg: string,
    isOwner: boolean,
    sender: string,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    const status = getSimulatorStatus(group.folder);
    const describe = () => {
      const since = status.changedAt
        ? ` since ${new Date(status.changedAt).toLocaleString('en-GB', { timeZone: TIMEZONE })}`
        : '';
      return status.enabled
        ? `📱 simulator is ON${since} — I can drive the iOS Simulator and Android Emulator (screenshots, taps, flows). Screenshots land in /workspace/group/maestro/. Send /simulator off to revoke.`
        : `📵 simulator is OFF${since ? ` (last change${since})` : ''} — simulator/emulator actions are refused. Send /simulator on to allow them.`;
    };

    if (!arg) {
      await channel.sendMessage(chatJid, describe());
      return;
    }

    if (arg !== 'on' && arg !== 'off') {
      await channel.sendMessage(
        chatJid,
        'Usage: /simulator (status), /simulator on, /simulator off.',
      );
      return;
    }

    if (!isOwner) {
      await channel.sendMessage(
        chatJid,
        '⚠️ Only the owner can change simulator access.',
      );
      return;
    }

    const enabled = arg === 'on';
    if (enabled === status.enabled) {
      await channel.sendMessage(chatJid, `Already ${arg}. ${describe()}`);
      return;
    }

    try {
      setSimulator(group.folder, enabled, sender);
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist simulator state');
      await channel.sendMessage(
        chatJid,
        '⚠️ Failed to save simulator setting.',
      );
      return;
    }

    await channel.sendMessage(
      chatJid,
      enabled
        ? '📱 simulator ON. I can now drive the iOS Simulator and Android Emulator on this Mac through Maestro — inspect the screen, tap and type by element label, run flows, and take screenshots. ' +
            'Ask in plain language ("open the app and screenshot the login screen"). Send /simulator off when you\'re done.'
        : '📵 simulator OFF. simulator/emulator actions are refused again, including from an agent that is still running.',
    );
  }

  // "/tools" — which optional MCP servers this chat's agent gets.
  // "/tools <name> on|off" — switch one (owner only). A running container
  // gets the new set live (setMcpServers in the agent-runner); a task
  // container, or one that can't take the signal, is closed instead.
  async function handleToolsCommand(
    chatJid: string,
    arg: string,
    isOwner: boolean,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    if (!arg) {
      await channel.sendMessage(chatJid, formatToolsStatus(group));
      return;
    }

    const usage = `Usage: /tools, or /tools <name> on|off — names: ${TOGGLEABLE_MCP.map((t) => t.id).join(', ')}.`;
    const m = /^(\S+)\s+(on|off)$/i.exec(arg);
    const info = m ? findMcpTool(m[1]) : undefined;
    if (!m || !info) {
      await channel.sendMessage(chatJid, usage);
      return;
    }
    if (!isOwner) {
      await channel.sendMessage(chatJid, '⚠️ Only the owner can change tools.');
      return;
    }

    const enabled = m[2].toLowerCase() === 'on';
    if (isMcpEnabled(group, info.id) === enabled) {
      await channel.sendMessage(
        chatJid,
        `${info.label} is already ${enabled ? 'on' : 'off'} for this chat.`,
      );
      return;
    }
    const unavailable = enabled ? mcpUnavailableReason(info.id, group) : null;
    if (unavailable) {
      await channel.sendMessage(chatJid, `⚠️ ${unavailable}`);
      return;
    }

    const updated = withMcpSetting(group, info.id, enabled);
    try {
      setRegisteredGroup(chatJid, updated);
      registeredGroups[chatJid] = updated;
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist tools setting');
      await channel.sendMessage(chatJid, '⚠️ Failed to save tools setting.');
      return;
    }

    // Push the new set into the running session. The agent-runner reports
    // whether it connected. If there's no live container to take it, the next
    // one starts with the new set; a task container is wound down.
    // Design changes how the container signs in (design-login.ts), which a
    // running session can't pick up, so it always starts a fresh container.
    const live =
      info.id !== 'design' &&
      queue.sendMcpSwitch(chatJid, disabledMcpServers(updated));
    if (!live) queue.closeStdin(chatJid);

    // A session that's still open keeps its old tools until it ends, which
    // can take a while. Say so, and offer to restart it right away.
    const open = live
      ? undefined
      : queue.listActive().find((a) => a.groupJid === chatJid);
    if (open) {
      const text = formatToolWaiting(info.label, enabled, open);
      const offered =
        !open.isTask &&
        (await channel.sendTapAction?.(chatJid, text, RESUME_REACTION, () =>
          stopAndResume(
            chatJid,
            open.containerName,
            formatToolResumePrompt(info.label, enabled),
          ),
        ));
      if (!offered) await channel.sendMessage(chatJid, text);
      return;
    }

    await channel.sendMessage(
      chatJid,
      live
        ? `${enabled ? '🟢' : '⚪️'} ${info.label} ${enabled ? 'ON' : 'OFF'} for this chat. ${enabled ? 'Connecting it to' : 'Removing it from'} the running session now.`
        : `${enabled ? '🟢' : '⚪️'} ${info.label} ${enabled ? 'ON' : 'OFF'} for this chat. Applies from your next message.`,
    );
  }

  // "/docs" — shared CLAUDE.md files above this chat's mounts (scoped-docs.ts).
  // "/docs <name> on|off" — opt in or out (owner only). Unlike /mount this
  // doesn't close the container: a doc switched on is sent into the running
  // session, one switched off gets a stop note. Either way the next container
  // starts from the saved set.
  async function handleDocsCommand(
    chatJid: string,
    arg: string,
    isOwner: boolean,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    const docs = findScopedDocs(group);
    if (!arg) {
      await channel.sendMessage(chatJid, formatDocsStatus(docs));
      return;
    }

    const m = /^(.+?)\s+(on|off)$/i.exec(arg);
    const doc = m ? resolveScopedDoc(docs, m[1]) : undefined;
    if (!m || !doc) {
      await channel.sendMessage(
        chatJid,
        formatDocsStatus(
          docs,
          m ? `No shared doc matches *${m[1]}*.` : 'Usage: /docs <name> on|off',
        ),
      );
      return;
    }
    if (!isOwner) {
      await channel.sendMessage(chatJid, '⚠️ Only the owner can change docs.');
      return;
    }

    const enabled = m[2].toLowerCase() === 'on';
    if (doc.enabled === enabled) {
      await channel.sendMessage(
        chatJid,
        `*${doc.name}* is already ${enabled ? 'on' : 'off'} for this chat.`,
      );
      return;
    }

    let body = '';
    if (enabled) {
      try {
        body = readScopedDoc(doc);
      } catch (err) {
        logger.error({ err, path: doc.filePath }, 'Failed to read shared doc');
        await channel.sendMessage(
          chatJid,
          `⚠️ Could not read ${doc.filePath}.`,
        );
        return;
      }
    }

    const updated = withDocSetting(group, doc.filePath, enabled);
    try {
      setRegisteredGroup(chatJid, updated);
      registeredGroups[chatJid] = updated;
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist docs setting');
      await channel.sendMessage(chatJid, '⚠️ Failed to save docs setting.');
      return;
    }

    const sessionId = sessions[group.folder];
    if (enabled) {
      const live = queue.sendMessage(chatJid, wrapDocOn(doc, body));
      if (live) recordInjectedDoc(group.folder, sessionId, doc.filePath);
      logger.info(
        { group: group.name, doc: doc.filePath, bytes: body.length, live },
        'Shared doc on',
      );
      await channel.sendMessage(
        chatJid,
        live
          ? `🟢 *${doc.name}* ON for this chat — sent into the running session.`
          : `🟢 *${doc.name}* ON for this chat. Loads from your next message.`,
      );
      return;
    }

    // Off: a running agent holds it either from its system prompt or from an
    // earlier injection, so tell it to stop. Its tokens stay until /new.
    const live = queue.sendMessage(chatJid, wrapDocOff(doc));
    const stillInHistory = getInjectedDocs(group.folder, sessionId).includes(
      doc.filePath,
    );
    logger.info(
      { group: group.name, doc: doc.filePath, live },
      'Shared doc off',
    );
    await channel.sendMessage(
      chatJid,
      [
        `⚪️ *${doc.name}* OFF for this chat.${live ? ' Told the running session to stop following it.' : ''}`,
        live || stillInHistory
          ? 'It still takes up context in this session — send /new to drop it fully.'
          : 'Leaves the prompt from your next message.',
      ].join('\n'),
    );
  }

  // "/ssh", "/ssh on|off", "/ssh-list", "/ssh-add <key>", "/ssh-remove <key>"
  // — host ~/.ssh keys for this chat's container (ssh-keys.ts). Changing
  // them is owner only. Keys are mounted at container start, so a change
  // closes the running container like /mount.
  async function handleSshCommand(
    chatJid: string,
    command: 'ssh' | 'ssh-list' | 'ssh-add' | 'ssh-remove',
    arg: string,
    isOwner: boolean,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    if (command === 'ssh-list') {
      await channel.sendMessage(chatJid, formatKeyList(group));
      return;
    }
    if (command === 'ssh' && !arg) {
      await channel.sendMessage(chatJid, formatSshStatus(group));
      return;
    }

    let updated: RegisteredGroup;
    let message: string;
    if (command === 'ssh') {
      const m = /^(on|off)$/i.exec(arg);
      if (!m) {
        await channel.sendMessage(chatJid, 'Usage: /ssh, or /ssh on|off');
        return;
      }
      if (!isOwner) {
        await channel.sendMessage(chatJid, '⚠️ Only the owner can change SSH.');
        return;
      }
      const enabled = m[1].toLowerCase() === 'on';
      if (isSshEnabled(group) === enabled) {
        await channel.sendMessage(
          chatJid,
          `SSH is already ${enabled ? 'on' : 'off'} for this chat.`,
        );
        return;
      }
      updated = withSshEnabled(group, enabled);
      message = enabled
        ? `🟢 SSH ON for this chat. Applies from your next message.\n\n${formatSshStatus(updated)}`
        : '⚪️ SSH OFF for this chat. Keys are removed from the container from your next message.';
    } else {
      if (!isOwner) {
        await channel.sendMessage(chatJid, '⚠️ Only the owner can change SSH.');
        return;
      }
      const change =
        command === 'ssh-add' ? addKeys(group, arg) : removeKeys(group, arg);
      if (!change.ok || !change.updated) {
        await channel.sendMessage(chatJid, change.message);
        return;
      }
      updated = change.updated;
      message = change.message;
    }

    try {
      setRegisteredGroup(chatJid, updated);
      registeredGroups[chatJid] = updated;
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist SSH setting');
      await channel.sendMessage(chatJid, '⚠️ Failed to save SSH setting.');
      return;
    }
    logger.info(
      { group: group.name, ssh: updated.containerConfig?.ssh },
      'SSH setting changed',
    );
    queue.closeStdin(chatJid);
    await channel.sendMessage(chatJid, message);
  }

  // "/mounts" — extra host folders this chat's container gets. "/mount <path>"
  // and "/unmount <path|name>" change them (owner only). Mounts are fixed at
  // container start, so a change closes the running container like /tools.
  async function handleMountsCommand(
    chatJid: string,
    command: 'mounts' | 'mount' | 'unmount',
    arg: string,
    isOwner: boolean,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;
    const isMain = group.isMain === true;

    if (command === 'mounts') {
      await channel.sendMessage(chatJid, formatMounts(group, isMain));
      return;
    }
    if (!isOwner) {
      await channel.sendMessage(
        chatJid,
        '⚠️ Only the owner can change mounts.',
      );
      return;
    }

    const change =
      command === 'mount'
        ? addMount(group, isMain, arg)
        : removeMount(group, arg);
    if (!change.ok || !change.updated) {
      await channel.sendMessage(chatJid, change.message);
      return;
    }

    try {
      setRegisteredGroup(chatJid, change.updated);
      registeredGroups[chatJid] = change.updated;
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist mounts');
      await channel.sendMessage(chatJid, '⚠️ Failed to save mounts.');
      return;
    }

    queue.closeStdin(chatJid);
    await channel.sendMessage(chatJid, change.message);
  }

  // "/git-info" — branch of every mounted repo on the user's machine vs the
  // agent, plus any worktrees. Read-only, so anyone in the chat may ask.
  async function handleGitInfoCommand(chatJid: string): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;
    try {
      await channel.sendMessage(
        chatJid,
        await describeGitInfo(group, group.isMain === true),
      );
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to collect git info');
      await channel.sendMessage(chatJid, '⚠️ Failed to read git info.');
    }
  }

  // "/prisma-db-generate" — regenerate the Prisma clients of this chat's
  // repos on the Mac now, even if the schema is unchanged. Same fixed command
  // and safety checks as the automatic post-turn sync (see host-prisma.ts),
  // so anyone in the chat may run it.
  async function handlePrismaGenerateCommand(chatJid: string): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;
    try {
      const outcomes = await syncHostPrisma(
        chatJid,
        hostReposForGroup(group, group.isMain === true),
        { force: true },
      );
      await channel.sendMessage(chatJid, formatSyncOutcomes(outcomes));
    } catch (err) {
      logger.error({ err, chatJid }, 'Manual Prisma generate failed');
      await channel.sendMessage(chatJid, '⚠️ Prisma generate failed to run.');
    }
  }

  // "/git-safety" (status), "/git-safety on", "/git-safety off" — keeps the
  // agent on the user's checked-out branch (no worktrees, branch switches,
  // stashes or hard resets). On by default for every chat; only the owner may
  // flip it. Read at container start, so a change closes the running one.
  async function handleGitSafetyCommand(
    chatJid: string,
    arg: string,
    isOwner: boolean,
    sender: string,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    const status = getGitSafetyStatus(group.folder);
    const describe = () => {
      const since = status.changedAt
        ? ` since ${new Date(status.changedAt).toLocaleString('en-GB', { timeZone: TIMEZONE })}`
        : '';
      return status.enabled
        ? `🛡️ git safety is ON${since} — I work on whichever branch you have checked out, with no worktrees, branch switches, stashes or hard resets. Send /git-safety off to lift it.`
        : `⚠️ git safety is OFF${since} — I may create worktrees and switch branches. Send /git-safety on to restore it.`;
    };

    if (!arg) {
      await channel.sendMessage(chatJid, describe());
      return;
    }

    if (arg !== 'on' && arg !== 'off') {
      await channel.sendMessage(
        chatJid,
        'Usage: /git-safety (status), /git-safety on, /git-safety off.',
      );
      return;
    }

    if (!isOwner) {
      await channel.sendMessage(
        chatJid,
        '⚠️ Only the owner can change git safety.',
      );
      return;
    }

    const enabled = arg === 'on';
    if (enabled === status.enabled) {
      await channel.sendMessage(chatJid, `Already ${arg}. ${describe()}`);
      return;
    }

    try {
      setGitSafety(group.folder, enabled, sender);
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist git safety state');
      await channel.sendMessage(
        chatJid,
        '⚠️ Failed to save git safety setting.',
      );
      return;
    }

    // The flag is baked in at container start: wind down the running one so
    // the next message starts fresh with the new setting.
    queue.closeStdin(chatJid);

    await channel.sendMessage(
      chatJid,
      (enabled
        ? "🛡️ git safety ON. I'll stay on whichever branch you have checked out — no worktrees, branch switches, stashes or hard resets."
        : '⚠️ git safety OFF. I may create worktrees and switch branches again.') +
        ' Applies from your next message; anything already running finishes under the old setting.',
    );
  }

  // The model this chat's next container will run on: per-group override
  // (set via /model) or the global default.
  function currentModelId(chatJid: string): string {
    return registeredGroups[chatJid]?.containerConfig?.model || AGENT_MODEL;
  }

  // "/models" — list the models this chat can switch to, numbered, with the
  // current one marked. Read-only, so allowed for anyone in the chat.
  async function handleModelsList(chatJid: string): Promise<void> {
    const channel = findChannel(channels, chatJid);
    if (!channel) return;
    const active = currentModelId(chatJid);
    const lines = AVAILABLE_MODELS.map(
      (m, i) => `${i + 1}. ${m.label}${m.id === active ? '  ← current' : ''}`,
    );
    await channel.sendMessage(
      chatJid,
      `Available models — switch with /model <number|name>:\n${lines.join('\n')}`,
    );
  }

  // "/org" — which Anthropic identity this chat runs as, and what else is
  // available. Read-only, so anyone in the chat may ask.
  async function handleOrgCommand(chatJid: string): Promise<void> {
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    const orgs = listOrgs();
    if (orgs.length === 0) {
      await channel.sendMessage(
        chatJid,
        '⚠️ No Anthropic identity configured. Set CLAUDE_CODE_OAUTH_TOKEN (or an ANTHROPIC_ORG_<NAME>_OAUTH_TOKEN) in .env.',
      );
      return;
    }

    const active = resolveGroupOrg(
      registeredGroups[chatJid]?.containerConfig?.org,
    );
    const lines = orgs.map((o) => {
      const mode = o.authMode === 'oauth' ? 'OAuth' : 'API key';
      const note =
        o.authMode === 'api-key' ? '    (no Claude Design access)' : '';
      const marker = o.name === active?.name ? '  ← active' : '';
      return `  ${o.name} — ${mode}${note}${marker}`;
    });

    await channel.sendMessage(
      chatJid,
      `This chat: ${active?.name ?? 'none'}` +
        `${active ? ` (${active.authMode === 'oauth' ? 'OAuth' : 'API key'})` : ''}\n\n` +
        `${lines.join('\n')}\n\nSwitch with /switch <name>`,
    );
  }

  // "/switch <org>" — change the identity this chat authenticates as.
  // Owner only. Applies on the next container: the running one already holds a
  // token scoped to the old org and cannot be re-scoped in place.
  async function handleSwitchCommand(
    chatJid: string,
    arg: string,
    isOwner: boolean,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    if (!arg) {
      await channel.sendMessage(
        chatJid,
        'Usage: /switch <org>. Run /org to see what is available.',
      );
      return;
    }

    if (!isOwner) {
      await channel.sendMessage(
        chatJid,
        '⚠️ Only the owner can switch the Anthropic identity.',
      );
      return;
    }

    const org = resolveOrg(arg);
    if (!org) {
      const names = listOrgs()
        .map((o) => o.name)
        .join(', ');
      await channel.sendMessage(
        chatJid,
        `⚠️ Unknown org "${arg}". Available: ${names || 'none configured'}.`,
      );
      return;
    }

    const current = resolveGroupOrg(group.containerConfig?.org);
    if (current?.name === org.name) {
      await channel.sendMessage(
        chatJid,
        `Already on ${org.name}. Nothing to do.`,
      );
      return;
    }

    const containerConfig = { ...group.containerConfig, org: org.name };
    const updated = { ...group, containerConfig };
    try {
      setRegisteredGroup(chatJid, updated);
      registeredGroups[chatJid] = updated;
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist org switch');
      await channel.sendMessage(chatJid, '⚠️ Failed to save org setting.');
      return;
    }

    // End the current session: it holds a credential scoped to the old
    // identity, and carrying that conversation across accounts is exactly what
    // switching is meant to prevent. Org-scoped caches go with it.
    queue.closeStdin(chatJid);
    for (const target of collectResetTargets(group.folder)) {
      if (target.kind !== 'cache') continue; // history is not identity-scoped
      for (const p of target.paths) {
        try {
          fs.rmSync(p, { recursive: true, force: true });
        } catch (err) {
          logger.warn(
            { err, chatJid, target: target.label },
            'Failed to clear org-scoped cache on switch',
          );
        }
      }
    }

    logger.info(
      { chatJid, org: org.name, authMode: org.authMode },
      'Anthropic identity switched via /switch',
    );
    const noLogin =
      isMcpEnabled(updated, 'design') && designLoginMissing(updated);
    const designNote = noLogin
      ? `\n\n⚠️ Design is off until this account is signed in. ${noLogin}`
      : '';
    await channel.sendMessage(
      chatJid,
      `Switched to ${org.name} (${org.authMode === 'oauth' ? 'OAuth' : 'API key'}). ` +
        `The next message starts a fresh session on that account.${designNote}`,
    );
  }

  // "/model" (show current) and "/model <number|name>" (switch — owner only).
  async function handleModelCommand(
    chatJid: string,
    arg: string,
    isOwner: boolean,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    // No argument → report the current model.
    if (!arg) {
      const id = currentModelId(chatJid);
      await channel.sendMessage(
        chatJid,
        `Current model for this chat: ${modelLabel(id)} (${id}). Use /models to see options.`,
      );
      return;
    }

    // Switching is owner-only.
    if (!isOwner) {
      await channel.sendMessage(
        chatJid,
        '⚠️ Only the owner can switch the model.',
      );
      return;
    }

    const choice = resolveModelChoice(arg);
    if (!choice) {
      const list = AVAILABLE_MODELS.map((m, i) => `${i + 1}. ${m.label}`).join(
        '\n',
      );
      await channel.sendMessage(
        chatJid,
        `⚠️ Unknown model "${arg}". Pick one:\n${list}`,
      );
      return;
    }

    const containerConfig = { ...group.containerConfig, model: choice.id };
    const updated = { ...group, containerConfig };
    try {
      setRegisteredGroup(chatJid, updated);
      registeredGroups[chatJid] = updated;
    } catch (err) {
      logger.error({ err, chatJid }, 'Failed to persist model switch');
      await channel.sendMessage(chatJid, '⚠️ Failed to save model setting.');
      return;
    }

    // Apply live to a running container via IPC (agent-runner calls
    // query.setModel), else it applies on the next spawn from the persisted
    // per-group config.
    const applied = queue.sendModelSwitch(chatJid, choice.id);
    const note = applied
      ? ' Applied to the running agent — takes effect from its next turn.'
      : ' Applies to your next message.';
    await channel.sendMessage(
      chatJid,
      `✅ Model set to ${choice.label} (${choice.id}) for this chat.${note}`,
    );
  }

  // Handle /remote-control and /remote-control-end commands
  async function handleRemoteControl(
    command: string,
    chatJid: string,
    msg: NewMessage,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group?.isMain) {
      logger.warn(
        { chatJid, sender: msg.sender },
        'Remote control rejected: not main group',
      );
      return;
    }

    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    if (command === '/remote-control') {
      const result = await startRemoteControl(
        msg.sender,
        chatJid,
        process.cwd(),
      );
      if (result.ok) {
        await channel.sendMessage(chatJid, result.url);
      } else {
        await channel.sendMessage(
          chatJid,
          `Remote Control failed: ${result.error}`,
        );
      }
    } else {
      const result = stopRemoteControl();
      if (result.ok) {
        await channel.sendMessage(chatJid, 'Remote Control session ended.');
      } else {
        await channel.sendMessage(chatJid, result.error);
      }
    }
  }

  // /pin <text>, 📌 <text>, /pins, /unpin <n> — manage durable pinned
  // instructions for this group. Intercepted before storage so the bot's
  // conversation isn't polluted; pins are written to groups/<folder>/CLAUDE.md
  // under a dedicated section and become part of the system prompt on every
  // future container run, surviving compactions and restarts.
  async function handlePinCommand(
    chatJid: string,
    rawText: string,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    const text = rawText.trim();
    if (text === '/pins') {
      await channel.sendMessage(chatJid, formatPinList(listPins(group.folder)));
      return;
    }
    const unpinMatch = /^\/unpin\s+(\d+)\s*$/.exec(text);
    if (unpinMatch) {
      const result = removePin(group.folder, parseInt(unpinMatch[1], 10));
      await channel.sendMessage(chatJid, result.message);
      return;
    }
    // /pin <text> or 📌 <text>
    let payload: string | null = null;
    if (text.startsWith('/pin ')) payload = text.slice(5);
    else if (text.startsWith('📌')) payload = text.slice('📌'.length);
    if (payload === null) return;
    const result = addPin(group.folder, payload);
    await channel.sendMessage(chatJid, result.message);
  }

  function isPinCommand(text: string): boolean {
    if (text === '/pins' || /^\/unpin\s+\d+\s*$/.test(text)) return true;
    if (text.startsWith('/pin ')) return true;
    if (text.startsWith('📌')) return true;
    return false;
  }

  // /consume <name>, /consume, /consumables, /consumed — load a reference
  // document into the running agent's context. Main only: non-main groups
  // already get groups/global/CLAUDE.md in their system prompt, so there is
  // nothing for them to consume. Intercepted before storage.
  //
  // The bare forms all print the same menu (available + what's loaded) rather
  // than splitting "what can I load" and "what did I load" across two
  // near-identical command names.
  async function handleConsumeCommand(
    chatJid: string,
    rawText: string,
  ): Promise<void> {
    const group = registeredGroups[chatJid];
    if (!group) return;
    const channel = findChannel(channels, chatJid);
    if (!channel) return;

    if (!group.isMain) {
      await channel.sendMessage(
        chatJid,
        '⚠️ /consume is only available in the main chat — other groups already load the agent roster automatically.',
      );
      return;
    }

    const sessionId = sessions[group.folder] ?? '';
    const items = listConsumables();
    const consumed = getConsumed(group.folder, sessionId);

    const text = rawText.trim();
    const arg = /^\/consume\s+/i.test(text)
      ? text.replace(/^\/consume\s+/i, '').trim()
      : '';

    if (!arg) {
      await channel.sendMessage(
        chatJid,
        formatConsumablesMenu(items, consumed),
      );
      return;
    }

    const match = resolveConsumable(arg);
    if (!match) {
      await channel.sendMessage(
        chatJid,
        formatConsumablesMenu(items, consumed, `No match for *${arg}*.`),
      );
      return;
    }

    let body: string;
    try {
      body = readConsumable(match);
    } catch (err) {
      logger.error({ err, slug: match.slug }, 'Failed to read consumable');
      await channel.sendMessage(chatJid, `⚠️ Could not read ${match.relPath}.`);
      return;
    }

    const payload = wrapConsumable(match, body);
    const delivered = queue.sendMessage(chatJid, payload);
    if (!delivered) {
      (pendingConsumables[chatJid] ??= []).push(payload);
    }
    recordConsumed(group.folder, sessionId, match, body.length);

    logger.info(
      { group: group.name, slug: match.slug, bytes: body.length, delivered },
      'Consumed document',
    );

    const size = `${approxTokens(body.length)} tokens`;
    await channel.sendMessage(
      chatJid,
      delivered
        ? `🍽️ Consumed *${match.label}* — ${size}.`
        : `🍽️ Queued *${match.label}* — ${size}. No agent is running; it loads on the next message.`,
    );
  }

  // "/telegram ..." — link a Telegram bot to this room; see telegram-relay.ts.
  // A link message carries a bot token, so it is removed from the room first,
  // whoever sent it and whether or not it works.
  async function handleTelegramCommand(
    chatJid: string,
    msg: NewMessage,
    arg: string,
    isOwner: boolean,
  ): Promise<void> {
    const channel = findChannel(channels, chatJid);
    if (!channel) return;
    if (!telegramRelay) {
      await channel.sendMessage(
        chatJid,
        '⚠️ The Telegram relay isn’t running.',
      );
      return;
    }
    let tokenNote = '';
    if (/^link\s+\S/i.test(arg)) {
      try {
        if (!channel.deleteMessage) throw new Error('unsupported');
        await channel.deleteMessage(chatJid, msg.id);
      } catch (err) {
        logger.warn({ err, chatJid }, 'Could not remove bot token message');
        tokenNote =
          '\n\n⚠️ I couldn’t delete your message with the token — please delete it yourself.';
      }
    }
    const reply = await telegramRelay.handleCommand(
      chatJid,
      arg,
      isOwner,
      msg.sender,
    );
    await channel.sendMessage(chatJid, reply + tokenNote);
  }

  function isConsumeCommand(text: string): boolean {
    const t = text.trim().toLowerCase();
    return (
      t === '/consume' ||
      t === '/consumables' ||
      t === '/consumed' ||
      /^\/consume\s+\S/.test(t)
    );
  }

  // Channel callbacks (shared by all channels)
  const channelOpts = {
    onMessage: (chatJid: string, msg: NewMessage) => {
      // Remote control commands — intercept before storage
      const trimmed = msg.content.trim();
      if (trimmed === '/remote-control' || trimmed === '/remote-control-end') {
        handleRemoteControl(trimmed, chatJid, msg).catch((err) =>
          logger.error({ err, chatJid }, 'Remote control command error'),
        );
        return;
      }

      // /stop — manual cancel of the active container, intercepted before
      // storage so it never reaches the agent or the message log.
      if (trimmed === '/stop') {
        handleStop(chatJid).catch((err) =>
          logger.error({ err, chatJid }, 'Stop command error'),
        );
        return;
      }

      // /info — non-destructive status report on the active container,
      // intercepted before storage so it never reaches the agent.
      if (trimmed === '/info') {
        handleInfo(chatJid).catch((err) =>
          logger.error({ err, chatJid }, 'Info command error'),
        );
        return;
      }

      // /usage — subscription limits of the org this chat runs as.
      if (trimmed === '/usage') {
        handleUsage(chatJid).catch((err) =>
          logger.error({ err, chatJid }, 'Usage command error'),
        );
        return;
      }

      // nosleep / yessleep — toggle this group's hard container runtime cap.
      // Intercepted before storage so it never reaches the agent.
      const sleepCmd = trimmed.toLowerCase();
      if (sleepCmd === 'nosleep' || sleepCmd === 'yessleep') {
        handleSleepConfig(chatJid, sleepCmd === 'nosleep').catch((err) =>
          logger.error({ err, chatJid }, 'Sleep config command error'),
        );
        return;
      }

      // /models — list selectable models. /model [number|name] — show current
      // or switch (switching is owner-only). Intercepted before storage.
      if (sleepCmd === '/models') {
        handleModelsList(chatJid).catch((err) =>
          logger.error({ err, chatJid }, 'Models list command error'),
        );
        return;
      }
      if (sleepCmd === '/model' || sleepCmd.startsWith('/model ')) {
        const arg = trimmed.slice('/model'.length).trim();
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleModelCommand(chatJid, arg, isOwner).catch((err) =>
          logger.error({ err, chatJid }, 'Model command error'),
        );
        return;
      }
      if (sleepCmd === '/org') {
        handleOrgCommand(chatJid).catch((err) =>
          logger.error({ err, chatJid }, 'Org command error'),
        );
        return;
      }
      if (sleepCmd === '/switch' || sleepCmd.startsWith('/switch ')) {
        const arg = trimmed.slice('/switch'.length).trim();
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleSwitchCommand(chatJid, arg, isOwner).catch((err) =>
          logger.error({ err, chatJid }, 'Switch command error'),
        );
        return;
      }

      // /godmode [on|off] — host terminal access for the main chat.
      // Intercepted before storage so it never reaches the agent: the switch
      // must not be something a conversation can talk its way into.
      const godMatch = /^\/godmode(?:@\S+)?\b(.*)$/i.exec(trimmed);
      if (godMatch) {
        const arg = godMatch[1].trim().toLowerCase();
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleGodModeCommand(chatJid, arg, isOwner, msg.sender).catch((err) =>
          logger.error({ err, chatJid }, 'Godmode command error'),
        );
        return;
      }

      // /docker-restart — force-restart the container runtime. Owner only.
      if (/^\/docker-restart(?:@\S+)?$/i.test(trimmed)) {
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleDockerRestartCommand(chatJid, isOwner).catch((err) =>
          logger.error({ err, chatJid }, 'Docker restart command error'),
        );
        return;
      }

      // /simulator [on|off] — iOS Simulator access for this chat.
      const simMatch = /^\/simulator(?:@\S+)?\b(.*)$/i.exec(trimmed);
      if (simMatch) {
        const arg = simMatch[1].trim().toLowerCase();
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleSimulatorCommand(chatJid, arg, isOwner, msg.sender).catch((err) =>
          logger.error({ err, chatJid }, 'Simulator command error'),
        );
        return;
      }

      // /agents — dev-team roles registered from groups/global/agents/.
      if (/^\/agents(?:@\S+)?$/i.test(trimmed)) {
        findChannel(channels, chatJid)
          ?.sendMessage(chatJid, formatAgents(listAgentRoles()))
          .catch((err) =>
            logger.error({ err, chatJid }, 'Agents command error'),
          );
        return;
      }

      // /tools [<name> on|off] — optional MCP servers for this chat.
      const toolsMatch = /^\/tools(?:@\S+)?(?:\s+(.*))?$/i.exec(trimmed);
      if (toolsMatch) {
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleToolsCommand(
          chatJid,
          (toolsMatch[1] ?? '').trim(),
          isOwner,
        ).catch((err) => logger.error({ err, chatJid }, 'Tools command error'));
        return;
      }

      // /docs [<name> on|off] — shared CLAUDE.md files above the mounts.
      const docsMatch = /^\/docs(?:@\S+)?(?:\s+(.*))?$/i.exec(trimmed);
      if (docsMatch) {
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleDocsCommand(chatJid, (docsMatch[1] ?? '').trim(), isOwner).catch(
          (err) => logger.error({ err, chatJid }, 'Docs command error'),
        );
        return;
      }

      // /ssh [on|off], /ssh-list, /ssh-add <key>, /ssh-remove <key>.
      const sshMatch =
        /^\/(ssh-list|ssh-add|ssh-remove|ssh)(?:@\S+)?(?:\s+(.*))?$/i.exec(
          trimmed,
        );
      if (sshMatch) {
        const command = sshMatch[1].toLowerCase() as
          | 'ssh'
          | 'ssh-list'
          | 'ssh-add'
          | 'ssh-remove';
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleSshCommand(
          chatJid,
          command,
          (sshMatch[2] ?? '').trim(),
          isOwner,
        ).catch((err) => logger.error({ err, chatJid }, 'SSH command error'));
        return;
      }

      // /mounts, /mount <path>, /unmount <path|name> — extra host folders.
      const mountMatch =
        /^\/(mounts|mount|unmount)(?:@\S+)?(?:\s+(.*))?$/i.exec(trimmed);
      if (mountMatch) {
        const command = mountMatch[1].toLowerCase() as
          | 'mounts'
          | 'mount'
          | 'unmount';
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleMountsCommand(
          chatJid,
          command,
          (mountMatch[2] ?? '').trim(),
          isOwner,
        ).catch((err) =>
          logger.error({ err, chatJid }, 'Mounts command error'),
        );
        return;
      }

      // /telegram [link <token>|unlink|allow|deny] — Telegram bot for this room.
      const telegramMatch = /^\/telegram(?:@\S+)?(?:\s+([\s\S]*))?$/i.exec(
        trimmed,
      );
      if (telegramMatch) {
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleTelegramCommand(
          chatJid,
          msg,
          (telegramMatch[1] ?? '').trim(),
          isOwner,
        ).catch((err) =>
          logger.error({ err, chatJid }, 'Telegram command error'),
        );
        return;
      }

      // /help — list every intercepted command. /cmds too: some Matrix
      // clients (Element Desktop) swallow /help as their own command.
      if (/^\/(?:help|cmds)(?:@\S+)?$/i.test(trimmed)) {
        const channel = findChannel(channels, chatJid);
        channel
          ?.sendMessage(chatJid, formatHelp())
          .catch((err) => logger.error({ err, chatJid }, 'Help command error'));
        return;
      }

      // /git-info — branches on the user's machine vs the agent. Also
      // /gitinfo and /git_info, since Telegram commands can't contain '-'.
      if (/^\/git[-_]?info(?:@\S+)?$/i.test(trimmed)) {
        handleGitInfoCommand(chatJid).catch((err) =>
          logger.error({ err, chatJid }, 'Git info command error'),
        );
        return;
      }

      // /prisma-db-generate — regenerate Prisma clients on the Mac now.
      // Telegram commands can't contain '-', so _ and no separator work too.
      if (/^\/prisma[-_]?db[-_]?generate(?:@\S+)?$/i.test(trimmed)) {
        handlePrismaGenerateCommand(chatJid).catch((err) =>
          logger.error({ err, chatJid }, 'Prisma generate command error'),
        );
        return;
      }

      // /git-safety [on|off] — keep the agent on the checked-out branch.
      // Telegram commands can't contain '-', so /gitsafety and /git_safety
      // work too.
      const gitSafetyMatch = /^\/git[-_]?safety(?:@\S+)?(?:\s+(.*))?$/i.exec(
        trimmed,
      );
      if (gitSafetyMatch) {
        const arg = (gitSafetyMatch[1] ?? '').trim().toLowerCase();
        const isOwner = isOwnerSender(msg.sender, msg.is_from_me === true);
        handleGitSafetyCommand(chatJid, arg, isOwner, msg.sender).catch((err) =>
          logger.error({ err, chatJid }, 'Git safety command error'),
        );
        return;
      }

      // /pin /unpin /pins / 📌 — pin management
      if (isPinCommand(trimmed)) {
        handlePinCommand(chatJid, trimmed).catch((err) =>
          logger.error({ err, chatJid }, 'Pin command error'),
        );
        return;
      }

      // /consume /consumables /consumed — reference docs for the main chat
      if (isConsumeCommand(trimmed)) {
        handleConsumeCommand(chatJid, trimmed).catch((err) =>
          logger.error({ err, chatJid }, 'Consume command error'),
        );
        return;
      }

      // Sender allowlist drop mode: discard messages from denied senders before storing
      if (!msg.is_from_me && !msg.is_bot_message && registeredGroups[chatJid]) {
        const cfg = loadSenderAllowlist();
        if (
          shouldDropMessage(chatJid, cfg) &&
          !isSenderAllowed(chatJid, msg.sender, cfg)
        ) {
          if (cfg.logDenied) {
            logger.debug(
              { chatJid, sender: msg.sender },
              'sender-allowlist: dropping message (drop mode)',
            );
          }
          return;
        }
      }
      // In a room with a linked Telegram bot, everything the owner writes also
      // goes to Telegram. Commands returned above, so they never get here.
      if (
        telegramRelay?.getLink(chatJid) &&
        isOwnerSender(msg.sender, msg.is_from_me === true)
      ) {
        telegramRelay
          .forwardOwnerMessage(chatJid, msg)
          .catch((err) =>
            logger.error({ err, chatJid }, 'Telegram forward error'),
          );
      }
      storeMessage(msg);
    },
    onChatMetadata: (
      chatJid: string,
      timestamp: string,
      name?: string,
      channel?: string,
      isGroup?: boolean,
    ) => storeChatMetadata(chatJid, timestamp, name, channel, isGroup),
    onResetSession: (
      groupFolder: string,
      scope: ResetScope = 'all',
    ): string | undefined => {
      // Stamp before anything else: a container still running right now will
      // report its (about to be deleted) session id when it finally exits, and
      // this is what tells runAgent to throw that id away instead of saving it.
      sessionResetAt[groupFolder] = Date.now();
      deleteSession(groupFolder);
      delete sessions[groupFolder];
      // Injected /docs messages died with the session; the next one gets
      // every enabled doc in its system prompt again.
      clearInjectedDocs(groupFolder);

      // Kill the running container so it doesn't resume the dead session.
      // Find the JID for this group folder and signal the container to stop.
      // A fresh session also starts lean: every default-off tool goes off
      // until /tools turns it back on, and the confirmation always says so.
      let toolsNote: string | undefined;
      for (const [jid, group] of Object.entries(registeredGroups)) {
        if (group.folder === groupFolder) {
          queue.closeStdin(jid);
          const reset = withResetToolDefaults(group);
          let current = group;
          if (reset.switchedOff.length > 0) {
            try {
              setRegisteredGroup(jid, reset.group);
              registeredGroups[jid] = reset.group;
              current = reset.group;
            } catch (err) {
              logger.error({ err, jid }, 'Failed to reset tools on /new');
            }
          }
          toolsNote = formatResetToolsNote(
            current,
            current === group ? [] : reset.switchedOff,
          );
          break;
        }
      }

      // Delete exactly what `/new`'s confirmation prompt described — the target
      // list comes from the same collector the preview used, so the two can't
      // drift. Claude session files (UUID dirs/files, never memory/) plus any
      // derived group caches; container-runner.ts recreates .claude/ next run.
      for (const target of collectResetTargets(groupFolder, scope)) {
        for (const p of target.paths) {
          try {
            fs.rmSync(p, { recursive: true, force: true });
          } catch (err) {
            logger.warn(
              { groupFolder, target: target.label, path: p, err },
              'Failed to clear reset target',
            );
          }
        }
        logger.info(
          { groupFolder, target: target.label, files: target.files },
          'Cleared reset target via /new',
        );
      }
      return toolsNote;
    },
    onPreviewReset: (groupFolder: string, scope: ResetScope = 'all') =>
      previewReset(groupFolder, scope),
    registeredGroups: () => registeredGroups,
    registerGroup,
    listRunningAgents: () =>
      queue.listActive().map((a) => {
        const startedAt = parseContainerStartedAt(a.containerName);
        return {
          name: registeredGroups[a.groupJid]?.name ?? a.groupFolder,
          folder: a.groupFolder,
          idle: a.idle,
          isTask: a.isTask,
          uptime: startedAt ? formatUptime(startedAt) : undefined,
        };
      }),
    restartService: (jid: string) => {
      writeRestartNotice(jid);
      void shutdown('restart-nanoclaw');
    },
  };

  // Create and connect all registered channels.
  // Each channel self-registers via the barrel import above.
  // Factories return null when credentials are missing, so unconfigured channels are skipped.
  for (const channelName of getRegisteredChannelNames()) {
    const factory = getChannelFactory(channelName)!;
    const channel = factory(channelOpts);
    if (!channel) {
      logger.warn(
        { channel: channelName },
        'Channel installed but credentials missing — skipping. Check .env or re-run the channel skill.',
      );
      continue;
    }
    channels.push(channel);
    await channel.connect();
  }
  if (channels.length === 0) {
    logger.fatal('No channels connected');
    process.exit(1);
  }

  // Tell whoever ran /restart-nanoclaw that we're back.
  const restartedFrom = takeRestartNotice();
  if (restartedFrom) {
    findChannel(channels, restartedFrom)
      ?.sendMessage(restartedFrom, '✅ NanoClaw is back online.')
      .catch((err) => logger.warn({ err }, 'Failed to send restart notice'));
  }

  telegramRelay = new TelegramRelay({
    registeredGroups: () => registeredGroups,
    deliver: (msg) => storeMessage(msg),
    post: async (jid, text) =>
      findChannel(channels, jid)?.sendMessage(jid, text),
    postMedia: async (jid, filePath, caption) => {
      await findChannel(channels, jid)?.sendMedia?.(jid, filePath, { caption });
    },
    // /new and /stop sent to the bot act on the room, exactly as in Element.
    previewReset: channelOpts.onPreviewReset,
    resetSession: channelOpts.onResetSession,
    stopAgent: handleStop,
  });
  telegramRelay.start();

  // Host-side Prisma regeneration reports back to the chat it ran for.
  setHostPrismaNotifier((jid, text) => {
    findChannel(channels, jid)
      ?.sendMessage(jid, text)
      .catch((err) =>
        logger.warn({ err, jid }, 'Failed to send host Prisma notice'),
      );
  });

  // Start subsystems (independently of connection handler)
  startSchedulerLoop({
    registeredGroups: () => registeredGroups,
    getSessions: () => sessions,
    queue,
    onProcess: (groupJid, proc, containerName, groupFolder) =>
      queue.registerProcess(groupJid, proc, containerName, groupFolder),
    sendMessage: async (jid, rawText) => {
      const channel = findChannel(channels, jid);
      if (!channel) {
        logger.warn({ jid }, 'No channel owns JID, cannot send message');
        return;
      }
      const text = formatOutbound(rawText);
      if (text) await channel.sendMessage(jid, text);
    },
  });
  startIpcWatcher({
    sendMessage: async (jid, text) => {
      const channel = findChannel(channels, jid);
      if (!channel) throw new Error(`No channel for JID: ${jid}`);
      await channel.sendMessage(jid, text);
      await telegramRelay?.mirrorText(jid, text);
    },
    sendMedia: async (jid, filePath, options) => {
      const channel = findChannel(channels, jid);
      if (!channel) throw new Error(`No channel for JID: ${jid}`);
      await telegramRelay?.mirrorMedia(jid, filePath, options?.caption);
      if (channel.sendMedia) return channel.sendMedia(jid, filePath, options);
      // Legacy channels only do images — better a flattened send than none.
      if (channel.sendPhoto)
        return channel.sendPhoto(jid, filePath, options?.caption);
      logger.warn({ jid }, 'Channel does not support sending media');
    },
    registeredGroups: () => registeredGroups,
    registerGroup,
    syncGroups: async (force: boolean) => {
      await Promise.all(
        channels
          .filter((ch) => ch.syncGroups)
          .map((ch) => ch.syncGroups!(force)),
      );
    },
    getAvailableGroups,
    writeGroupsSnapshot: (gf, im, ag, rj) =>
      writeGroupsSnapshot(gf, im, ag, rj),
  });
  queue.setProcessMessagesFn(processGroupMessages);
  recoverPendingMessages();
  startMessageLoop().catch((err) => {
    logger.fatal({ err }, 'Message loop crashed unexpectedly');
    process.exit(1);
  });
}

// Guard: only run when executed directly, not when imported by tests
const isDirectRun =
  process.argv[1] &&
  new URL(import.meta.url).pathname ===
    new URL(`file://${process.argv[1]}`).pathname;

if (isDirectRun) {
  main().catch((err) => {
    logger.error({ err }, 'Failed to start NanoClaw');
    process.exit(1);
  });
}
