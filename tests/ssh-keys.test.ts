import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-'));
const home = path.join(tmp, 'home');
const sshDir = path.join(home, '.ssh');
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(sshDir, { recursive: true });

const KEY = (kind: string) =>
  `-----BEGIN ${kind}PRIVATE KEY-----\nabc\n-----END ${kind}PRIVATE KEY-----\n`;
fs.writeFileSync(path.join(sshDir, 'eh_db'), KEY('OPENSSH '), { mode: 0o600 });
fs.writeFileSync(path.join(sshDir, 'eh_db.pub'), 'ssh-ed25519 AAAA eh');
fs.writeFileSync(path.join(sshDir, 'aws.pem'), KEY('RSA '));
fs.writeFileSync(
  path.join(sshDir, 'config'),
  'Host eh-db\n  UseKeychain yes\n',
);
fs.writeFileSync(path.join(sshDir, 'known_hosts'), 'host-known\n');
fs.writeFileSync(path.join(sshDir, 'authorized_keys'), KEY('OPENSSH '));
fs.writeFileSync(path.join(sshDir, 'notes.txt'), 'not a key');
fs.mkdirSync(path.join(sshDir, 'agent'));

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config.js')>()),
  DATA_DIR: dataDir,
}));

const ssh = await import('../src/ssh-keys.js');
type RegisteredGroup = import('../src/types.js').RegisteredGroup;

const realHome = process.env.HOME;
beforeEach(() => {
  process.env.HOME = home;
  fs.rmSync(dataDir, { recursive: true, force: true });
});
afterAll(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const group = (sshCfg?: { enabled?: boolean; keys?: string[] }) =>
  ({
    name: 'G',
    folder: 'g',
    trigger: '@Andy',
    added_at: '',
    containerConfig: sshCfg ? { ssh: sshCfg } : {},
  }) as RegisteredGroup;

describe('listAvailableKeys', () => {
  it('lists private keys only — not .pub, config, known_hosts, authorized_keys or other files', () => {
    expect(ssh.listAvailableKeys()).toEqual(['aws.pem', 'eh_db']);
  });
});

describe('addKeys / removeKeys', () => {
  it('rejects names that are not keys in ~/.ssh', () => {
    const r = ssh.addKeys(group(), 'eh_db config ../x');
    expect(r.ok).toBe(false);
    expect(r.message).toContain('config, ../x');
  });

  it('adds, skips duplicates, and removes', () => {
    const a = ssh.addKeys(group(), 'eh_db');
    expect(a.updated?.containerConfig?.ssh).toEqual({ keys: ['eh_db'] });
    expect(a.message).toContain('/ssh on');

    const b = ssh.addKeys(a.updated!, 'eh_db, aws.pem');
    expect(b.updated?.containerConfig?.ssh?.keys).toEqual(['eh_db', 'aws.pem']);

    const c = ssh.removeKeys(b.updated!, 'eh_db aws.pem');
    expect(c.updated?.containerConfig).not.toHaveProperty('ssh');
  });
});

describe('prepareSshDir', () => {
  const dir = () => path.join(dataDir, 'sessions', 'g', 'ssh');

  it('mounts nothing when off, or on with no keys', () => {
    expect(
      ssh.prepareSshDir(group({ enabled: false, keys: ['eh_db'] })),
    ).toBeNull();
    expect(ssh.prepareSshDir(group({ enabled: true }))).toBeNull();
  });

  it('copies only the added keys with 600, seeds known_hosts, writes config', () => {
    const out = ssh.prepareSshDir(
      group({ enabled: true, keys: ['eh_db', 'gone'] }),
    );
    expect(out?.keys).toEqual(['eh_db']);
    expect(fs.readdirSync(dir()).sort()).toEqual([
      'config',
      'eh_db',
      'eh_db.pub',
      'host_config',
      'known_hosts',
    ]);
    expect(fs.statSync(path.join(dir(), 'eh_db')).mode & 0o777).toBe(0o600);
    const config = fs.readFileSync(path.join(dir(), 'config'), 'utf-8');
    expect(config).toContain('IgnoreUnknown UseKeychain');
    expect(config).toContain('Include ~/.ssh/host_config');
    expect(config).toContain('IdentityFile ~/.ssh/eh_db');
    expect(config).not.toContain('aws.pem');
  });

  it('turning off deletes key copies but keeps the chat’s known_hosts', () => {
    ssh.prepareSshDir(group({ enabled: true, keys: ['eh_db'] }));
    fs.appendFileSync(path.join(dir(), 'known_hosts'), 'learned\n');
    expect(
      ssh.prepareSshDir(group({ enabled: false, keys: ['eh_db'] })),
    ).toBeNull();
    expect(fs.readdirSync(dir())).toEqual(['known_hosts']);
    expect(fs.readFileSync(path.join(dir(), 'known_hosts'), 'utf-8')).toBe(
      'host-known\nlearned\n',
    );
  });
});
