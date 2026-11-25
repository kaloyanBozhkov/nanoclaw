/**
 * `/ssh`, `/ssh on|off`, `/ssh-list`, `/ssh-add <key>`, `/ssh-remove <key>` —
 * give a chat's container chosen private keys from the host's ~/.ssh.
 *
 * Stored per chat in containerConfig.ssh. At container start, when ssh is on
 * and keys are attached, the host rebuilds a per-group folder
 * (data/sessions/<folder>/ssh) holding copies of just those keys, a seeded
 * known_hosts, and a generated config, and mounts it at /home/node/.ssh.
 * When ssh is off the key copies are deleted, so they don't linger on disk.
 *
 * The container runs as the host uid, which has no passwd entry, and OpenSSH
 * refuses to start without one — container/ssh-nss-wrapper.sh fakes it.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { expandPath } from './mount-security.js';
import { RegisteredGroup, SshConfig } from './types.js';

/** Files in ~/.ssh that are never keys, whatever they contain. */
const NOT_KEYS = /^(config|authorized_keys.*|known_hosts.*|.*\.pub)$/;
/** Kept across container starts: the chat's own record of trusted hosts. */
const KNOWN_HOSTS = 'known_hosts';

export function hostSshDir(): string {
  return expandPath('~/.ssh');
}

export function groupSshDir(groupFolder: string): string {
  return path.join(DATA_DIR, 'sessions', groupFolder, 'ssh');
}

function isPrivateKey(filePath: string): boolean {
  let fd: number | undefined;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(100);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(
      buf.subarray(0, n).toString('utf-8'),
    );
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Private keys directly in the host's ~/.ssh, by filename. */
export function listAvailableKeys(): string[] {
  const dir = hostSshDir();
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return files
    .filter((f) => !NOT_KEYS.test(f) && isPrivateKey(path.join(dir, f)))
    .sort();
}

function sshConfig(group: RegisteredGroup): SshConfig {
  return group.containerConfig?.ssh ?? {};
}

export function isSshEnabled(group: RegisteredGroup): boolean {
  return sshConfig(group).enabled === true;
}

export function attachedKeys(group: RegisteredGroup): string[] {
  return sshConfig(group).keys ?? [];
}

function withSsh(group: RegisteredGroup, ssh: SshConfig): RegisteredGroup {
  const containerConfig = { ...group.containerConfig };
  if (ssh.enabled || (ssh.keys && ssh.keys.length > 0)) {
    containerConfig.ssh = ssh;
  } else {
    delete containerConfig.ssh;
  }
  return { ...group, containerConfig };
}

export function withSshEnabled(
  group: RegisteredGroup,
  enabled: boolean,
): RegisteredGroup {
  return withSsh(group, { ...sshConfig(group), enabled });
}

export interface KeyChange {
  ok: boolean;
  message: string;
  updated?: RegisteredGroup;
}

function splitNames(arg: string): string[] {
  return arg
    .split(/[\s,]+/)
    .map((n) => n.trim())
    .filter(Boolean);
}

export function addKeys(group: RegisteredGroup, arg: string): KeyChange {
  const names = splitNames(arg);
  if (names.length === 0) {
    return {
      ok: false,
      message: 'Usage: /ssh-add <key> [key…] — see /ssh-list',
    };
  }
  const available = new Set(listAvailableKeys());
  const unknown = names.filter((n) => !available.has(n));
  if (unknown.length > 0) {
    return {
      ok: false,
      message: `❌ Not a private key in ~/.ssh: ${unknown.join(', ')}. See /ssh-list.`,
    };
  }
  const current = attachedKeys(group);
  const added = names.filter((n) => !current.includes(n));
  if (added.length === 0) {
    return { ok: false, message: `Already added: ${names.join(', ')}.` };
  }
  const updated = withSsh(group, {
    ...sshConfig(group),
    keys: [...current, ...added],
  });
  return {
    ok: true,
    updated,
    message: `🔑 Added ${added.join(', ')}.${isSshEnabled(updated) ? ' Applies from your next message.' : ' SSH is off for this chat — send /ssh on to use it.'}`,
  };
}

export function removeKeys(group: RegisteredGroup, arg: string): KeyChange {
  const names = splitNames(arg);
  if (names.length === 0) {
    return { ok: false, message: 'Usage: /ssh-remove <key> [key…] — see /ssh' };
  }
  const current = attachedKeys(group);
  const missing = names.filter((n) => !current.includes(n));
  if (missing.length === names.length) {
    return {
      ok: false,
      message: `Not added to this chat: ${missing.join(', ')}. See /ssh.`,
    };
  }
  const updated = withSsh(group, {
    ...sshConfig(group),
    keys: current.filter((k) => !names.includes(k)),
  });
  const removed = names.filter((n) => current.includes(n));
  return {
    ok: true,
    updated,
    message: `🗑️ Removed ${removed.join(', ')}. Applies from your next message.`,
  };
}

export function formatSshStatus(group: RegisteredGroup): string {
  const enabled = isSshEnabled(group);
  const keys = attachedKeys(group);
  const available = new Set(listAvailableKeys());
  const lines = [`🔐 SSH for this chat: ${enabled ? '🟢 ON' : '⚪️ OFF'}`, ''];
  if (keys.length === 0) {
    lines.push('No keys added.');
  } else {
    for (const k of keys) {
      lines.push(
        available.has(k)
          ? `• ${k}`
          : `• ${k} — ⚠️ no longer in ~/.ssh, skipped`,
      );
    }
  }
  lines.push(
    '',
    enabled && keys.length > 0
      ? 'The agent gets these keys in ~/.ssh, plus your ~/.ssh/config host aliases.'
      : 'The agent gets no keys until SSH is on and at least one key is added.',
    '/ssh on|off · /ssh-list · /ssh-add <key> · /ssh-remove <key>',
  );
  return lines.join('\n');
}

export function formatKeyList(group: RegisteredGroup): string {
  const keys = listAvailableKeys();
  if (keys.length === 0) return 'No private keys found in ~/.ssh.';
  const attached = new Set(attachedKeys(group));
  return [
    '🔑 Private keys in ~/.ssh',
    '',
    ...keys.map((k) => `${attached.has(k) ? '✅' : '▫️'} ${k}`),
    '',
    '✅ = added to this chat. Add with /ssh-add <key>.',
  ].join('\n');
}

/** Delete everything in the group's ssh folder except its known_hosts. */
function clearKeyCopies(dir: string): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    if (e === KNOWN_HOSTS) continue;
    fs.rmSync(path.join(dir, e), { recursive: true, force: true });
  }
}

