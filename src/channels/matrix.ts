import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { Marked } from 'marked';

import {
  ASSISTANT_NAME,
  DATA_DIR,
  GROUPS_DIR,
  isOwnerSender,
  TRIGGER_PATTERN,
} from '../config.js';
import { readEnvFile } from '../env.js';
import { isValidGroupFolder } from '../group-folder.js';
import { prepareForVision } from '../image-prep.js';
import { logger } from '../logger.js';
import {
  ensureProjectDir,
  gitRemote,
  projectMount,
  projectSlug,
  setUpGitHubRepo,
} from '../project-setup.js';
import { formatRunningAgents, RunningAgent } from '../restart.js';
import {
  activeRuns,
  displayCommand,
  findScript,
  formatDuration,
  HostRun,
  isValidScriptName,
  listScripts,
  packageManagerFor,
  parseRunInput,
  projectRoots,
  runArgv,
  ScriptLocation,
  startRun,
  stopRun,
  urlsIn,
} from '../host-run.js';
import {
  formatBytes,
  formatResetFileList,
  formatResetPreview,
  ResetPreview,
  ResetScope,
} from '../session-reset.js';
import { transcribeVoice } from '../transcribe.js';
import {
  Channel,
  OnChatMetadata,
  OnInboundMessage,
  RegisteredGroup,
  SendMediaOptions,
} from '../types.js';
import { MatrixClient, MatrixEvent, SyncResponse } from './matrix-client.js';
import { registerChannel, ChannelOpts } from './registry.js';

export const MATRIX_JID_PREFIX = 'mx:';

/** Matches Synapse's max_upload_size for this install. */
export const MAX_MEDIA_BYTES = 100 * 1024 * 1024;

/**
 * Matrix events top out at 64KiB of JSON. The HTML copy roughly doubles the
 * text, so split well below that.
 */
const MAX_MESSAGE_CHARS = 16000;

/** How long a pending `/new` confirmation stays answerable. */
const RESET_CONFIRM_TTL_MS = 2 * 60 * 1000;

const SYNC_TIMEOUT_MS = 30000;
const SYNC_BACKOFF_MAX_MS = 60000;

/** Commands the channel answers itself — never forwarded to the agent. */
const CHANNEL_COMMANDS = new Set([
  'chatid',
  'ping',
  'new',
  'setup-project',
  'restart-nanoclaw',
  'run',
  'running',
  'run-stop',
  'inspect',
  'scripts',
]);

/**
 * Lazy-load members so a sync only carries the profiles of people who spoke,
 * and keep the timeline short — a long gap is summarised by `limited`, not
 * replayed in full.
 */
const SYNC_FILTER = JSON.stringify({
  room: {
    state: { lazy_load_members: true },
    timeline: { limit: 50, lazy_load_members: true },
    ephemeral: { not_types: ['*'] },
    account_data: { not_types: ['*'] },
  },
  presence: { not_types: ['*'] },
  account_data: { not_types: ['*'] },
});

/** First run: learn rooms and a sync position, but replay no history. */
const INITIAL_SYNC_FILTER = JSON.stringify({
  room: {
    timeline: { limit: 0 },
    ephemeral: { not_types: ['*'] },
    account_data: { not_types: ['*'] },
  },
  presence: { not_types: ['*'] },
  account_data: { not_types: ['*'] },
});

const markdown = new Marked({ gfm: true, breaks: true });
// Agent output is text, not markup: a literal "<div>" in a reply should show
// up as typed, not vanish into Element's HTML sanitiser.
markdown.use({
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
  },
});

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Agent Markdown → the HTML Element renders as formatted_body. */
export function renderMarkdown(text: string): string {
  return (markdown.parse(text, { async: false }) as string).trim();
}

/**
 * Drop the quoted "> <@user> …" block clients prepend to a reply's body. Newer
 * clients send no fallback at all; older ones do, and it would otherwise reach
 * the agent as part of what the user said.
 */
export function stripReplyFallback(body: string): string {
  const lines = body.split('\n');
  let i = 0;
  while (i < lines.length && lines[i].startsWith('>')) i++;
  if (i === 0) return body;
  while (i < lines.length && lines[i].trim() === '') i++;
  return lines.slice(i).join('\n');
}

type OutboundKind = 'm.image' | 'm.video' | 'm.audio' | 'voice' | 'm.file';

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.svg': 'image/svg+xml',
};

export function mimeTypeFor(filePath: string): string {
  return (
    MIME_BY_EXT[path.extname(filePath).toLowerCase()] ||
    'application/octet-stream'
  );
}

const EXT_BY_MIME: Record<string, string> = Object.fromEntries(
  Object.entries(MIME_BY_EXT)
    .reverse()
    .map(([ext, mime]) => [mime, ext]),
);

/**
 * Pick the Matrix msgtype for an outbound file. Unlike Telegram nothing is
 * re-encoded — every msgtype carries the original bytes — so this only decides
 * how Element presents the file. SVG goes as a file: clients won't inline it.
 */
export function outboundKindFor(filePath: string): OutboundKind {
  switch (path.extname(filePath).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
    case '.png':
    case '.gif':
    case '.webp':
      return 'm.image';
    case '.mp4':
    case '.mov':
    case '.webm':
      return 'm.video';
    case '.mp3':
    case '.m4a':
    case '.wav':
      return 'm.audio';
    case '.ogg':
    case '.oga':
    case '.opus':
      return 'voice';
    default:
      return 'm.file';
  }
}

