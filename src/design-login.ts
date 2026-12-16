/**
 * Claude Design for containers (`/tools design on`).
 *
 * Designs are claude.ai artifacts now (standalone Claude Design closed on
 * 2026-12-14). Claude Code only connects its `claude-artifacts` server when the
 * session is signed in to claude.ai with /login; a credential handed in through
 * the environment, like the credential proxy's routing key, switches artifacts
 * off ("this session authenticates with a credential injected by its host
 * environment"). So a design chat's container gets a real claude.ai login
 * instead of the routing key, and talks to Anthropic directly, not through the
 * proxy.
 *
 * The login is created once with `npm run design-login` and lives in
 * data/claude-login/ (gitignored). It's separate from the Mac's own login, so
 * the two never sign each other out. Every design chat shares it: the folder is
 * mounted into the container and the group's .claude/.credentials.json is a
 * symlink to it.
 *
 * Refresh tokens rotate: once one container renews, every other container's
 * refresh token is dead, and Claude Code answers a failed renewal by emptying
 * its credentials file. Claude Code also saves a renewal as a plain file over
 * the symlink, so the new token stays in that one group. Two defences:
 *
 * - The host renews the shared login itself, well before it expires
 *   (startDesignLoginKeeper), so containers always find a fresh token and
 *   never renew it themselves.
 * - A group's plain file is copied back to the shared login only when it is a
 *   real, later sign-in for the same account (isBetterLogin) — never an
 *   emptied or older one, which would sign every design chat out.
 *
 * Trade-off: the token is readable inside these containers. Keep design on only
 * for chats that need it.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { TOKEN_URL } from './design-credential.js';
import { logger } from './logger.js';

export const DESIGN_LOGIN_DIR = path.join(DATA_DIR, 'claude-login');
export const DESIGN_LOGIN_FILE = path.join(
  DESIGN_LOGIN_DIR,
  '.credentials.json',
);
export const CONTAINER_LOGIN_DIR = '/home/node/.claude-login';
const CONTAINER_LOGIN_FILE = `${CONTAINER_LOGIN_DIR}/.credentials.json`;
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');

/** Claude Code's OAuth client (`CLIENT_ID` in the CLI bundle). */
const CLAUDE_CODE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
/**
 * Renew this long before expiry. Claude Code renews only in the last few
 * minutes, so an hour's lead means containers never get to it first.
 */
export const RENEW_MARGIN_MS = 60 * 60_000;
const KEEPER_INTERVAL_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 30_000;

interface OAuthLogin {
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  refreshTokenExpiresAt?: number;
  scopes?: string[];
  accountUuid?: string;
  [key: string]: unknown;
}

interface LoginFile {
  claudeAiOauth?: OAuthLogin;
  [key: string]: unknown;
}

export function hasDesignLogin(): boolean {
  return fs.existsSync(DESIGN_LOGIN_FILE);
}

function readLogin(file: string): LoginFile | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as LoginFile;
  } catch {
    return null;
  }
}

/** A login Claude Code can use: both tokens present and an expiry. */
export function isUsableLogin(login: LoginFile | null): boolean {
  const o = login?.claudeAiOauth;
  return (
    !!o?.accessToken && !!o.refreshToken && typeof o.expiresAt === 'number'
  );
}

/**
 * Whether `candidate` should replace `current` as the shared login: it must
 * be usable and unexpired, belong to the same account, and expire later. An emptied file
 * (what Claude Code leaves after a failed renewal) never qualifies.
 */
export function isBetterLogin(
  candidate: LoginFile | null,
  current: LoginFile | null,
): boolean {
  if (!isUsableLogin(candidate)) return false;
  const c = candidate!.claudeAiOauth!;
  // A renewal is always fresh; an expired file is a leftover, not a renewal.
  if (c.expiresAt! <= Date.now()) return false;
  if (!isUsableLogin(current)) return true;
  const s = current!.claudeAiOauth!;
  if (c.accountUuid && s.accountUuid && c.accountUuid !== s.accountUuid) {
    return false;
  }
  return c.expiresAt! > s.expiresAt!;
}