/**
 * Build the group's ssh folder for this container start and return it, or
 * null (with any old key copies removed) when nothing should be mounted.
 * Returns the key names actually copied.
 */
export function prepareSshDir(
  group: RegisteredGroup,
): { dir: string; keys: string[] } | null {
  const dir = groupSshDir(group.folder);
  const available = new Set(listAvailableKeys());
  const keys = attachedKeys(group).filter((k) => available.has(k));
  clearKeyCopies(dir);
  if (!isSshEnabled(group) || keys.length === 0) return null;

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const src = hostSshDir();

  for (const k of keys) {
    fs.copyFileSync(path.join(src, k), path.join(dir, k));
    fs.chmodSync(path.join(dir, k), 0o600);
    const pub = path.join(src, `${k}.pub`);
    if (fs.existsSync(pub)) {
      fs.copyFileSync(pub, path.join(dir, `${k}.pub`));
      fs.chmodSync(path.join(dir, `${k}.pub`), 0o644);
    }
  }

  // Seed once from the host so known servers are trusted; after that the
  // chat keeps its own (accept-new adds hosts it meets for the first time).
  const knownHosts = path.join(dir, KNOWN_HOSTS);
  const hostKnown = path.join(src, KNOWN_HOSTS);
  if (!fs.existsSync(knownHosts) && fs.existsSync(hostKnown)) {
    fs.copyFileSync(hostKnown, knownHosts);
  }

  // The host's own config gives aliases (Host eh-db …). Its macOS-only
  // options are ignored, and an IdentityFile for a key that wasn't added
  // just doesn't load.
  const hostConfig = path.join(src, 'config');
  const hasHostConfig = fs.existsSync(hostConfig);
  if (hasHostConfig) {
    fs.copyFileSync(hostConfig, path.join(dir, 'host_config'));
    fs.chmodSync(path.join(dir, 'host_config'), 0o600);
  }

  const config = [
    '# Generated by NanoClaw (/ssh) at container start — edits are lost.',
    'IgnoreUnknown UseKeychain,AddKeysToAgent,UseRoaming',
    ...(hasHostConfig ? ['Include ~/.ssh/host_config', ''] : []),
    'Host *',
    ...keys.map((k) => `  IdentityFile ~/.ssh/${k}`),
    '  StrictHostKeyChecking accept-new',
    '  UserKnownHostsFile ~/.ssh/known_hosts',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'config'), config, { mode: 0o600 });

  return { dir, keys };
}
