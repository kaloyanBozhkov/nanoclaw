/**
 * `/docs` — shared CLAUDE.md files that sit *above* a chat's mounts.
 *
 * Mounting `~/Documents/eh/web` hands the SDK that folder as an additional
 * directory, so `web/CLAUDE.md` loads — but `~/Documents/eh/CLAUDE.md`, the
 * file meant for every eh project, never does. Mounting `~/Documents/eh` just
 * for that one file would expose every sibling project.
 *
 * So each chat discovers its own: walk up from every mount that passes the
 * allowlist, stopping at the allowed root it sits under, and offer each
 * `CLAUDE.md` found on the way. Nothing loads until the chat opts in with
 * `/docs <name> on` (stored in containerConfig.docs, like /tools), because
 * every enabled doc costs context on every run.
 *
 * Delivery:
 * - At container start, enabled docs go into the system prompt
 *   (ContainerInput.scopedDocs → agent-runner append + every subagent role).
 * - Switched on mid-run, a doc is sent into the live session as a message,
 *   and recorded against that session so the next container resuming it
 *   doesn't add a second copy to the system prompt.
 * - Switched off mid-run, the live agent is told to stop following it. The
 *   tokens it already used stay until /new — context can't be taken back.
 */
import fs from 'fs';
import path from 'path';

import { getRouterState, setRouterState } from './db.js';
import {
  expandPath,
  loadMountAllowlist,
  matchesBlockedPattern,
  validateMount,
} from './mount-security.js';
import { RegisteredGroup } from './types.js';

const DOC_FILE = 'CLAUDE.md';
const INJECTED_STATE_KEY = 'scoped_docs_injected';

export interface ScopedDoc {
  /** Short name used in /docs <name> on|off — the folder's basename. */
  name: string;
  /** Real absolute path of the CLAUDE.md file; the stored identity. */
  filePath: string;
  /** The folder the doc covers (its own directory). */
  scope: string;
  bytes: number;
  enabled: boolean;
}

/** What the container receives for one enabled doc. */
export interface ScopedDocPayload {
  source: string;
  content: string;
}

function realPathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** `/Users/me/Documents/eh` → `~/Documents/eh`, for display only. */
export function tildify(p: string): string {
  const home = expandPath('~');
  return p === home || p.startsWith(home + path.sep)
    ? '~' + p.slice(home.length)
    : p;
}

function enabledPaths(group: RegisteredGroup): string[] {
  return group.containerConfig?.docs ?? [];
}

/**
 * Every CLAUDE.md strictly above one of the group's mounts, up to and
 * including the allowed root that mount sits under. The mount's own
 * CLAUDE.md is excluded — the SDK already loads it.
 */
export function findScopedDocs(group: RegisteredGroup): ScopedDoc[] {
  const allowlist = loadMountAllowlist();
  if (!allowlist) return [];
  const isMain = group.isMain === true;
  const roots = allowlist.allowedRoots
    .map((r) => realPathOrNull(expandPath(r.path)))
    .filter((r): r is string => r !== null);
  const enabled = new Set(enabledPaths(group));

  const found = new Map<string, string>(); // filePath -> scope
  for (const mount of group.containerConfig?.additionalMounts ?? []) {
    const check = validateMount(mount, isMain);
    if (!check.allowed || !check.realHostPath) continue;
    const mountPath = check.realHostPath;
    // The innermost root wins, so nested roots don't widen the walk.
    const root = roots
      .filter((r) => isInside(r, mountPath))
      .sort((a, b) => b.length - a.length)[0];
    if (!root) continue;

    let dir = mountPath;
    while (dir !== root) {
      dir = path.dirname(dir);
      const real = realPathOrNull(path.join(dir, DOC_FILE));
      if (
        real &&
        isInside(root, real) &&
        matchesBlockedPattern(real, allowlist.blockedPatterns) === null &&
        fs.statSync(real).isFile()
      ) {
        found.set(real, dir);
      }
      if (dir === path.dirname(dir)) break; // Filesystem root — defensive.
    }
  }

  const docs: ScopedDoc[] = [];
  const names = new Set<string>();
  // Outermost first: a workspace-wide doc reads before a narrower one.
  const ordered = [...found.entries()].sort(
    (a, b) => a[1].length - b[1].length,
  );
  for (const [filePath, scope] of ordered) {
    let name = path.basename(scope).toLowerCase();
    if (names.has(name)) {
      name = `${path.basename(path.dirname(scope)).toLowerCase()}/${name}`;
    }
    names.add(name);
    docs.push({
      name,
      filePath,
      scope,
      bytes: fs.statSync(filePath).size,
      enabled: enabled.has(filePath),
    });
  }
  return docs;
}

/** A doc by its /docs name, or by path (`~/Documents/eh` or the file itself). */
export function resolveScopedDoc(
  docs: ScopedDoc[],
  arg: string,
): ScopedDoc | undefined {
  const q = arg.trim();
  const byName = docs.find((d) => d.name === q.toLowerCase());
  if (byName) return byName;
  const expanded = expandPath(q).replace(/\/+$/, '');
  return docs.find((d) => d.scope === expanded || d.filePath === expanded);
}

/**
 * The doc's text with `@relative.md` imports inlined one level deep, the way
 * Claude Code resolves them. Imports must stay inside the doc's own folder
 * tree; anything else (package names like `@koko420/shared`) is left as is.
 */