/** Image dimensions via macOS `sips`; Element sizes the bubble before loading. */
function imageSize(filePath: string): { w: number; h: number } | undefined {
  try {
    const out = execFileSync(
      '/usr/bin/sips',
      ['-g', 'pixelWidth', '-g', 'pixelHeight', filePath],
      { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const w = Number(/pixelWidth: (\d+)/.exec(out)?.[1]);
    const h = Number(/pixelHeight: (\d+)/.exec(out)?.[1]);
    return w && h ? { w, h } : undefined;
  } catch {
    return undefined;
  }
}

/** Keep a sender-chosen filename from escaping the target directory. */
export function safeFilename(name: string): string {
  const base = path
    .basename(name)
    .replace(/[^\w.\- ]+/g, '_')
    .trim();
  return base.slice(-120) || 'file';
}

export interface MatrixChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  /** Returns an extra note for the confirmation (e.g. tools switched off). */
  onResetSession: (
    groupFolder: string,
    scope?: ResetScope,
  ) => string | undefined | void;
  onPreviewReset: (groupFolder: string, scope?: ResetScope) => ResetPreview;
  registeredGroups: () => Record<string, RegisteredGroup>;
  /** Register a new chat as a NanoClaw group (used by `/setup-project`). */
  registerGroup?: (jid: string, group: RegisteredGroup) => void;
  /** Agent containers a restart would interrupt. */
  listRunningAgents?: () => RunningAgent[];
  /** Exit cleanly so the service manager restarts NanoClaw. */
  restartService?: (jid: string) => void;
}

/** A `/run` whose script exists in several packages, waiting for a pick. */
interface PendingRunChoice {
  senderId: string;
  script: string;
  args: string[];
  choices: ScriptLocation[];
  expiresAt: number;
  promptEventId?: string;
}

const NUMBER_REACTIONS = [
  '1️⃣',
  '2️⃣',
  '3️⃣',
  '4️⃣',
  '5️⃣',
  '6️⃣',
  '7️⃣',
  '8️⃣',
  '9️⃣',
  '🔟',
];
/** After this long a run is reported as still going (dev servers never end). */
const RUN_STILL_GOING_MS = 2 * 60 * 1000;
const RUN_REPORT_LINES = 15;
const MAX_URLS_PER_RUN = 5;
const RECENT_RUNS_KEPT = 5;
/** Run messages whose ❌/📄 reactions are remembered (oldest dropped). */
const RUN_MESSAGES_KEPT = 300;

/** Untapped sendTapAction messages remembered (oldest dropped). */
const TAP_ACTIONS_KEPT = 100;

/** A `/restart-nanoclaw` waiting on confirmation because agents are running. */
interface PendingRestart {
  senderId: string;
  expiresAt: number;
  promptEventId?: string;
}

/** A `/setup-project` project waiting for a yes/no on git + GitHub setup. */
interface PendingGitSetup {
  dir: string;
  slug: string;
  title: string;
  senderId: string;
  /** The question's event — reactions on it answer it. */
  promptEventId?: string;
}

const YES_NO: Record<string, boolean> = {
  yes: true,
  y: true,
  no: false,
  n: false,
};

interface PendingReset {
  groupFolder: string;
  /** Only the user who ran `/new` may answer it. */
  senderId: string;
  expiresAt: number;
  hasCache: boolean;
  /** The prompt's event — reactions on it answer it. */
  promptEventId?: string;
}

/*
 * Matrix has no inline buttons, so prompts double as reaction pickers: the bot
 * seeds one reaction per choice and a tap on it answers, same as typing.
 */
const YES_REACTION = '✅';
const KEEP_REACTION = '♻️';
const NO_REACTION = '❌';
const LIST_REACTION = '📄';

const RESET_REACTIONS: Record<string, 'all' | 'session' | 'no' | 'list'> = {
  [YES_REACTION]: 'all',
  [KEEP_REACTION]: 'session',
  [NO_REACTION]: 'no',
  [LIST_REACTION]: 'list',
};

const YES_NO_REACTIONS: Record<string, boolean> = {
  [YES_REACTION]: true,
  [NO_REACTION]: false,
};

/** Clients differ on the emoji variation selector; compare without it. */
function reactionKey(key: string): string {
  return key.replace(/\uFE0F/g, '');
}

function lookupReaction<T>(
  table: Record<string, T>,
  key: string,
): T | undefined {
  const k = reactionKey(key);
  for (const [emoji, value] of Object.entries(table)) {
    if (reactionKey(emoji) === k) return value;
  }
  return undefined;
}

function resetReactionKeys(hasCache: boolean, withList: boolean): string[] {
  const keys = hasCache
    ? [YES_REACTION, KEEP_REACTION, NO_REACTION]
    : [YES_REACTION, NO_REACTION];
  if (withList) keys.push(LIST_REACTION);
  return keys;
}

/** A lone sunrise emoji is a shortcut for `/new`. */
const NEW_SHORTCUTS = new Set(['\u2600', '\u{1F31E}', '\u{1F305}']);

/** The typed answers to a `/new` prompt, standing in for Telegram's buttons. */
const RESET_ANSWERS: Record<string, 'all' | 'session' | 'no' | 'list'> = {
  yes: 'all',
  y: 'all',
  all: 'all',
  keep: 'session',
  cancel: 'no',
  no: 'no',
  n: 'no',
  list: 'list',
};

function resetChoices(hasCache: boolean, withList: boolean): string {
  const opts = hasCache
    ? [
        `${YES_REACTION} *yes* — clear everything`,
        `${KEEP_REACTION} *keep* — clear but keep caches`,
      ]
    : [`${YES_REACTION} *yes* — clear it`];
  opts.push(`${NO_REACTION} *cancel*`);
  if (withList) opts.push(`${LIST_REACTION} *list* — show the files`);
  return `Tap a reaction or reply:\n${opts.join('\n')}`;
}

export class MatrixChannel implements Channel {
  name = 'matrix';

  private userId: string | null = null;
  private since: string | null = null;
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private roomNames = new Map<string, string>();
  private memberNames = new Map<string, Map<string, string>>();
  /** Unanswered `/new` confirmations, keyed by chat JID. */
  private pendingResets = new Map<string, PendingReset>();
  private pendingGitSetups = new Map<string, PendingGitSetup>();
  private pendingRestarts = new Map<string, PendingRestart>();
  private pendingRunChoices = new Map<string, PendingRunChoice>();
  /**
   * Run messages → their run, so ❌ (stop) and 📄 (logs) taps act on that
   * exact run even after numbering restarts. Insertion-ordered, oldest dropped.
   */
  private runMessages = new Map<string, HostRun>();
  /** sendTapAction messages still waiting for a tap, keyed by event ID. */
  private tapActions = new Map<
    string,
    { emoji: string; onTap: () => Promise<void> }
  >();
  /** Finished runs per chat, newest last, for /run-logs after the fact. */
  private recentRuns = new Map<string, HostRun[]>();

  constructor(
    private client: MatrixClient,
    private opts: MatrixChannelOpts,
    private statePath: string = path.join(DATA_DIR, 'matrix-sync.json'),
    private displayName: string = ASSISTANT_NAME,
  ) {}

  async connect(): Promise<void> {
    const me = await this.client.whoami();
    this.userId = me.user_id;

    try {
      await this.client.setDisplayName(this.userId, this.displayName);
    } catch (err) {
      logger.debug({ err }, 'Matrix: could not set display name');
    }

    this.since = this.loadSince();
    if (!this.since) {
      // Fresh install: take a sync position without replaying old rooms, so
      // the bot doesn't answer every message it was ever sent.
      const initial = await this.client.sync({
        timeout: 0,
        filter: INITIAL_SYNC_FILTER,
      });
      await this.processSync(initial, { deliver: false });
      this.saveSince(initial.next_batch);
    }

    this.abort = new AbortController();
    this.loop = this.runSyncLoop(this.abort.signal);

    logger.info({ userId: this.userId }, 'Matrix bot connected');
    console.log(`\n  Matrix bot: ${this.userId}`);
    console.log(`  Send /chatid in a room to get its registration ID\n`);
  }

  private loadSince(): string | null {
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, 'utf-8'));
      return typeof raw.since === 'string' ? raw.since : null;
    } catch {
      return null;
    }
  }

  private saveSince(since: string): void {
    this.since = since;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ since }));
      fs.renameSync(tmp, this.statePath);
    } catch (err) {
      logger.error({ err }, 'Matrix: failed to save sync position');
    }
  }

  private async runSyncLoop(signal: AbortSignal): Promise<void> {
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const res = await this.client.sync(
          {
            since: this.since ?? undefined,
            timeout: SYNC_TIMEOUT_MS,
            filter: SYNC_FILTER,
          },
          signal,
        );
        await this.processSync(res, { deliver: true });
        // Saved only after processing: a crash mid-batch replays it rather
        // than silently dropping messages.
        this.saveSince(res.next_batch);
        backoff = 1000;
      } catch (err) {
        if (signal.aborted) return;
        logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Matrix sync failed — retrying',
        );
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, SYNC_BACKOFF_MAX_MS);
      }
    }
  }

  /** Visible for tests. */
  async processSync(
    res: SyncResponse,
    { deliver }: { deliver: boolean },
  ): Promise<void> {
    for (const [roomId, invited] of Object.entries(res.rooms?.invite ?? {})) {
      await this.handleInvite(roomId, invited.invite_state?.events ?? []);
    }

    for (const [roomId, room] of Object.entries(res.rooms?.join ?? {})) {
      for (const ev of room.state?.events ?? []) this.applyState(roomId, ev);
      for (const ev of room.timeline?.events ?? []) {
        if (ev.state_key !== undefined) {
          this.applyState(roomId, ev);
          continue;
        }
        if (!deliver) continue;
        if (ev.sender === this.userId) continue;
        if (ev.type === 'm.reaction') {
          try {
            await this.handleReaction(roomId, ev);
          } catch (err) {
            logger.error(
              { err, roomId, eventId: ev.event_id },
              'Matrix: failed to handle reaction',
            );
          }
          continue;
        }
        if (ev.type !== 'm.room.message') continue;
        try {
          await this.handleMessage(roomId, ev);
        } catch (err) {
          logger.error(
            { err, roomId, eventId: ev.event_id },
            'Matrix: failed to handle message',
          );
        }
      }
    }
  }

  private applyState(roomId: string, ev: MatrixEvent): void {
    if (ev.type === 'm.room.name' && typeof ev.content.name === 'string') {
      this.roomNames.set(roomId, ev.content.name);
    } else if (ev.type === 'm.room.member' && ev.state_key) {
      let members = this.memberNames.get(roomId);
      if (!members) {
        members = new Map();
        this.memberNames.set(roomId, members);
      }
      if (typeof ev.content.displayname === 'string') {
        members.set(ev.state_key, ev.content.displayname);
      }
    }
  }

  /** Join only when an owner invites — anyone else gets declined. */
  private async handleInvite(
    roomId: string,
    events: MatrixEvent[],
  ): Promise<void> {
    const invite = events.find(
      (e) =>
        e.type === 'm.room.member' &&
        e.state_key === this.userId &&
        e.content.membership === 'invite',
    );
    const inviter = invite?.sender ?? '';
    try {
      if (isOwnerSender(inviter, false)) {
        await this.client.joinRoom(roomId);
        logger.info({ roomId, inviter }, 'Matrix: joined room on invite');
      } else {
        await this.client.leaveRoom(roomId);
        logger.warn(
          { roomId, inviter },
          'Matrix: declined invite from non-owner',
        );
      }
    } catch (err) {
      logger.error({ err, roomId }, 'Matrix: failed to answer invite');
    }
  }

  private senderName(roomId: string, userId: string): string {
    return (
      this.memberNames.get(roomId)?.get(userId) ||
      userId.replace(/^@/, '').split(':')[0]
    );
  }

  private async roomName(roomId: string): Promise<string | undefined> {
    const cached = this.roomNames.get(roomId);
    if (cached) return cached;
    try {
      const { name } = await this.client.getStateEvent<{ name?: string }>(
        roomId,
        'm.room.name',
      );
      if (name) this.roomNames.set(roomId, name);
      return name;
    } catch {
      return undefined;
    }
  }

  private async handleMessage(roomId: string, ev: MatrixEvent): Promise<void> {
    const content = ev.content;
    // Edits re-send the whole message; the original already reached the agent.
    if (content['m.relates_to']?.rel_type === 'm.replace') return;
    if (typeof content.msgtype !== 'string') return; // redacted

    const chatJid = `${MATRIX_JID_PREFIX}${roomId}`;
    const timestamp = new Date(ev.origin_server_ts).toISOString();
    const senderName = this.senderName(roomId, ev.sender);
    const chatName = (await this.roomName(roomId)) || chatJid;

    this.opts.onChatMetadata(chatJid, timestamp, chatName, 'matrix', true);

    const msgtype: string = content.msgtype;
    if (
      msgtype === 'm.text' ||
      msgtype === 'm.notice' ||
      msgtype === 'm.emote'
    ) {
      const body = stripReplyFallback(String(content.body ?? '')).trim();
      if (await this.handleChannelText(chatJid, roomId, ev.sender, body)) {
        return;
      }
    }

    const group = this.opts.registeredGroups()[chatJid];
    if (!group) {
      logger.debug(
        { chatJid, chatName },
        'Message from unregistered Matrix room',
      );
      return;
    }

    let text: string;
    let images: string[] | undefined;

    switch (msgtype) {
      case 'm.text':
      case 'm.notice':
      case 'm.emote':
        text = this.withTrigger(
          stripReplyFallback(String(content.body ?? '')),
          content,
        );
        if (msgtype === 'm.emote') text = `* ${senderName} ${text}`;
        break;
      case 'm.image': {
        const caption = captionOf(content);
        let note = '';
        try {
          const dest = await this.saveAttachment(group, 'images', content);
          const original = `/workspace/group/images/${path.basename(dest)}`;
          const vision = prepareForVision(dest);
          if (vision) {
            images = [vision];
            if (vision !== dest) note = ` (full resolution: ${original})`;
          } else {
            note = ` (couldn't be shown — saved to ${original})`;
          }
          logger.info({ chatJid, dest, vision }, 'Photo downloaded');
        } catch (err) {
          logger.error({ chatJid, err }, 'Failed to download photo');
        }
        text = `[Photo${note}]${caption ? ` ${caption}` : ''}`;
        break;
      }
      case 'm.audio':
        text = isVoice(content)
          ? await this.transcribe(chatJid, content)
          : await this.attachmentText(group, 'Audio', content);
        break;
      case 'm.video':
        text = await this.attachmentText(group, 'Video', content);
        break;
      case 'm.file':
        text = await this.attachmentText(group, 'Document', content);
        break;
      case 'm.location':
        text = `[Location: ${content.geo_uri ?? content.body ?? ''}]`;
        break;
      default:
        text = `[${msgtype.replace(/^m\./, '')}]`;
    }

    this.opts.onMessage(chatJid, {
      id: ev.event_id,
      chat_jid: chatJid,
      sender: ev.sender,
      sender_name: senderName,
      content: text,
      timestamp,
      is_from_me: false,
      images,
      reply_to: content['m.relates_to']?.['m.in_reply_to']?.event_id,
    });

    logger.info(
      { chatJid, chatName, sender: senderName },
      'Matrix message stored',
    );
  }

  /**
   * Translate a mention of the bot into TRIGGER_PATTERN form. Element X sends
   * mentions as `m.mentions.user_ids` with the display name in the body, which
   * the trigger regex (e.g. ^@Andy\b) won't otherwise match.
   */
  private withTrigger(body: string, content: Record<string, any>): string {
    const mentioned =
      (Array.isArray(content['m.mentions']?.user_ids) &&
        content['m.mentions'].user_ids.includes(this.userId)) ||
      (this.userId !== null && body.includes(this.userId));
    if (mentioned && !TRIGGER_PATTERN.test(body)) {
      return `@${ASSISTANT_NAME} ${body}`;
    }
    return body;
  }

  private async transcribe(
    chatJid: string,
    content: Record<string, any>,
  ): Promise<string> {
    const caption = captionOf(content);
    const suffix = caption ? ` ${caption}` : '';
    try {
      const data = await this.client.download(content.url);
      const tmp = path.join(os.tmpdir(), `mx-voice-${Date.now()}.ogg`);
      fs.writeFileSync(tmp, data);
      const transcript = transcribeVoice(tmp);
      logger.info(
        { chatJid, transcriptLength: transcript.length },
        'Voice message transcribed',
      );
      return `[Voice: ${transcript}]${suffix}`;
    } catch (err) {
      logger.error({ chatJid, err }, 'Voice transcription failed');
      return `[Voice message - transcription failed]${suffix}`;
    }
  }

  /**
   * Save an incoming file into the group folder and tell the agent where it
   * landed — the container mounts the folder at /workspace/group.
   */
  private async attachmentText(
    group: RegisteredGroup,
    label: string,
    content: Record<string, any>,
  ): Promise<string> {
    const name = filenameOf(content);
    const caption = captionOf(content);
    const suffix = caption ? ` ${caption}` : '';
    const size = Number(content.info?.size ?? 0);
    if (size > MAX_MEDIA_BYTES) {
      return `[${label}: ${name} — ${formatBytes(size)}, too large to download]${suffix}`;
    }
    try {
      const dest = await this.saveAttachment(group, 'files', content);
      const inContainer = `/workspace/group/files/${path.basename(dest)}`;
      return `[${label}: ${name} — saved to ${inContainer}]${suffix}`;
    } catch (err) {
      logger.error({ err, name }, 'Failed to download Matrix attachment');
      return `[${label}: ${name} — download failed]${suffix}`;
    }
  }

  private async saveAttachment(
    group: RegisteredGroup,
    subdir: string,
    content: Record<string, any>,
  ): Promise<string> {
    if (typeof content.url !== 'string') {
      throw new Error(
        'Attachment has no url (encrypted rooms are unsupported)',
      );
    }
    const dir = path.join(GROUPS_DIR, group.folder, subdir);
    fs.mkdirSync(dir, { recursive: true });
    let name = safeFilename(filenameOf(content));
    if (!path.extname(name)) {
      name += EXT_BY_MIME[content.info?.mimetype] ?? '';
    }
    const dest = path.join(dir, `${Date.now()}-${name}`);
    fs.writeFileSync(dest, await this.client.download(content.url));
    return dest;
  }

  /** A tap on one of a pending prompt's seeded reactions answers it. */
  private async handleReaction(roomId: string, ev: MatrixEvent): Promise<void> {
    const rel = ev.content['m.relates_to'];
    if (rel?.rel_type !== 'm.annotation' || typeof rel.key !== 'string') return;
    const chatJid = `${MATRIX_JID_PREFIX}${roomId}`;

    const tapped = this.runMessages.get(rel.event_id);
    if (tapped && isOwnerSender(ev.sender, false)) {
      if (lookupReaction({ [NO_REACTION]: true }, rel.key)) {
        await this.stopRunFor(chatJid, tapped);
        return;
      }
      if (lookupReaction({ [LIST_REACTION]: true }, rel.key)) {
        await this.postRunLogs(chatJid, tapped);
        return;
      }
    }

    const action = this.tapActions.get(rel.event_id);
    if (action) {
      if (
        isOwnerSender(ev.sender, false) &&
        lookupReaction({ [action.emoji]: true }, rel.key)
      ) {
        // Dropped first, so a second tap can't run it again.
        this.tapActions.delete(rel.event_id);
        await action.onTap();
      }
      return;
    }

    const runChoice = this.pendingRunChoices.get(chatJid);
    if (
      runChoice &&
      runChoice.senderId === ev.sender &&
      runChoice.promptEventId === rel.event_id
    ) {
      const idx = NUMBER_REACTIONS.findIndex(
        (n) => reactionKey(n) === reactionKey(rel.key),
      );
      if (idx >= 0 && idx < runChoice.choices.length) {
        await this.answerRunChoice(chatJid, runChoice, idx);
      }
      return;
    }

    const restart = this.pendingRestarts.get(chatJid);
    if (
      restart &&
      restart.senderId === ev.sender &&
      restart.promptEventId === rel.event_id
    ) {
      const yes = lookupReaction(YES_NO_REACTIONS, rel.key);
      if (yes !== undefined) await this.answerRestart(chatJid, restart, yes);
      return;
    }

    const gitSetup = this.pendingGitSetups.get(chatJid);
    if (
      gitSetup &&
      gitSetup.senderId === ev.sender &&
      gitSetup.promptEventId === rel.event_id
    ) {
      const yes = lookupReaction(YES_NO_REACTIONS, rel.key);
      if (yes !== undefined) {
        this.pendingGitSetups.delete(chatJid);
        await this.answerGitSetup(chatJid, gitSetup, yes);
      }
      return;
    }

    const pending = this.pendingResets.get(chatJid);
    if (
      pending &&
      pending.senderId === ev.sender &&
      pending.promptEventId === rel.event_id
    ) {
      const answer = lookupReaction(RESET_REACTIONS, rel.key);
      if (answer) await this.answerReset(chatJid, pending, answer);
    }
  }

  /**
   * Channel-level commands and `/new` answers. Returns true when the text was
   * consumed here and must not reach the agent.
   */
  private async handleChannelText(
    chatJid: string,
    roomId: string,
    sender: string,
    body: string,
  ): Promise<boolean> {
    const runChoice = this.pendingRunChoices.get(chatJid);
    if (runChoice && runChoice.senderId === sender) {
      const trimmed = body.trim().toLowerCase();
      if (/^\d+$/.test(trimmed)) {
        const idx = Number(trimmed) - 1;
        if (idx >= 0 && idx < runChoice.choices.length) {
          await this.answerRunChoice(chatJid, runChoice, idx);
          return true;
        }
      } else if (trimmed === 'cancel' || trimmed === 'no') {
        this.pendingRunChoices.delete(chatJid);
        await this.sendMessage(chatJid, 'Cancelled — nothing was run.');
        return true;
      }
    }

    const restart = this.pendingRestarts.get(chatJid);
    if (restart && restart.senderId === sender) {
      const yes = YES_NO[body.toLowerCase().replace(/[.!]+$/, '')];
      if (yes !== undefined) {
        await this.answerRestart(chatJid, restart, yes);
        return true;
      }
    }

    const gitSetup = this.pendingGitSetups.get(chatJid);
    if (gitSetup && gitSetup.senderId === sender) {
      const yes = YES_NO[body.toLowerCase().replace(/[.!]+$/, '')];
      if (yes !== undefined) {
        this.pendingGitSetups.delete(chatJid);
        await this.answerGitSetup(chatJid, gitSetup, yes);
        return true;
      }
    }

    const pending = this.pendingResets.get(chatJid);
    if (pending && pending.senderId === sender) {
      const answer = RESET_ANSWERS[body.toLowerCase().replace(/[.!]+$/, '')];
      if (answer) {
        await this.answerReset(chatJid, pending, answer);
        return true;
      }
    }

    // Matched without U+FE0F so ☀️ and a bare ☀ both count.
    if (NEW_SHORTCUTS.has(body.replace(/\uFE0F/g, ''))) {
      await this.startReset(chatJid, sender);
      return true;
    }

    if (!body.startsWith('/')) return false;
    const [rawCmd, ...rest] = body.slice(1).split(/\s+/);
    const cmd = rawCmd.toLowerCase();
    if (!CHANNEL_COMMANDS.has(cmd)) return false;

    switch (cmd) {
      case 'chatid': {
        const name = (await this.roomName(roomId)) || 'Unnamed room';
        await this.sendMessage(
          chatJid,
          `Chat ID: \`${chatJid}\`\nName: ${name}`,
        );
        break;
      }
      case 'ping':
        await this.sendMessage(chatJid, `${ASSISTANT_NAME} is online.`);
        break;
      case 'new':
        await this.startReset(chatJid, sender);
        break;
      case 'setup-project':
        await this.createRoomFor(chatJid, sender, rest.join(' ').trim());
        break;
      case 'restart-nanoclaw':
        await this.startRestart(chatJid, sender);
        break;
      case 'scripts':
        await this.listProjectScripts(chatJid);
        break;
      case 'run':
        // Raw remainder, not `rest`: quoted arguments keep their spacing.
        await this.startScript(
          chatJid,
          sender,
          body.slice(1 + rawCmd.length).trim(),
        );
        break;
      case 'running':
        await this.listRuns(chatJid);
        break;
      case 'inspect':
        await this.showRunLogs(chatJid, rest.join(' ').trim() || undefined);
        break;
      case 'run-stop':
        await this.stopScript(chatJid, sender, rest[0]);
        break;
    }
    return true;
  }

  private async startReset(chatJid: string, sender: string): Promise<void> {
    const group = this.opts.registeredGroups()[chatJid];
    if (!group) {
      await this.sendMessage(chatJid, 'This chat is not registered.');
      return;
    }
    const preview = this.opts.onPreviewReset(group.folder);
    if (preview.empty) {
      await this.sendMessage(chatJid, formatResetPreview(preview));
      return;
    }
    const hasCache = preview.targets.some((t) => t.kind === 'cache');
    const pending: PendingReset = {
      groupFolder: group.folder,
      senderId: sender,
      expiresAt: Date.now() + RESET_CONFIRM_TTL_MS,
      hasCache,
    };
    this.pendingResets.set(chatJid, pending);
    pending.promptEventId = await this.sendPrompt(
      chatJid,
      `${formatResetPreview(preview)}\n\n${resetChoices(hasCache, true)}`,
      resetReactionKeys(hasCache, true),
    );
  }

  private async answerReset(
    chatJid: string,
    pending: PendingReset,
    answer: 'all' | 'session' | 'no' | 'list',
  ): Promise<void> {
    if (Date.now() > pending.expiresAt) {
      this.pendingResets.delete(chatJid);
      await this.sendMessage(
        chatJid,
        'That /new prompt expired — nothing was deleted. Send /new again.',
      );
      return;
    }

    if (answer === 'list') {
      const listed = this.opts.onPreviewReset(pending.groupFolder);
      pending.promptEventId = await this.sendPrompt(
        chatJid,
        `${formatResetFileList(listed)}\n\n${resetChoices(pending.hasCache, false)}`,
        resetReactionKeys(pending.hasCache, false),
      );
      return;
    }

    this.pendingResets.delete(chatJid);
    if (answer === 'no') {
      await this.sendMessage(chatJid, 'Cancelled — nothing was deleted.');
      return;
    }

    // "keep" only means something when there is a cache to keep.
    const scope: ResetScope =
      answer === 'session' && pending.hasCache ? 'session' : 'all';
    // Re-read now: the container may have written more since the prompt.
    const preview = this.opts.onPreviewReset(pending.groupFolder, scope);
    const resetNote = this.opts.onResetSession(pending.groupFolder, scope);
    logger.info(
      {
        chatJid,
        group: pending.groupFolder,
        scope,
        files: preview.files,
        bytes: preview.bytes,
      },
      'Session reset via /new (confirmed)',
    );
    const kept = scope === 'session' ? ' Caches kept.' : '';
    await this.sendMessage(
      chatJid,
      `Cleared ${preview.files} file${preview.files === 1 ? '' : 's'} ` +
        `(${formatBytes(preview.bytes)}).${kept} ` +
        'Next message starts a fresh conversation.' +
        (resetNote ? `\n${resetNote}` : ''),
    );
  }

  /**
   * `/setup-project <name>` — a new project: an unencrypted room with the asker
   * invited, registered as a NanoClaw group, with ~/Documents/koko/<slug>
   * mounted read-write. The new room then asks whether to set up git + GitHub.
   */
  private async createRoomFor(
    chatJid: string,
    sender: string,
    name: string,
  ): Promise<void> {
    if (!isOwnerSender(sender, false)) {
      await this.sendMessage(chatJid, '⚠️ Only the owner can create rooms.');
      return;
    }
    if (!name) {
      await this.sendMessage(chatJid, 'Usage: /setup-project <name>');
      return;
    }
    const slug = projectSlug(name);
    if (!isValidGroupFolder(slug)) {
      await this.sendMessage(
        chatJid,
        `⚠️ Can't make a folder name from "${name}". Use letters or digits.`,
      );
      return;
    }
    const groups = this.opts.registeredGroups();
    if (Object.values(groups).some((g) => g.folder === slug)) {
      await this.sendMessage(
        chatJid,
        `⚠️ A project with folder \`${slug}\` already exists.`,
      );
      return;
    }
    if (!this.opts.registerGroup) {
      await this.sendMessage(chatJid, '⚠️ Group registration is unavailable.');
      return;
    }

    const { dir, existed } = ensureProjectDir(slug);
    const { room_id } = await this.client.createRoom(name, [sender]);
    const jid = `${MATRIX_JID_PREFIX}${room_id}`;
    this.roomNames.set(room_id, name);
    const mount = projectMount(slug);
    this.opts.registerGroup(jid, {
      name,
      folder: slug,
      trigger: `@${ASSISTANT_NAME}`,
      added_at: new Date().toISOString(),
      requiresTrigger: false,
      containerConfig: { additionalMounts: [mount] },
    });

    await this.sendMessage(
      chatJid,
      [
        `Created **${name}** and invited you.`,
        `- Chat ID: \`${jid}\``,
        `- Project folder: \`${slug}\``,
        `- Mounted: \`${mount.hostPath}\`${existed ? ' (existing folder)' : ''}`,
      ].join('\n'),
    );

    const remote = await gitRemote(dir);
    if (remote) {
      await this.sendMessage(
        jid,
        `👋 **${name}** is ready. \`${mount.hostPath}\` is already a git repo (origin: ${remote}).`,
      );
      return;
    }
    const setup: PendingGitSetup = {
      dir,
      slug,
      title: name,
      senderId: sender,
    };
    this.pendingGitSetups.set(jid, setup);
    setup.promptEventId = await this.sendPrompt(
      jid,
      `👋 **${name}** is ready, working in \`${mount.hostPath}\`.\n\nSet up git and a new private GitHub repo **${slug}**? Tap ${YES_REACTION} or ${NO_REACTION}, or reply **yes** or **no**.`,
      [YES_REACTION, NO_REACTION],
    );
  }

  /**
   * `/restart-nanoclaw` — restart right away when no agent is running;
   * otherwise list them and wait for a ✅/❌ (a restart stops them).
   */
  private async startRestart(chatJid: string, sender: string): Promise<void> {
    if (!isOwnerSender(sender, false)) {
      await this.sendMessage(
        chatJid,
        '⚠️ Only the owner can restart NanoClaw.',
      );
      return;
    }
    if (!this.opts.restartService) {
      await this.sendMessage(chatJid, '⚠️ Restart is unavailable.');
      return;
    }
    const running = this.opts.listRunningAgents?.() ?? [];
    const scripts = activeRuns();
    if (running.length === 0 && scripts.length === 0) {
      await this.doRestart(chatJid);
      return;
    }
    const pending: PendingRestart = {
      senderId: sender,
      expiresAt: Date.now() + RESET_CONFIRM_TTL_MS,
    };
    this.pendingRestarts.set(chatJid, pending);
    const parts: string[] = [];
    if (running.length) {
      const n = running.length;
      parts.push(
        `⚠️ ${n} agent${n === 1 ? ' is' : 's are'} running and will be stopped by a restart:\n${formatRunningAgents(running)}`,
      );
    }
    if (scripts.length) {
      const n = scripts.length;
      parts.push(
        `⚠️ ${n} /run script${n === 1 ? ' is' : 's are'} running and will be stopped:\n` +
          scripts
            .map(
              (r) =>
                `- \`${r.script}\` in ${r.label}, up ${formatDuration(Date.now() - r.startedAt.getTime())}`,
            )
            .join('\n'),
      );
    }
    pending.promptEventId = await this.sendPrompt(
      chatJid,
      `${parts.join('\n\n')}\n\n` +
        `Restart anyway? Tap ${YES_REACTION} or ${NO_REACTION}, or reply **yes** or **no**.`,
      [YES_REACTION, NO_REACTION],
    );
  }

  private async answerRestart(
    chatJid: string,
    pending: PendingRestart,
    yes: boolean,
  ): Promise<void> {
    this.pendingRestarts.delete(chatJid);
    if (Date.now() > pending.expiresAt) {
      await this.sendMessage(
        chatJid,
        'That restart prompt expired — nothing was restarted. Send /restart-nanoclaw again.',
      );
      return;
    }
    if (!yes) {
      await this.sendMessage(chatJid, 'Cancelled — NanoClaw keeps running.');
      return;
    }
    await this.doRestart(chatJid);
  }

  private async doRestart(chatJid: string): Promise<void> {
    await this.sendMessage(
      chatJid,
      "♻️ Restarting NanoClaw… I'll post here when it's back.",
    );
    logger.info({ chatJid }, 'Restart requested via /restart-nanoclaw');
    this.opts.restartService!(chatJid);
  }

  /** Writable project folders mounted for this chat's group, or null. */
  private async runRoots(chatJid: string): Promise<{
    group: RegisteredGroup;
    roots: string[];
  } | null> {
    const group = this.opts.registeredGroups()[chatJid];
    if (!group) {
      await this.sendMessage(chatJid, 'This chat is not registered.');
      return null;
    }
    const roots = projectRoots(group.containerConfig?.additionalMounts);
    if (roots.length === 0) {
      await this.sendMessage(
        chatJid,
        '⚠️ This project has no folder mounted, so there are no scripts to run.',
      );
      return null;
    }
    return { group, roots };
  }

  /** `/scripts` — every package.json script, grouped by folder. */
  private async listProjectScripts(chatJid: string): Promise<void> {
    const ctx = await this.runRoots(chatJid);
    if (!ctx) return;
    const byPkg = listScripts(ctx.roots);
    if (byPkg.size === 0) {
      await this.sendMessage(chatJid, 'No package.json scripts found.');
      return;
    }
    const lines = ['📜 **Scripts** — run with `/run <name>`', ''];
    for (const [label, names] of byPkg) {
      lines.push(`**${label}**`);
      lines.push(names.map((n) => `\`${n}\``).join(' · '));
      lines.push('');
    }
    await this.sendMessage(chatJid, lines.join('\n').trimEnd());
  }

  /** `/run <script>` — find it, ask where if it's in several packages, run it. */
  private async startScript(
    chatJid: string,
    sender: string,
    input: string,
  ): Promise<void> {
    if (!isOwnerSender(sender, false)) {
      await this.sendMessage(chatJid, '⚠️ Only the owner can run scripts.');
      return;
    }
    const parsed = parseRunInput(input);
    if ('error' in parsed) {
      await this.sendMessage(chatJid, `⚠️ ${parsed.error}`);
      return;
    }
    const { script, args } = parsed;
    if (!script) {
      await this.sendMessage(
        chatJid,
        'Usage: /run <script> [args]. /scripts lists what this project has.',
      );
      return;
    }
    if (!isValidScriptName(script)) {
      await this.sendMessage(chatJid, `⚠️ "${script}" isn't a script name.`);
      return;
    }
    const ctx = await this.runRoots(chatJid);
    if (!ctx) return;
    const matches = findScript(ctx.roots, script);
    if (matches.length === 0) {
      await this.sendMessage(
        chatJid,
        `No script \`${script}\` in this project. /scripts lists what's there.`,
      );
      return;
    }
    if (matches.length === 1) {
      await this.launchScript(
        chatJid,
        ctx.group,
        ctx.roots,
        script,
        args,
        matches[0],
      );
      return;
    }
    const choices = matches.slice(0, NUMBER_REACTIONS.length);
    const pending: PendingRunChoice = {
      senderId: sender,
      script,
      args,
      choices,
      expiresAt: Date.now() + RESET_CONFIRM_TTL_MS,
    };
    this.pendingRunChoices.set(chatJid, pending);
    const list = choices
      .map(
        (c, i) =>
          `${NUMBER_REACTIONS[i]} **${c.label}** — \`${c.command.slice(0, 80)}\``,
      )
      .join('\n');
    pending.promptEventId = await this.sendPrompt(
      chatJid,
      `\`${script}\` exists in ${matches.length} places. Which one?\n${list}\n\nTap a number or reply with it (or **cancel**).`,
      NUMBER_REACTIONS.slice(0, choices.length),
    );
  }

  private async answerRunChoice(
    chatJid: string,
    pending: PendingRunChoice,
    idx: number,
  ): Promise<void> {
    this.pendingRunChoices.delete(chatJid);
    if (Date.now() > pending.expiresAt) {
      await this.sendMessage(
        chatJid,
        `That prompt expired — nothing was run. Send /run ${pending.script} again.`,
      );
      return;
    }
    const ctx = await this.runRoots(chatJid);
    if (!ctx) return;
    await this.launchScript(
      chatJid,
      ctx.group,
      ctx.roots,
      pending.script,
      pending.args,
      pending.choices[idx],
    );
  }

  private async launchScript(
    chatJid: string,
    group: RegisteredGroup,
    roots: string[],
    script: string,
    args: string[],
    loc: ScriptLocation,
  ): Promise<void> {
    const root =
      roots.find((r) => loc.dir === r || loc.dir.startsWith(r + path.sep)) ??
      loc.dir;
    const pm = packageManagerFor(loc.dir, root);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logFile = path.join(
      GROUPS_DIR,
      group.folder,
      'logs',
      `run-${stamp}-${script.replace(/[^\w.-]+/g, '_')}.log`,
    );
    const seenUrls = new Set<string>();
    let stillGoing: NodeJS.Timeout | undefined;

    const run = startRun({
      chatJid,
      script,
      label: loc.label,
      cwd: loc.dir,
      logFile,
      packageManager: pm,
      args,
      onLine: (r, line) => {
        for (const url of urlsIn(line)) {
          if (seenUrls.has(url) || seenUrls.size >= MAX_URLS_PER_RUN) continue;
          seenUrls.add(url);
          void this.sendMessage(chatJid, `🔗 \`${r.script}\`: ${url}`);
        }
      },
      onExit: (r) => {
        if (stillGoing) clearTimeout(stillGoing);
        this.rememberRun(r);
        void this.sendRunPrompt(chatJid, r, formatRunResult(r));
      },
    });
    await this.sendRunPrompt(
      chatJid,
      run,
      `▶️ Running \`${script}\` (#${run.id}) in **${loc.label}** (\`${displayCommand(runArgv(pm, script, args))}\`)…\n` +
        `Tap ${NO_REACTION} to stop it, ${LIST_REACTION} for its logs.`,
    );
    stillGoing = setTimeout(() => {
      if (run.done) return;
      void this.sendRunPrompt(
        chatJid,
        run,
        `⏳ \`${script}\` is still running (#${run.id}). Tap ${NO_REACTION} to stop it, ${LIST_REACTION} for its logs.`,
      );
    }, RUN_STILL_GOING_MS);
    stillGoing.unref();
  }

  /**
   * Post a message about a run with ❌ (stop, while it's running) and 📄
   * (logs) seeded, and remember which run it belongs to.
   */
  private async sendRunPrompt(
    chatJid: string,
    run: HostRun,
    text: string,
  ): Promise<void> {
    const reactions = run.done ? [LIST_REACTION] : [NO_REACTION, LIST_REACTION];
    const eventId = await this.sendPrompt(chatJid, text, reactions);
    if (!eventId) return;
    this.runMessages.set(eventId, run);
    while (this.runMessages.size > RUN_MESSAGES_KEPT) {
      this.runMessages.delete(this.runMessages.keys().next().value!);
    }
  }

  private rememberRun(run: HostRun): void {
    const list = this.recentRuns.get(run.chatJid) ?? [];
    list.push(run);
    while (list.length > RECENT_RUNS_KEPT) list.shift();
    this.recentRuns.set(run.chatJid, list);
  }

  /** `/running` — what this chat has running (dev servers and the like). */
  private async listRuns(chatJid: string): Promise<void> {
    const runs = activeRuns(chatJid);
    if (runs.length === 0) {
      await this.sendMessage(
        chatJid,
        'Nothing running. /scripts lists what you can run.',
      );
      return;
    }
    const lines = runs.map((r) => {
      const last = r.tail.filter((l) => l.trim()).at(-1);
      return `**#${r.id}** \`${r.script}\` in ${r.label} — up ${formatDuration(Date.now() - r.startedAt.getTime())}${last ? `\n  ↳ ${last.slice(0, 120)}` : ''}`;
    });
    await this.sendMessage(chatJid, `🏃 **Running**\n${lines.join('\n')}`);
  }

  /** Pick a run by id, or the only/latest one when no id is given. */
  private pickRun(chatJid: string, id: string | undefined): HostRun | null {
    const pool = [
      ...activeRuns(chatJid),
      ...(this.recentRuns.get(chatJid) ?? []),
    ];
    if (id)
      return pool.find((r) => String(r.id) === id.replace(/^#/, '')) ?? null;
    const active = activeRuns(chatJid);
    if (active.length) return active.at(-1)!;
    return this.recentRuns.get(chatJid)?.at(-1) ?? null;
  }

  /**
   * `/inspect [#id|script]` — a run's latest output, with the full log
   * attached when it's longer than what fits in a message.
   */
  private async showRunLogs(chatJid: string, ref?: string): Promise<void> {
    const run = this.pickRun(chatJid, ref);
    if (!run) {
      await this.sendMessage(
        chatJid,
        ref ? `No run matching "${ref}". /running lists them.` : 'No runs yet.',
      );
      return;
    }
    await this.postRunLogs(chatJid, run);
  }

  /** A run's latest output (❌/📄 seeded), plus the full log when longer. */
  private async postRunLogs(chatJid: string, run: HostRun): Promise<void> {
    const state = run.done ? 'finished' : 'running';
    const relLog = path.relative(path.join(GROUPS_DIR, path.sep), run.logFile);
    await this.sendRunPrompt(
      chatJid,
      run,
      `📄 **#${run.id}** \`${run.script}\` in ${run.label} (${state})\n` +
        `\`\`\`\n${run.tail.join('\n') || '(no output yet)'}\n\`\`\`\nFull log: \`groups/${relLog}\``,
    );
    // More output than the tail shows → hand over the whole file.
    let lines = 0;
    try {
      lines = fs.readFileSync(run.logFile, 'utf-8').split('\n').length;
    } catch {
      return;
    }
    if (lines > run.tail.length + 1) {
      await this.sendMedia(chatJid, run.logFile, { as: 'document' });
    }
  }

  /** `/run-stop [id]` — stop a run (the only one if no id is given). */
  private async stopScript(
    chatJid: string,
    sender: string,
    id?: string,
  ): Promise<void> {
    if (!isOwnerSender(sender, false)) {
      await this.sendMessage(chatJid, '⚠️ Only the owner can stop scripts.');
      return;
    }
    const active = activeRuns(chatJid);
    if (!id && active.length > 1) {
      await this.sendMessage(
        chatJid,
        `Several are running — say which: ${active.map((r) => `/run-stop ${r.id} (\`${r.script}\`)`).join(', ')}`,
      );
      return;
    }
    const run = id
      ? active.find(
          (r) => String(r.id) === id.replace(/^#/, '') || r.script === id,
        )
      : active[0];
    if (!run) {
      await this.sendMessage(
        chatJid,
        id ? `No running #${id}.` : 'Nothing running.',
      );
      return;
    }
    await this.stopRunFor(chatJid, run);
  }

  private async stopRunFor(chatJid: string, run: HostRun): Promise<void> {
    if (run.done) {
      await this.sendMessage(
        chatJid,
        `\`${run.script}\` (#${run.id}) already finished.`,
      );
      return;
    }
    stopRun(run);
    await this.sendMessage(
      chatJid,
      `⏹ Stopping \`${run.script}\` (#${run.id})…`,
    );
  }

  private async answerGitSetup(
    chatJid: string,
    setup: PendingGitSetup,
    yes: boolean,
  ): Promise<void> {
    if (!yes) {
      await this.sendMessage(chatJid, 'OK, no git setup.');
      return;
    }
    await this.sendMessage(chatJid, 'Setting up git and GitHub…');
    try {
      const url = await setUpGitHubRepo(setup.dir, setup.slug, setup.title);
      await this.sendMessage(chatJid, `✅ Pushed to ${url}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err: msg, dir: setup.dir }, 'Matrix: git setup failed');
      await this.sendMessage(
        chatJid,
        `⚠️ Git setup failed:\n\`\`\`\n${msg.slice(0, 1500)}\n\`\`\``,
      );
    }
  }

  async sendMessage(jid: string, text: string): Promise<string | undefined> {
    return this.sendText(jid, text);
  }

  async deleteMessage(jid: string, messageId: string): Promise<void> {
    await this.client.redact(
      jid.slice(MATRIX_JID_PREFIX.length),
      messageId,
      'Removed by NanoClaw',
    );
  }

  async sendTapAction(
    jid: string,
    text: string,
    emoji: string,
    onTap: () => Promise<void>,
  ): Promise<boolean> {
    const eventId = await this.sendPrompt(jid, text, [emoji]);
    if (!eventId) return false;
    this.tapActions.set(eventId, { emoji, onTap });
    if (this.tapActions.size > TAP_ACTIONS_KEPT) {
      this.tapActions.delete(this.tapActions.keys().next().value!);
    }
    return true;
  }

  /** Send a prompt and seed one reaction per choice; returns its event ID. */
  private async sendPrompt(
    jid: string,
    text: string,
    reactions: string[],
  ): Promise<string | undefined> {
    const eventId = await this.sendText(jid, text);
    if (!eventId) return undefined;
    const roomId = jid.slice(MATRIX_JID_PREFIX.length);
    for (const key of reactions) {
      try {
        await this.client.sendEvent(roomId, 'm.reaction', {
          'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key },
        });
      } catch (err) {
        logger.warn(
          { jid, key, err: err instanceof Error ? err.message : String(err) },
          'Matrix: failed to seed prompt reaction',
        );
      }
    }
    return eventId;
  }

  /** Send text (split if long); returns the last chunk's event ID. */
  private async sendText(
    jid: string,
    text: string,
  ): Promise<string | undefined> {
    if (!this.userId) {
      logger.warn('Matrix bot not connected');
      return undefined;
    }
    const roomId = jid.slice(MATRIX_JID_PREFIX.length);
    let lastEventId: string | undefined;
    try {
      for (let i = 0; i < text.length; i += MAX_MESSAGE_CHARS) {
        const chunk = text.slice(i, i + MAX_MESSAGE_CHARS);
        const sent = await this.client.sendEvent(roomId, 'm.room.message', {
          msgtype: 'm.text',
          body: chunk,
          format: 'org.matrix.custom.html',
          formatted_body: renderMarkdown(chunk),
        });
        lastEventId = sent.event_id;
      }
      logger.info({ jid, length: text.length }, 'Matrix message sent');
    } catch (err) {
      logger.error(
        { jid, err: err instanceof Error ? err.message : String(err) },
        'Failed to send Matrix message',
      );
    }
    return lastEventId;
  }

  /**
   * Upload a file and post it. Errors propagate so callers can report a
   * failed delivery instead of claiming success.
   */
  async sendMedia(
    jid: string,
    filePath: string,
    options: SendMediaOptions = {},
  ): Promise<void> {
    if (!this.userId) {
      logger.warn('Matrix bot not connected');
      return;
    }
    const roomId = jid.slice(MATRIX_JID_PREFIX.length);
    const { size } = fs.statSync(filePath);
    if (size > MAX_MEDIA_BYTES) {
      throw new Error(
        `${path.basename(filePath)} is ${(size / 1024 / 1024).toFixed(1)}MB — over the ${MAX_MEDIA_BYTES / 1024 / 1024}MB upload limit`,
      );
    }

    const filename = path.basename(filePath);
    const mimetype = mimeTypeFor(filePath);
    const kind: OutboundKind =
      options.as === 'document' ? 'm.file' : outboundKindFor(filePath);
    const url = await this.client.upload(
      fs.readFileSync(filePath),
      filename,
      mimetype,
    );

    const info: Record<string, unknown> = { mimetype, size };
    if (kind === 'm.image') {
      const dims = imageSize(filePath);
      if (dims) Object.assign(info, dims);
    }

    // MSC2530: `body` is the caption when it differs from `filename`.
    const content: Record<string, unknown> = {
      msgtype: kind === 'voice' ? 'm.audio' : kind,
      body: options.caption || filename,
      filename,
      url,
      info,
    };
    if (options.caption) {
      content.format = 'org.matrix.custom.html';
      content.formatted_body = renderMarkdown(options.caption);
    }
    if (kind === 'voice') {
      content['org.matrix.msc3245.voice'] = {};
      content['org.matrix.msc1767.audio'] = {};
    }

    await this.client.sendEvent(roomId, 'm.room.message', content);
    logger.info({ jid, filePath, kind }, 'Matrix media sent');
  }

  async sendPhoto(
    jid: string,
    filePath: string,
    caption?: string,
  ): Promise<void> {
    return this.sendMedia(jid, filePath, { caption });
  }

  async setTyping(jid: string, isTyping: boolean): Promise<void> {
    if (!this.userId) return;
    try {
      await this.client.setTyping(
        jid.slice(MATRIX_JID_PREFIX.length),
        this.userId,
        isTyping,
      );
    } catch (err) {
      logger.debug({ jid, err }, 'Failed to send Matrix typing indicator');
    }
  }

  isConnected(): boolean {
    return this.userId !== null && this.abort !== null;
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith(MATRIX_JID_PREFIX);
  }

  async disconnect(): Promise<void> {
    if (this.abort) {
      this.abort.abort();
      await this.loop?.catch(() => {});
      this.abort = null;
      this.loop = null;
      logger.info('Matrix bot stopped');
    }
  }
}

