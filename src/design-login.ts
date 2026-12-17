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
 * There is one login per Anthropic org, so /switch moves a design chat to
 * another account like any other chat. Each is created once with
 * `npm run design-login -- <org>` and lives in data/claude-login/<org>/
 * (gitignored), separate from the Mac's own login so the two never sign each
 * other out. Design chats on the same org share it: that org's folder is
 * mounted into the container and the group's .claude/.credentials.json is a
 * symlink to it. A chat whose org has no login runs without design; it never
 * borrows another org's account.
 *
 * Refresh tokens rotate: once one container renews, every other container's
 * refresh token is dead, and Claude Code answers a failed renewal by emptying
 * its credentials file. Claude Code also saves a renewal as a plain file over
 * the symlink, so the new token stays in that one group. Two defences:
 *
 * - The host renews each shared login itself, well before it expires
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

import { DATA_DIR, DEFAULT_ORG_NAME } from './config.js';
import { TOKEN_URL } from './design-credential.js';
import { logger } from './logger.js';

export const DESIGN_LOGIN_DIR = path.join(DATA_DIR, 'claude-login');
const CREDENTIALS = '.credentials.json';

export function designLoginDir(org: string): string {
  return path.join(DESIGN_LOGIN_DIR, org);
}

export function designLoginFile(org: string): string {
  return path.join(designLoginDir(org), CREDENTIALS);
}

/** Orgs that have a login on disk. */
function loggedInOrgs(): string[] {
  try {
    return fs
      .readdirSync(DESIGN_LOGIN_DIR)
      .filter((org) => !org.startsWith('.') && hasDesignLogin(org));
  } catch {
    return [];
  }
}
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
  organizationUuid?: string;
  [key: string]: unknown;
}

interface LoginFile {
  claudeAiOauth?: OAuthLogin;
  [key: string]: unknown;
}

export function hasDesignLogin(org: string): boolean {
  return fs.existsSync(designLoginFile(org));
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

function differs(a?: string, b?: string): boolean {
  return !!a && !!b && a !== b;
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
  // One email can belong to several orgs, so both ids have to agree.
  if (differs(c.accountUuid, s.accountUuid)) return false;
  if (differs(c.organizationUuid, s.organizationUuid)) return false;
  return c.expiresAt! > s.expiresAt!;
}

/** Write next to the target and rename, so readers never see half a file. */
function writeLoginAtomic(file: string, login: LoginFile): void {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(login), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Copy a group's plain credentials file over the shared login it came from,
 * if it holds a better sign-in. The group may have switched org since the file
 * was written, so the account ids pick the login, not the group's setting.
 * Returns the org that was updated.
 */
function adoptIfBetter(file: string): string | null {
  const candidate = readLogin(file);
  const orgs = loggedInOrgs();
  for (const org of orgs) {
    const current = readLogin(designLoginFile(org));
    const c = candidate?.claudeAiOauth;
    const s = current?.claudeAiOauth;
    // With several logins, "not different" isn't enough to tell them apart.
    const sameIds =
      !!c?.organizationUuid && c.organizationUuid === s?.organizationUuid;
    if (orgs.length > 1 && !sameIds) continue;
    if (!isBetterLogin(candidate, current)) continue;
    writeLoginAtomic(designLoginFile(org), candidate!);
    return org;
  }
  return null;
}

/**
 * Move the single login made before there was one per org to the default
 * org's folder.
 */
export function migrateDesignLogin(): void {
  const legacy = path.join(DESIGN_LOGIN_DIR, CREDENTIALS);
  if (!fs.existsSync(legacy) || hasDesignLogin(DEFAULT_ORG_NAME)) return;
  fs.mkdirSync(designLoginDir(DEFAULT_ORG_NAME), {
    recursive: true,
    mode: 0o700,
  });
  fs.renameSync(legacy, designLoginFile(DEFAULT_ORG_NAME));
  logger.info(
    { org: DEFAULT_ORG_NAME },
    'Design login: moved the shared login to the default org',
  );
}

/**
 * Point the group's Claude config at its org's login (enabled) or remove it
 * (disabled). Returns the mount the container needs, or null when it gets no
 * login.
 */
export function prepareDesignLogin(
  groupSessionsDir: string,
  enabled: boolean,
  org: string | undefined,
): { hostPath: string; containerPath: string; readonly: boolean } | null {
  const link = path.join(groupSessionsDir, CREDENTIALS);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(link);
  } catch {
    stat = undefined;
  }

  if (stat?.isFile()) {
    // A renewal wrote a plain file over the link. Keep it only if it's a
    // real, later sign-in; an emptied one is dropped.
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
    fs.rmSync(link, { force: true });
    stat = undefined;
  }

  if (!enabled || !org || !hasDesignLogin(org)) {
    if (stat) fs.rmSync(link, { force: true });
    if (enabled) {
      logger.warn(
        { org },
        'design is on but this org has no design login — run `npm run design-login -- <org>`',
      );
    }
    return null;
  }

  if (!stat || fs.readlinkSync(link) !== CONTAINER_LOGIN_FILE) {
    fs.rmSync(link, { force: true });
    fs.symlinkSync(CONTAINER_LOGIN_FILE, link);
  }
  return {
    hostPath: designLoginDir(org),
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
    const file = path.join(SESSIONS_DIR, group, '.claude', CREDENTIALS);
    try {
      if (!fs.lstatSync(file).isFile()) continue;
      const org = adoptIfBetter(file);
      if (org) {
        logger.info(
          { group, org },
          'Design login: adopted a renewal from a chat',
        );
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
 * Renew an org's shared login if it expires within RENEW_MARGIN_MS. Returns true
 * when it wrote a new token. Never empties the file: on failure the stored
 * login is left as it was.
 */
export async function renewDesignLoginIfDue(
  org: string,
  now = Date.now(),
): Promise<boolean> {
  const file = designLoginFile(org);
  const current = readLogin(file);
  if (!isUsableLogin(current)) return false;
  const o = current!.claudeAiOauth!;
  if (o.expiresAt! - now > RENEW_MARGIN_MS) return false;

  const data = await requestRenewal(o);
  if (!data.access_token || !data.expires_in) {
    throw new Error('token refresh response missing access_token/expires_in');
  }

  // Compare-and-swap: if a container renewed while our request was in
  // flight, the file's refresh token changed and theirs is the one of record.
  const latest = readLogin(file);
  if (!latest || latest.claudeAiOauth?.refreshToken !== o.refreshToken) {
    logger.info('Design login: renewed elsewhere mid-flight; keeping that one');
    return false;
  }

  const at = Date.now();
  writeLoginAtomic(file, {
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
    { org, expiresAt: new Date(at + data.expires_in * 1000).toISOString() },
    'Design login: renewed',
  );
  return true;
}

let keeperRunning = false;

async function keepDesignLogins(): Promise<void> {
  if (keeperRunning) return;
  keeperRunning = true;
  try {
    adoptRenewedLogins();
    for (const org of loggedInOrgs()) {
      try {
        await renewDesignLoginIfDue(org);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.warn(
          { org, err: message },
          /invalid_grant/.test(message)
            ? 'Design login: refresh token rejected — run `npm run design-login -- <org>` in the nanoclaw folder'
            : 'Design login: renewal failed, will retry',
        );
      }
    }
  } finally {
    keeperRunning = false;
  }
}

/** Keep the shared design logins fresh for as long as the host runs. */
export function startDesignLoginKeeper(): void {
  migrateDesignLogin();
  void keepDesignLogins();
  setInterval(() => void keepDesignLogins(), KEEPER_INTERVAL_MS).unref();
}
