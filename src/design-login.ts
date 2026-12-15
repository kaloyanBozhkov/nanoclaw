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
 * symlink to it, so a token renewed in one container is what the next one
 * reads. If Claude Code ever replaces the symlink with a plain file when it
 * renews, the next container start copies that newer file back to the shared
 * login and restores the link.
 *
 * Trade-off: the token is readable inside these containers. Keep design on only
 * for chats that need it.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { logger } from './logger.js';

export const DESIGN_LOGIN_DIR = path.join(DATA_DIR, 'claude-login');
export const DESIGN_LOGIN_FILE = path.join(
  DESIGN_LOGIN_DIR,
  '.credentials.json',
);
export const CONTAINER_LOGIN_DIR = '/home/node/.claude-login';
const CONTAINER_LOGIN_FILE = `${CONTAINER_LOGIN_DIR}/.credentials.json`;

export function hasDesignLogin(): boolean {
  return fs.existsSync(DESIGN_LOGIN_FILE);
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
    // A renewal wrote a plain file over the link. Keep it if it's newer.
    try {
      if (
        hasDesignLogin() &&
        stat.mtimeMs > fs.statSync(DESIGN_LOGIN_FILE).mtimeMs
      ) {
        fs.copyFileSync(link, DESIGN_LOGIN_FILE);
        fs.chmodSync(DESIGN_LOGIN_FILE, 0o600);
        logger.info({ link }, 'Design login: kept a renewed sign-in');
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
