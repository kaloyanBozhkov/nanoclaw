import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'design-login-'));

vi.mock('../src/config.js', () => ({ DATA_DIR: tmp }));

const {
  DESIGN_LOGIN_DIR,
  DESIGN_LOGIN_FILE,
  RENEW_MARGIN_MS,
  adoptRenewedLogins,
  isBetterLogin,
  prepareDesignLogin,
  renewDesignLoginIfDue,
} = await import('../src/design-login.js');

const HOUR = 60 * 60_000;

function login(over: Record<string, unknown> = {}) {
  return {
    claudeAiOauth: {
      accessToken: 'access-a',
      refreshToken: 'refresh-a',
      expiresAt: Date.now() + 8 * HOUR,
      scopes: ['user:inference'],
      accountUuid: 'acct-1',
      ...over,
    },
  };
}

/** What Claude Code leaves behind after a failed renewal. */
const emptied = login({ accessToken: '', refreshToken: '', expiresAt: 0 });

function writeShared(value: unknown) {
  fs.mkdirSync(DESIGN_LOGIN_DIR, { recursive: true });
  fs.writeFileSync(DESIGN_LOGIN_FILE, JSON.stringify(value));
}

function readShared() {
  return JSON.parse(fs.readFileSync(DESIGN_LOGIN_FILE, 'utf-8'));
}

function groupDir(name: string) {
  const dir = path.join(tmp, 'sessions', name, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

beforeEach(() => {
  fs.rmSync(path.join(tmp, 'claude-login'), { recursive: true, force: true });
  fs.rmSync(path.join(tmp, 'sessions'), { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isBetterLogin', () => {
  it('rejects an emptied login', () => {
    expect(isBetterLogin(emptied, login())).toBe(false);
  });

  it('rejects an older, expired or equal login', () => {
    const current = login();
    expect(isBetterLogin(login({ expiresAt: 1 }), current)).toBe(false);
    expect(isBetterLogin(login({ expiresAt: 1 }), emptied)).toBe(false);
    expect(isBetterLogin(current, current)).toBe(false);
  });

  it('rejects a login for another account', () => {
    const later = login({
      accountUuid: 'acct-2',
      expiresAt: Date.now() + 9 * HOUR,
    });
    expect(isBetterLogin(later, login())).toBe(false);
  });

  it('accepts a later login, or any usable one over an emptied file', () => {
    expect(
      isBetterLogin(login({ expiresAt: Date.now() + 9 * HOUR }), login()),
    ).toBe(true);
    expect(isBetterLogin(login(), emptied)).toBe(true);
  });
});

describe('prepareDesignLogin', () => {
  it('drops an emptied plain file instead of copying it over the shared login', () => {
    const shared = login();
    writeShared(shared);
    const dir = groupDir('hivefam');
    fs.writeFileSync(
      path.join(dir, '.credentials.json'),
      JSON.stringify(emptied),
    );

    const mount = prepareDesignLogin(dir, true);

    expect(mount).not.toBeNull();
    expect(readShared()).toEqual(shared);
    expect(
      fs.lstatSync(path.join(dir, '.credentials.json')).isSymbolicLink(),
    ).toBe(true);
  });

  it('keeps a later renewal from a plain file', () => {
    writeShared(login());
    const renewed = login({
      accessToken: 'access-b',
      refreshToken: 'refresh-b',
      expiresAt: Date.now() + 9 * HOUR,
    });
    const dir = groupDir('linkbase');
    fs.writeFileSync(
      path.join(dir, '.credentials.json'),
      JSON.stringify(renewed),
    );

    prepareDesignLogin(dir, true);

    expect(readShared()).toEqual(renewed);
  });
});

describe('adoptRenewedLogins', () => {
  it('adopts the best usable plain file and ignores emptied ones', () => {
    writeShared(login());
    const renewed = login({
      refreshToken: 'refresh-b',
      expiresAt: Date.now() + 9 * HOUR,
    });
    fs.writeFileSync(
      path.join(groupDir('linkbase'), '.credentials.json'),
      JSON.stringify(renewed),
    );
    fs.writeFileSync(
      path.join(groupDir('hivefam'), '.credentials.json'),
      JSON.stringify(emptied),
    );

    adoptRenewedLogins();

    expect(readShared()).toEqual(renewed);
  });
});

describe('renewDesignLoginIfDue', () => {
  it('does nothing while the token has more than the margin left', async () => {
    writeShared(login({ expiresAt: Date.now() + RENEW_MARGIN_MS + HOUR }));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(await renewDesignLoginIfDue()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renews a token near expiry and keeps the other fields', async () => {
    writeShared(login({ expiresAt: Date.now() + 10 * 60_000 }));
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: 'access-new',
              refresh_token: 'refresh-new',
              expires_in: 8 * 3600,
            }),
            { status: 200 },
          ),
      ),
    );

    expect(await renewDesignLoginIfDue()).toBe(true);
    const o = readShared().claudeAiOauth;
    expect(o.accessToken).toBe('access-new');
    expect(o.refreshToken).toBe('refresh-new');
    expect(o.expiresAt).toBeGreaterThan(Date.now() + 7 * HOUR);
    expect(o.accountUuid).toBe('acct-1');
    expect(fs.statSync(DESIGN_LOGIN_FILE).mode & 0o777).toBe(0o600);
  });

  it('leaves the stored login untouched when the renewal fails', async () => {
    const shared = login({ expiresAt: Date.now() + 10 * 60_000 });
    writeShared(shared);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'invalid_grant' }), {
            status: 400,
          }),
      ),
    );

    await expect(renewDesignLoginIfDue()).rejects.toThrow(/invalid_grant/);
    expect(readShared()).toEqual(shared);
  });

  it('keeps a renewal that landed while its own request was in flight', async () => {
    writeShared(login({ expiresAt: Date.now() + 10 * 60_000 }));
    const theirs = login({
      refreshToken: 'refresh-theirs',
      expiresAt: Date.now() + 8 * HOUR,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        writeShared(theirs);
        return new Response(
          JSON.stringify({ access_token: 'x', expires_in: 3600 }),
          { status: 200 },
        );
      }),
    );

    expect(await renewDesignLoginIfDue()).toBe(false);
    expect(readShared()).toEqual(theirs);
  });
});