/** Write next to the target and rename, so readers never see half a file. */
function writeLoginAtomic(login: LoginFile): void {
  const tmp = `${DESIGN_LOGIN_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(login), { mode: 0o600 });
  fs.renameSync(tmp, DESIGN_LOGIN_FILE);
}

/**
 * Copy a group's plain credentials file to the shared login if it holds a
 * better sign-in. Returns true when it did.
 */
function adoptIfBetter(file: string): boolean {
  const candidate = readLogin(file);
  if (!isBetterLogin(candidate, readLogin(DESIGN_LOGIN_FILE))) return false;
  writeLoginAtomic(candidate!);
  return true;
}

/**
 * Point the group's Claude config at the shared login (enabled) or remove it
 * (disabled). Returns the mount the container needs, or null when it gets no
 * login.
 */
export function prepareDesignLogin(
  groupSessionsDir: string,
  enabled: boolean,
): { hostPath: string; containerPath: string; readonly: boolean } | null {
  const link = path.join(groupSessionsDir, '.credentials.json');
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(link);
  } catch {
    stat = undefined;
  }

  if (stat?.isFile()) {
    // A renewal wrote a plain file over the link. Keep it only if it's a
    // real, later sign-in; an emptied one is dropped.
    if (hasDesignLogin()) {
      try {
        if (adoptIfBetter(link)) {
          logger.info({ link }, 'Design login: kept a renewed sign-in');
        } else {
          logger.info(
            { link },
            'Design login: dropped an emptied or older sign-in',
          );
        }
      } catch (err) {
        logger.warn(
          { err, link },
          'Design login: could not keep renewed sign-in',
        );
      }
    }
    fs.rmSync(link, { force: true });
    stat = undefined;
  }

  const ready = enabled && hasDesignLogin();
  if (!ready) {
    if (stat) fs.rmSync(link, { force: true });
    if (enabled) {
      logger.warn(
        'design is on but data/claude-login/.credentials.json is missing — run `npm run design-login`',
      );
    }
    return null;
  }

  if (!stat || fs.readlinkSync(link) !== CONTAINER_LOGIN_FILE) {
    fs.rmSync(link, { force: true });
    fs.symlinkSync(CONTAINER_LOGIN_FILE, link);
  }
  return {
    hostPath: DESIGN_LOGIN_DIR,
    containerPath: CONTAINER_LOGIN_DIR,
    readonly: false,
  };
}

/**
 * Pick up renewals a running container saved as a plain file in its group,
 * so the rotated refresh token reaches the shared login now rather than at
 * that group's next start.
 */
export function adoptRenewedLogins(): void {
  let groups: string[];
  try {
    groups = fs.readdirSync(SESSIONS_DIR);
  } catch {
    return;
  }
  for (const group of groups) {
    const file = path.join(SESSIONS_DIR, group, '.claude', '.credentials.json');
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      if (adoptIfBetter(file)) {
        logger.info({ group }, 'Design login: adopted a renewal from a chat');
      }
    } catch {
      // No file, or unreadable — nothing to adopt.
    }
  }
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  scope?: string;
}

async function requestRenewal(o: OAuthLogin): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: o.refreshToken,
      client_id: CLAUDE_CODE_CLIENT_ID,
      scope: (o.scopes ?? []).join(' '),
    }),
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });
  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === 'string') detail = body.error;
    } catch {
      // non-JSON body; status is enough
    }
    throw new Error(
      `token refresh HTTP ${res.status}${detail ? ` (${detail})` : ''}`,
    );
  }
  return (await res.json()) as TokenResponse;
}

/**
 * Renew the shared login if it expires within RENEW_MARGIN_MS. Returns true
 * when it wrote a new token. Never empties the file: on failure the stored
 * login is left as it was.
 */
export async function renewDesignLoginIfDue(
  now = Date.now(),
): Promise<boolean> {
  const current = readLogin(DESIGN_LOGIN_FILE);
  if (!isUsableLogin(current)) return false;
  const o = current!.claudeAiOauth!;
  if (o.expiresAt! - now > RENEW_MARGIN_MS) return false;

  const data = await requestRenewal(o);
  if (!data.access_token || !data.expires_in) {
    throw new Error('token refresh response missing access_token/expires_in');
  }

  // Compare-and-swap: if a container renewed while our request was in
  // flight, the file's refresh token changed and theirs is the one of record.
  const latest = readLogin(DESIGN_LOGIN_FILE);
  if (!latest || latest.claudeAiOauth?.refreshToken !== o.refreshToken) {
    logger.info('Design login: renewed elsewhere mid-flight; keeping that one');
    return false;
  }

  const at = Date.now();
  writeLoginAtomic({
    ...latest,
    claudeAiOauth: {
      ...latest.claudeAiOauth,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? o.refreshToken,
      expiresAt: at + data.expires_in * 1000,
      ...(data.refresh_token_expires_in
        ? { refreshTokenExpiresAt: at + data.refresh_token_expires_in * 1000 }
        : {}),
    },
  });
  logger.info(
    { expiresAt: new Date(at + data.expires_in * 1000).toISOString() },
    'Design login: renewed',
  );
  return true;
}

let keeperRunning = false;

async function keepDesignLogin(): Promise<void> {
  if (keeperRunning || !hasDesignLogin()) return;
  keeperRunning = true;
  try {
    adoptRenewedLogins();
    await renewDesignLoginIfDue();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn(
      { err: message },
      /invalid_grant/.test(message)
        ? 'Design login: refresh token rejected — run `npm run design-login` in the nanoclaw folder'
        : 'Design login: renewal failed, will retry',
    );
  } finally {
    keeperRunning = false;
  }
}

/** Keep the shared design login fresh for as long as the host runs. */
export function startDesignLoginKeeper(): void {
  void keepDesignLogin();
  setInterval(() => void keepDesignLogin(), KEEPER_INTERVAL_MS).unref();
}