function filenameOf(content: Record<string, any>): string {
  return String(content.filename || content.body || 'file');
}

/** MSC2530: a media event's body is a caption only when a filename is set apart. */
function captionOf(content: Record<string, any>): string {
  return content.filename && content.body && content.body !== content.filename
    ? String(content.body)
    : '';
}

function isVoice(content: Record<string, any>): boolean {
  return (
    content['org.matrix.msc3245.voice'] !== undefined ||
    content['org.matrix.msc3245.voice.v2'] !== undefined
  );
}

registerChannel('matrix', (opts: ChannelOpts) => {
  const env = readEnvFile([
    'MATRIX_HOMESERVER',
    'MATRIX_ACCESS_TOKEN',
    'MATRIX_DISPLAY_NAME',
  ]);
  const homeserver = process.env.MATRIX_HOMESERVER || env.MATRIX_HOMESERVER;
  const token = process.env.MATRIX_ACCESS_TOKEN || env.MATRIX_ACCESS_TOKEN;
  if (!homeserver || !token) {
    logger.warn('Matrix: MATRIX_HOMESERVER or MATRIX_ACCESS_TOKEN not set');
    return null;
  }
  return new MatrixChannel(
    new MatrixClient(homeserver, token),
    opts,
    undefined,
    process.env.MATRIX_DISPLAY_NAME ||
      env.MATRIX_DISPLAY_NAME ||
      ASSISTANT_NAME,
  );
});

function formatRunResult(run: HostRun): string {
  const took = formatDuration(Date.now() - run.startedAt.getTime());
  const head =
    run.signal !== null
      ? `⏹ \`${run.script}\` stopped after ${took}`
      : run.exitCode === 0
        ? `✅ \`${run.script}\` finished in ${took}`
        : `❌ \`${run.script}\` failed (exit ${run.exitCode}) after ${took}`;
  const tail = run.tail.slice(-RUN_REPORT_LINES).join('\n').trim();
  return tail ? `${head}\n\`\`\`\n${tail}\n\`\`\`` : head;
}