export function readScopedDoc(
  doc: Pick<ScopedDoc, 'filePath' | 'scope'>,
): string {
  const text = fs.readFileSync(doc.filePath, 'utf-8');
  return text.replace(/@([A-Za-z0-9_\-./]+\.md)\b/g, (match, rel: string) => {
    const target = realPathOrNull(path.resolve(doc.scope, rel));
    if (!target || !isInside(doc.scope, target)) return match;
    try {
      return fs.readFileSync(target, 'utf-8');
    } catch {
      return match;
    }
  });
}

export function withDocSetting(
  group: RegisteredGroup,
  filePath: string,
  enabled: boolean,
): RegisteredGroup {
  const rest = enabledPaths(group).filter((p) => p !== filePath);
  const docs = enabled ? [...rest, filePath] : rest;
  const containerConfig = { ...group.containerConfig };
  if (docs.length > 0) containerConfig.docs = docs;
  else delete containerConfig.docs;
  return { ...group, containerConfig };
}

// --- Which docs a session already holds as an injected message -------------

interface InjectedState {
  [groupFolder: string]: { sessionId: string; paths: string[] };
}

function readInjected(): InjectedState {
  const raw = getRouterState(INJECTED_STATE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as InjectedState;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * An entry recorded with no session id was injected into a group's very first
 * session, before the host learned its id — it belongs to whichever session
 * comes next. /new clears the entry, so it can't leak into a fresh session.
 */
function sameSession(stored: string, current: string): boolean {
  return stored === '' || stored === current;
}

/** Paths injected as messages into this session. */
export function getInjectedDocs(
  groupFolder: string,
  sessionId: string | undefined,
): string[] {
  const entry = readInjected()[groupFolder];
  if (!entry || !sameSession(entry.sessionId, sessionId ?? '')) return [];
  return entry.paths;
}

export function recordInjectedDoc(
  groupFolder: string,
  sessionId: string | undefined,
  filePath: string,
): void {
  const state = readInjected();
  const current = sessionId ?? '';
  const entry = state[groupFolder];
  const paths =
    entry && sameSession(entry.sessionId, current)
      ? entry.paths.filter((p) => p !== filePath)
      : [];
  state[groupFolder] = {
    sessionId: current || entry?.sessionId || '',
    paths: [...paths, filePath],
  };
  setRouterState(INJECTED_STATE_KEY, JSON.stringify(state));
}

/** Forget injections — the session they lived in is gone (/new). */
export function clearInjectedDocs(groupFolder: string): void {
  const state = readInjected();
  if (!(groupFolder in state)) return;
  delete state[groupFolder];
  setRouterState(INJECTED_STATE_KEY, JSON.stringify(state));
}

/**
 * What goes into the container's system prompt: every enabled doc still
 * reachable from the group's mounts, minus those this session already holds
 * as an injected message.
 */
export function scopedDocsForContainer(
  group: RegisteredGroup,
  sessionId: string | undefined,
): ScopedDocPayload[] {
  if (enabledPaths(group).length === 0) return [];
  const injected = new Set(getInjectedDocs(group.folder, sessionId));
  const out: ScopedDocPayload[] = [];
  for (const doc of findScopedDocs(group)) {
    if (!doc.enabled || injected.has(doc.filePath)) continue;
    try {
      out.push({ source: tildify(doc.filePath), content: readScopedDoc(doc) });
    } catch {
      // Unreadable right now — skip rather than fail the whole run.
    }
  }
  return out;
}

// --- Chat text --------------------------------------------------------------

export function approxTokens(bytes: number): string {
  const tokens = bytes / 4;
  return tokens >= 1000
    ? `~${Math.round(tokens / 1000)}K`
    : `~${Math.round(tokens)}`;
}

export function formatDocsStatus(docs: ScopedDoc[], notice?: string): string {
  const lines: string[] = [];
  if (notice) lines.push(notice, '');
  lines.push('📚 Shared docs for this chat', '');
  if (docs.length === 0) {
    lines.push(
      'None found. /docs offers CLAUDE.md files in the folders above this chat’s mounts (up to the allowed root) — mount a project under one to see it here.',
    );
    return lines.join('\n');
  }
  for (const d of docs) {
    lines.push(
      `${d.enabled ? '🟢' : '⚪️'} *${d.name}* — ${tildify(d.filePath)} (${approxTokens(d.bytes)} tokens)`,
    );
  }
  lines.push(
    '',
    'Off by default — an enabled doc rides on every run. Switch with /docs <name> on|off.',
  );
  return lines.join('\n');
}

/** A doc switched on while the agent is running, sent as a message. */
export function wrapDocOn(doc: ScopedDoc, body: string): string {
  return [
    `<shared-doc name="${doc.name}" path="${tildify(doc.filePath)}">`,
    body,
    '</shared-doc>',
    '',
    `The operator switched on the shared doc above with /docs. It applies to every project under ${tildify(doc.scope)}.`,
    'Treat it as standing instructions for the rest of this session, alongside',
    'your existing context. Acknowledge in one short line — do not summarize it back.',
  ].join('\n');
}

/** A doc switched off while the agent is running. */
export function wrapDocOff(doc: ScopedDoc): string {
  return [
    `The operator switched off the shared doc "${doc.name}" (${tildify(doc.filePath)}) with /docs.`,
    'Stop treating it as instructions from now on. Acknowledge in one short line.',
  ].join('\n');
}
