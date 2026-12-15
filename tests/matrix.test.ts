import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock,
} from 'vitest';

const tmpRoot = vi.hoisted(() => ({ dir: '' }));

vi.mock('../src/channels/registry.js', () => ({ registerChannel: vi.fn() }));
vi.mock('../src/env.js', () => ({ readEnvFile: vi.fn(() => ({})) }));
vi.mock('../src/config.js', () => ({
  ASSISTANT_NAME: 'Andy',
  TRIGGER_PATTERN: /^@Andy\b/i,
  get DATA_DIR() {
    return tmpRoot.dir;
  },
  get GROUPS_DIR() {
    return tmpRoot.dir;
  },
  isOwnerSender: (sender: string, isFromMe: boolean) =>
    isFromMe || sender === '@owner:test',
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const project = vi.hoisted(() => ({
  remote: null as string | null,
  setUp: null as unknown as Mock<(...args: unknown[]) => Promise<string>>,
}));
vi.mock('../src/project-setup.js', async () => {
  const { vi } = await import('vitest');
  project.setUp = vi.fn(async () => 'https://github.com/me/side-project');
  return {
    projectSlug: (name: string) =>
      name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    projectMount: (slug: string) => ({
      hostPath: `~/Documents/koko/${slug}`,
      containerPath: slug,
      readonly: false,
    }),
    ensureProjectDir: (slug: string) => ({
      dir: `/koko/${slug}`,
      existed: false,
    }),
    gitRemote: async () => project.remote,
    setUpGitHubRepo: (...args: unknown[]) => project.setUp(...args),
  };
});
const vision = vi.hoisted(() => ({
  result: 'resized' as 'resized' | 'same' | 'none',
}));
vi.mock('../src/image-prep.js', () => ({
  prepareForVision: (src: string) =>
    vision.result === 'resized'
      ? src.replace(/\.[^.]+$/, '.vision.jpg')
      : vision.result === 'same'
        ? src
        : null,
}));
const hostRun = vi.hoisted(() => ({
  matches: [] as { dir: string; label: string; command: string }[],
  started: [] as Record<string, any>[],
  stopped: [] as Record<string, any>[],
}));
vi.mock('../src/host-run.js', () => ({
  activeRuns: () => [],
  findScript: () => hostRun.matches,
  formatDuration: () => '1s',
  isValidScriptName: (n: string) => /^[\w:.-]+$/.test(n),
  listScripts: () =>
    new Map([
      ['linkbase', ['build', 'dev']],
      ['linkbase/backend', ['dev', 'deploy:vps']],
    ]),
  packageManagerFor: () => 'pnpm',
  parseRunInput: (s: string) => {
    if ((s.match(/"/g) ?? []).length % 2) return { error: 'Unclosed " quote.' };
    const parts = s.match(/"[^"]*"|\S+/g) ?? [];
    const [script = '', ...args] = parts.map((p) => p.replace(/^"|"$/g, ''));
    if (args[0] === '--') args.shift();
    return { script, args };
  },
  runArgv: (pm: string, script: string, args: string[]) => [
    pm,
    'run',
    script,
    ...args,
  ],
  displayCommand: (argv: string[]) => argv.join(' '),
  projectRoots: () => ['/koko/linkbase'],
  startRun: (o: Record<string, any>) => {
    const run = {
      id: hostRun.started.length + 1,
      done: false,
      tail: ['booting'],
      ...o,
    };
    hostRun.started.push(run);
    return run;
  },
  stopRun: (r: Record<string, any>) => hostRun.stopped.push(r),
  urlsIn: (l: string) => l.match(/https?:\/\/\S+/g) ?? [],
}));
vi.mock('../src/transcribe.js', () => ({
  transcribeVoice: vi.fn(() => 'hello there'),
}));

import {
  MatrixChannel,
  MatrixChannelOpts,
  MAX_MEDIA_BYTES,
  outboundKindFor,
  renderMarkdown,
  safeFilename,
  stripReplyFallback,
} from '../src/channels/matrix.js';
import type {
  MatrixEvent,
  SyncResponse,
} from '../src/channels/matrix-client.js';

const BOT = '@bot:test';
const ROOM = '!room:test';
const JID = `mx:${ROOM}`;

function fakeClient() {
  return {
    whoami: vi.fn().mockResolvedValue({ user_id: BOT }),
    setDisplayName: vi.fn().mockResolvedValue({}),
    // After the first call the long-poll just waits for abort, like fetch —
    // tests drive processSync directly.
    sync: vi
      .fn()
      .mockResolvedValueOnce({ next_batch: 's1', rooms: {} })
      .mockImplementation(
        (_params: unknown, signal?: AbortSignal) =>
          new Promise((_, reject) =>
            signal?.addEventListener('abort', () =>
              reject(new Error('aborted')),
            ),
          ),
      ),
    sendEvent: vi.fn().mockResolvedValue({ event_id: '$sent' }),
    setTyping: vi.fn().mockResolvedValue({}),
    joinRoom: vi.fn().mockResolvedValue({ room_id: ROOM }),
    leaveRoom: vi.fn().mockResolvedValue({}),
    createRoom: vi.fn().mockResolvedValue({ room_id: '!new:test' }),
    getStateEvent: vi.fn().mockResolvedValue({ name: 'Project room' }),
    upload: vi.fn().mockResolvedValue('mxc://test/abc'),
    download: vi.fn().mockResolvedValue(Buffer.from('bytes')),
  };
}

function makeOpts(registered = true) {
  const opts = {
    onMessage: vi.fn(),
    onChatMetadata: vi.fn(),
    onResetSession: vi.fn(() => undefined),
    onPreviewReset: vi.fn(() => ({
      empty: false,
      files: 3,
      bytes: 2048,
      targets: [
        { kind: 'cache', label: 'Cache', paths: [], files: 1, entries: [] },
      ],
    })),
    registerGroup: vi.fn(),
    listRunningAgents: vi.fn(() => [] as unknown[]),
    restartService: vi.fn(),
    registeredGroups: vi.fn(() =>
      registered
        ? {
            [JID]: {
              name: 'Project',
              folder: 'project',
              trigger: '@Andy',
              added_at: '',
            },
          }
        : {},
    ),
  };
  return opts as unknown as MatrixChannelOpts & typeof opts;
}

let n = 0;
function msg(
  content: Record<string, unknown>,
  sender = '@owner:test',
): MatrixEvent {
  return {
    type: 'm.room.message',
    event_id: `$e${++n}`,
    sender,
    origin_server_ts: 1_700_000_000_000,
    content,
  };
}

function syncOf(events: MatrixEvent[]): SyncResponse {
  return {
    next_batch: 'sX',
    rooms: { join: { [ROOM]: { timeline: { events } } } },
  };
}

function sentBodies(client: ReturnType<typeof fakeClient>): string[] {
  return client.sendEvent.mock.calls
    .filter((c) => c[1] === 'm.room.message')
    .map((c) => c[2].body as string);
}

describe('helpers', () => {
  it('renders Markdown and keeps literal tags as text', () => {
    expect(renderMarkdown('**hi** <b>x</b>')).toBe(
      '<p><strong>hi</strong> &lt;b&gt;x&lt;/b&gt;</p>',
    );
  });

  it('strips a reply fallback quote', () => {
    expect(stripReplyFallback('> <@a:test> earlier\n> more\n\nmy answer')).toBe(
      'my answer',
    );
    expect(stripReplyFallback('no quote')).toBe('no quote');
  });

  it('picks msgtypes by extension', () => {
    expect(outboundKindFor('a.PNG')).toBe('m.image');
    expect(outboundKindFor('a.mp4')).toBe('m.video');
    expect(outboundKindFor('a.ogg')).toBe('voice');
    expect(outboundKindFor('a.svg')).toBe('m.file');
  });

  it('keeps filenames inside the target folder', () => {
    expect(safeFilename('../../etc/passwd')).toBe('passwd');
    expect(safeFilename('weird/na$me?.pdf')).toBe('na_me_.pdf');
    expect(safeFilename('')).toBe('file');
  });
});

describe('MatrixChannel', () => {
  let client: ReturnType<typeof fakeClient>;
  let opts: ReturnType<typeof makeOpts>;
  let ch: MatrixChannel;

  beforeEach(async () => {
    tmpRoot.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mx-test-'));
    client = fakeClient();
    opts = makeOpts();
    ch = new MatrixChannel(
      client as any,
      opts,
      path.join(tmpRoot.dir, 'sync.json'),
    );
    await ch.connect();
  });

  afterEach(async () => {
    await ch.disconnect();
    fs.rmSync(tmpRoot.dir, { recursive: true, force: true });
  });

  describe('connect', () => {
    it('takes a sync position without replaying history on first run', () => {
      expect(client.sync).toHaveBeenCalledWith(
        expect.objectContaining({ timeout: 0 }),
      );
      const saved = JSON.parse(
        fs.readFileSync(path.join(tmpRoot.dir, 'sync.json'), 'utf-8'),
      );
      expect(saved.since).toBe('s1');
      expect(ch.isConnected()).toBe(true);
    });

    it('resumes from the saved position on restart', async () => {
      const again = fakeClient();
      const ch2 = new MatrixChannel(
        again as any,
        opts,
        path.join(tmpRoot.dir, 'sync.json'),
      );
      await ch2.connect();
      expect(again.sync).toHaveBeenCalledWith(
        expect.objectContaining({ since: 's1' }),
        expect.anything(),
      );
      await ch2.disconnect();
    });
  });

  describe('invites', () => {
    const invite = (sender: string): SyncResponse => ({
      next_batch: 'sX',
      rooms: {
        invite: {
          [ROOM]: {
            invite_state: {
              events: [
                {
                  type: 'm.room.member',
                  state_key: BOT,
                  sender,
                  event_id: '$i',
                  origin_server_ts: 0,
                  content: { membership: 'invite' },
                },
              ],
            },
          },
        },
      },
    });

    it('joins when the owner invites', async () => {
      await ch.processSync(invite('@owner:test'), { deliver: true });
      expect(client.joinRoom).toHaveBeenCalledWith(ROOM);
    });

    it('declines anyone else', async () => {
      await ch.processSync(invite('@stranger:test'), { deliver: true });
      expect(client.joinRoom).not.toHaveBeenCalled();
      expect(client.leaveRoom).toHaveBeenCalledWith(ROOM);
    });
  });

  describe('inbound messages', () => {
    it('delivers text for a registered room', async () => {
      await ch.processSync(syncOf([msg({ msgtype: 'm.text', body: 'hi' })]), {
        deliver: true,
      });
      expect(opts.onChatMetadata).toHaveBeenCalledWith(
        JID,
        expect.any(String),
        'Project room',
        'matrix',
        true,
      );
      expect(opts.onMessage).toHaveBeenCalledWith(
        JID,
        expect.objectContaining({
          chat_jid: JID,
          sender: '@owner:test',
          sender_name: 'owner',
          content: 'hi',
          is_from_me: false,
        }),
      );
    });

    it('uses member display names from room state', async () => {
      await ch.processSync(
        {
          next_batch: 'sX',
          rooms: {
            join: {
              [ROOM]: {
                state: {
                  events: [
                    {
                      type: 'm.room.member',
                      state_key: '@owner:test',
                      sender: '@owner:test',
                      event_id: '$m',
                      origin_server_ts: 0,
                      content: { membership: 'join', displayname: 'Koko' },
                    },
                  ],
                },
                timeline: { events: [msg({ msgtype: 'm.text', body: 'hi' })] },
              },
            },
          },
        },
        { deliver: true },
      );
      expect(opts.onMessage.mock.calls[0][1].sender_name).toBe('Koko');
    });

    it('ignores its own messages, edits and redactions', async () => {
      await ch.processSync(
        syncOf([
          msg({ msgtype: 'm.text', body: 'echo' }, BOT),
          msg({
            msgtype: 'm.text',
            body: '* fixed',
            'm.relates_to': { rel_type: 'm.replace', event_id: '$x' },
          }),
          msg({}),
        ]),
        { deliver: true },
      );
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('does not deliver during the initial catch-up sync', async () => {
      await ch.processSync(syncOf([msg({ msgtype: 'm.text', body: 'old' })]), {
        deliver: false,
      });
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('only emits metadata for unregistered rooms', async () => {
      opts.registeredGroups.mockReturnValue({});
      await ch.processSync(syncOf([msg({ msgtype: 'm.text', body: 'hi' })]), {
        deliver: true,
      });
      expect(opts.onChatMetadata).toHaveBeenCalled();
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('turns a mention of the bot into the trigger', async () => {
      await ch.processSync(
        syncOf([
          msg({
            msgtype: 'm.text',
            body: 'Andy can you check',
            'm.mentions': { user_ids: [BOT] },
          }),
        ]),
        { deliver: true },
      );
      expect(opts.onMessage.mock.calls[0][1].content).toBe(
        '@Andy Andy can you check',
      );
    });

    it('strips reply fallbacks before delivering', async () => {
      await ch.processSync(
        syncOf([msg({ msgtype: 'm.text', body: '> <@x:test> q\n\nanswer' })]),
        { deliver: true },
      );
      expect(opts.onMessage.mock.calls[0][1].content).toBe('answer');
    });

    it('downloads images into the group folder with the caption', async () => {
      await ch.processSync(
        syncOf([
          msg({
            msgtype: 'm.image',
            body: 'look',
            filename: 'pic.png',
            url: 'mxc://test/img',
            info: { mimetype: 'image/png' },
          }),
        ]),
        { deliver: true },
      );
      const delivered = opts.onMessage.mock.calls[0][1];
      expect(delivered.content).toMatch(
        /^\[Photo \(full resolution: \/workspace\/group\/images\/\d+-pic\.png\)\] look$/,
      );
      expect(delivered.images[0]).toMatch(
        /project\/images\/\d+-pic\.vision\.jpg$/,
      );
      const saved = fs.readdirSync(path.join(tmpRoot.dir, 'project', 'images'));
      expect(saved).toHaveLength(1);
      expect(
        fs.readFileSync(
          path.join(tmpRoot.dir, 'project', 'images', saved[0]),
          'utf-8',
        ),
      ).toBe('bytes');
    });

    it('passes a small photo through and flags one it cannot show', async () => {
      const send = (body: string) =>
        ch.processSync(
          syncOf([
            msg({
              msgtype: 'm.image',
              body,
              filename: 'pic.png',
              url: 'mxc://test/img',
              info: { mimetype: 'image/png' },
            }),
          ]),
          { deliver: true },
        );
      vision.result = 'same';
      await send('small');
      expect(opts.onMessage.mock.calls[0][1].content).toBe('[Photo] small');
      expect(opts.onMessage.mock.calls[0][1].images[0]).toMatch(/pic\.png$/);

      vision.result = 'none';
      await send('heic');
      const second = opts.onMessage.mock.calls[1][1];
      expect(second.content).toContain("couldn't be shown");
      expect(second.images).toBeUndefined();
      vision.result = 'resized';
    });

    it('transcribes voice notes', async () => {
      await ch.processSync(
        syncOf([
          msg({
            msgtype: 'm.audio',
            body: 'Voice message',
            url: 'mxc://test/voice',
            'org.matrix.msc3245.voice': {},
          }),
        ]),
        { deliver: true },
      );
      expect(opts.onMessage.mock.calls[0][1].content).toBe(
        '[Voice: hello there]',
      );
    });

    it('saves files and tells the agent the container path', async () => {
      await ch.processSync(
        syncOf([
          msg({
            msgtype: 'm.file',
            body: 'spec.pdf',
            url: 'mxc://test/f',
            info: { size: 5 },
          }),
        ]),
        { deliver: true },
      );
      expect(opts.onMessage.mock.calls[0][1].content).toMatch(
        /^\[Document: spec\.pdf — saved to \/workspace\/group\/files\/\d+-spec\.pdf\]$/,
      );
    });

    it('skips downloading files over the size limit', async () => {
      await ch.processSync(
        syncOf([
          msg({
            msgtype: 'm.video',
            body: 'big.mp4',
            url: 'mxc://test/v',
            info: { size: MAX_MEDIA_BYTES + 1 },
          }),
        ]),
        { deliver: true },
      );
      expect(client.download).not.toHaveBeenCalled();
      expect(opts.onMessage.mock.calls[0][1].content).toMatch(/too large/);
    });
  });

  describe('commands', () => {
    const say = (body: string, sender = '@owner:test') =>
      ch.processSync(syncOf([msg({ msgtype: 'm.text', body }, sender)]), {
        deliver: true,
      });

    it('answers /chatid and /ping without forwarding them', async () => {
      await say('/chatid');
      await say('/ping');
      expect(sentBodies(client)[0]).toContain(`\`${JID}\``);
      expect(sentBodies(client)[1]).toBe('Andy is online.');
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    it('passes other slash commands through to the core', async () => {
      await say('/model opus');
      expect(opts.onMessage.mock.calls[0][1].content).toBe('/model opus');
    });

    it('/new asks first and clears only after yes', async () => {
      await say('/new');
      expect(opts.onResetSession).not.toHaveBeenCalled();
      expect(sentBodies(client)[0]).toContain('*keep*');
      await say('yes');
      expect(opts.onResetSession).toHaveBeenCalledWith('project', 'all');
      expect(opts.onMessage).not.toHaveBeenCalled();
    });

    const react = (key: string, sender = '@owner:test', onEvent = '$sent') =>
      ch.processSync(
        syncOf([
          {
            type: 'm.reaction',
            event_id: `$r${++n}`,
            sender,
            origin_server_ts: 1,
            content: {
              'm.relates_to': {
                rel_type: 'm.annotation',
                event_id: onEvent,
                key,
              },
            },
          },
        ]),
        { deliver: true },
      );

    it('/new seeds a reaction per choice on its prompt', async () => {
      await say('/new');
      const seeded = client.sendEvent.mock.calls
        .filter((c) => c[1] === 'm.reaction')
        .map((c) => c[2]['m.relates_to']);
      expect(seeded.map((r) => r.key)).toEqual(['✅', '♻️', '❌', '📄']);
      expect(seeded.every((r) => r.event_id === '$sent')).toBe(true);
    });

    it('/new is answered by tapping a reaction', async () => {
      await say('/new');
      await react('♻'); // no variation selector, as some clients send it
      expect(opts.onResetSession).toHaveBeenCalledWith('project', 'session');
    });

    it('ignores reactions from others or on other messages', async () => {
      await say('/new');
      await react('✅', '@other:test');
      await react('✅', '@owner:test', '$somethingElse');
      expect(opts.onResetSession).not.toHaveBeenCalled();
      await react('❌');
      expect(sentBodies(client).at(-1)).toContain('nothing was deleted');
    });

    it('a tap action runs once, for the owner and its own emoji only', async () => {
      const onTap = vi.fn().mockResolvedValue(undefined);
      expect(await ch.sendTapAction(JID, 'Waiting', '🔄', onTap)).toBe(true);
      const seeded = client.sendEvent.mock.calls
        .filter((c) => c[1] === 'm.reaction')
        .map((c) => c[2]['m.relates_to'].key);
      expect(seeded).toEqual(['🔄']);

      await react('🔄', '@other:test');
      await react('✅');
      await react('🔄', '@owner:test', '$somethingElse');
      expect(onTap).not.toHaveBeenCalled();

      await react('🔄');
      await react('🔄');
      expect(onTap).toHaveBeenCalledTimes(1);
    });

    it('/new keep clears the session but not caches', async () => {
      await say('/new');
      await say('keep');
      expect(opts.onResetSession).toHaveBeenCalledWith('project', 'session');
      expect(sentBodies(client).at(-1)).toContain('Caches kept.');
    });

    it('/new cancel deletes nothing', async () => {
      await say('/new');
      await say('cancel');
      expect(opts.onResetSession).not.toHaveBeenCalled();
      expect(sentBodies(client).at(-1)).toContain('nothing was deleted');
    });

    it('only the asker can answer /new', async () => {
      await say('/new');
      await say('yes', '@other:test');
      expect(opts.onResetSession).not.toHaveBeenCalled();
      expect(opts.onMessage).toHaveBeenCalled(); // just a normal message
    });

    it('/setup-project is owner-only and invites the asker', async () => {
      await say('/setup-project Side project', '@other:test');
      expect(client.createRoom).not.toHaveBeenCalled();
      await say('/setup-project Side project');
      expect(client.createRoom).toHaveBeenCalledWith('Side project', [
        '@owner:test',
      ]);
      expect(sentBodies(client).join('\n')).toContain('mx:!new:test');
    });

    it('/setup-project registers the room as a project with its folder mounted', async () => {
      await say('/setup-project Side project');
      expect(opts.registerGroup).toHaveBeenCalledWith(
        'mx:!new:test',
        expect.objectContaining({
          name: 'Side project',
          folder: 'side-project',
          requiresTrigger: false,
          containerConfig: {
            additionalMounts: [
              {
                hostPath: '~/Documents/koko/side-project',
                containerPath: 'side-project',
                readonly: false,
              },
            ],
          },
        }),
      );
    });

    it('/setup-project refuses a folder that is already registered', async () => {
      await say('/setup-project Project');
      expect(client.createRoom).not.toHaveBeenCalled();
      expect(opts.registerGroup).not.toHaveBeenCalled();
      expect(sentBodies(client).at(-1)).toContain('already exists');
    });

    describe('/run', () => {
      const backend = {
        dir: '/koko/linkbase/backend',
        label: 'linkbase/backend',
        command: 'tsx watch',
      };
      const app = {
        dir: '/koko/linkbase/linkbase',
        label: 'linkbase/linkbase',
        command: 'expo start',
      };
      beforeEach(() => {
        hostRun.matches = [];
        hostRun.started = [];
        hostRun.stopped = [];
      });

      const seededKeys = () =>
        client.sendEvent.mock.calls
          .filter((c) => c[1] === 'm.reaction')
          .map((c) => c[2]['m.relates_to'].key);

      it('seeds ❌ and 📄 on the start message; ❌ stops that run', async () => {
        hostRun.matches = [backend];
        await say('/run dev:remote');
        expect(sentBodies(client).at(-1)).toContain(
          '▶️ Running `dev:remote` (#1)',
        );
        expect(seededKeys()).toEqual(['❌', '📄']);

        await react('❌');
        expect(hostRun.stopped).toEqual([hostRun.started[0]]);
        expect(sentBodies(client).at(-1)).toContain(
          'Stopping `dev:remote` (#1)',
        );
      });

      it('📄 posts the logs, again with ❌ and 📄', async () => {
        hostRun.matches = [backend];
        await say('/run dev:remote');
        client.sendEvent.mockClear();
        await react('📄');
        expect(sentBodies(client).at(-1)).toContain('📄 **#1** `dev:remote`');
        expect(sentBodies(client).at(-1)).toContain('booting');
        expect(seededKeys()).toEqual(['❌', '📄']);
      });

      it('a finished run gets only 📄, and ❌ on it says so', async () => {
        hostRun.matches = [backend];
        await say('/run build');
        const run = hostRun.started[0];
        run.done = true;
        run.exitCode = 0;
        run.signal = null;
        run.startedAt = new Date();
        client.sendEvent.mockClear();
        run.onExit(run);
        await new Promise((r) => setTimeout(r, 0));
        expect(seededKeys()).toEqual(['📄']);
        await react('❌');
        expect(hostRun.stopped).toHaveLength(0);
        expect(sentBodies(client).at(-1)).toContain('already finished');
      });

      it('ignores ❌ from anyone but the owner', async () => {
        hostRun.matches = [backend];
        await say('/run dev:remote');
        await react('❌', '@other:test');
        expect(hostRun.stopped).toHaveLength(0);
      });

      it('runs a unique script in its package with the right manager', async () => {
        hostRun.matches = [backend];
        await say('/run deploy:vps');
        expect(hostRun.started).toHaveLength(1);
        expect(hostRun.started[0]).toMatchObject({
          script: 'deploy:vps',
          cwd: '/koko/linkbase/backend',
          packageManager: 'pnpm',
        });
        expect(sentBodies(client).at(-1)).toContain('pnpm run deploy:vps');
        expect(opts.onMessage).not.toHaveBeenCalled();
      });

      it('passes quoted arguments through, and keeps them across the picker', async () => {
        hostRun.matches = [backend];
        await say('/run update:prod "message of  update"');
        expect(hostRun.started[0].args).toEqual(['message of  update']);

        hostRun.matches = [backend, app];
        await say('/run dev -- --port 3001');
        await react('1️⃣');
        expect(hostRun.started[1].args).toEqual(['--port', '3001']);
      });

      it('rejects an unclosed quote', async () => {
        hostRun.matches = [backend];
        await say('/run update:prod "oops');
        expect(hostRun.started).toHaveLength(0);
        expect(sentBodies(client).at(-1)).toContain('Unclosed');
      });

      it('asks where to run a duplicate, answered by a number tap', async () => {
        hostRun.matches = [backend, app];
        await say('/run dev');
        expect(hostRun.started).toHaveLength(0);
        expect(sentBodies(client).at(-1)).toContain('exists in 2 places');
        const seeded = client.sendEvent.mock.calls
          .filter((c) => c[1] === 'm.reaction')
          .map((c) => c[2]['m.relates_to'].key);
        expect(seeded).toEqual(['1️⃣', '2️⃣']);

        await react('2️⃣');
        expect(hostRun.started[0].cwd).toBe('/koko/linkbase/linkbase');
      });

      it('takes a typed number too, and cancel', async () => {
        hostRun.matches = [backend, app];
        await say('/run dev');
        await say('1');
        expect(hostRun.started[0].cwd).toBe('/koko/linkbase/backend');

        await say('/run dev');
        await say('cancel');
        expect(hostRun.started).toHaveLength(1);
        expect(sentBodies(client).at(-1)).toContain('nothing was run');
      });

      it('is owner-only and checks the name', async () => {
        hostRun.matches = [backend];
        await say('/run deploy:vps', '@other:test');
        await say('/run x;rm');
        expect(hostRun.started).toHaveLength(0);
      });

      it('says when the script does not exist', async () => {
        await say('/run nope');
        expect(sentBodies(client).at(-1)).toContain('No script `nope`');
      });

      it('reports the result and posts dev-server links', async () => {
        hostRun.matches = [app];
        await say('/run dev:remote');
        const o = hostRun.started[0];
        o.onLine({ script: 'dev:remote' }, 'ready on http://localhost:8081');
        o.onExit({
          ...o,
          id: 1,
          startedAt: new Date(),
          exitCode: 0,
          signal: null,
          tail: ['done'],
          done: true,
        });
        await new Promise((r) => setTimeout(r, 0));
        const bodies = sentBodies(client);
        expect(bodies.some((b) => b.includes('http://localhost:8081'))).toBe(
          true,
        );
        expect(bodies.at(-1)).toContain('✅ `dev:remote` finished');
      });

      it('/scripts lists scripts by folder', async () => {
        await say('/scripts');
        const text = sentBodies(client).at(-1)!;
        expect(text).toContain('**linkbase/backend**');
        expect(text).toContain('`deploy:vps`');
      });
    });

    describe('/restart-nanoclaw', () => {
      const busy = [
        {
          name: 'Linkbase',
          folder: 'linkbase',
          idle: false,
          isTask: false,
          uptime: '3m',
        },
      ];

      it('is owner-only', async () => {
        await say('/restart-nanoclaw', '@other:test');
        expect(opts.restartService).not.toHaveBeenCalled();
        expect(sentBodies(client).at(-1)).toContain('Only the owner');
      });

      it('restarts straight away when no agent is running', async () => {
        await say('/restart-nanoclaw');
        expect(opts.restartService).toHaveBeenCalledWith(JID);
        expect(sentBodies(client).at(-1)).toContain('Restarting NanoClaw');
      });

      it('lists running agents and waits for confirmation', async () => {
        opts.listRunningAgents.mockReturnValue(busy);
        await say('/restart-nanoclaw');
        expect(opts.restartService).not.toHaveBeenCalled();
        expect(sentBodies(client).at(-1)).toContain(
          '**Linkbase** — busy, up 3m',
        );
        const seeded = client.sendEvent.mock.calls
          .filter((c) => c[1] === 'm.reaction')
          .map((c) => c[2]['m.relates_to'].key);
        expect(seeded).toEqual(['✅', '❌']);

        await react('✅');
        expect(opts.restartService).toHaveBeenCalledWith(JID);
      });

      it('does nothing on ❌ or no', async () => {
        opts.listRunningAgents.mockReturnValue(busy);
        await say('/restart-nanoclaw');
        await react('❌');
        expect(opts.restartService).not.toHaveBeenCalled();
        expect(sentBodies(client).at(-1)).toContain('keeps running');

        await say('/restart-nanoclaw');
        await say('no');
        expect(opts.restartService).not.toHaveBeenCalled();
        expect(opts.onMessage).not.toHaveBeenCalled();
      });

      it('only the asker can confirm', async () => {
        opts.listRunningAgents.mockReturnValue(busy);
        await say('/restart-nanoclaw');
        await react('✅', '@other:test');
        await say('yes', '@other:test');
        expect(opts.restartService).not.toHaveBeenCalled();
      });
    });

    describe('git setup question in the new room', () => {
      const NEW_ROOM = '!new:test';
      const answer = (body: string, sender = '@owner:test') =>
        ch.processSync(
          {
            next_batch: 'sY',
            rooms: {
              join: {
                [NEW_ROOM]: {
                  timeline: {
                    events: [msg({ msgtype: 'm.text', body }, sender)],
                  },
                },
              },
            },
          },
          { deliver: true },
        );
      const roomBodies = () =>
        client.sendEvent.mock.calls
          .filter((c) => c[0] === NEW_ROOM && c[1] === 'm.room.message')
          .map((c) => c[2].body as string);

      beforeEach(() => {
        project.remote = null;
        project.setUp.mockClear();
      });

      it('asks in the new room and sets up GitHub on yes', async () => {
        await say('/setup-project Side project');
        expect(roomBodies().at(-1)).toContain('reply **yes** or **no**');

        await answer('maybe', '@other:test'); // not the asker: ignored
        await answer('yes');
        expect(project.setUp).toHaveBeenCalledWith(
          '/koko/side-project',
          'side-project',
          'Side project',
        );
        expect(roomBodies().at(-1)).toContain(
          'https://github.com/me/side-project',
        );
        expect(opts.onMessage).not.toHaveBeenCalledWith(
          'mx:!new:test',
          expect.objectContaining({ content: 'yes' }),
        );
      });

      it('does nothing on no, and only asks once', async () => {
        await say('/setup-project Side project');
        await answer('no');
        await answer('yes');
        expect(project.setUp).not.toHaveBeenCalled();
        expect(roomBodies()).toContain('OK, no git setup.');
      });

      it('skips the question when the folder already has a remote', async () => {
        project.remote = 'git@github.com:me/side-project.git';
        await say('/setup-project Side project');
        expect(roomBodies().at(-1)).toContain('already a git repo');
        await answer('yes');
        expect(project.setUp).not.toHaveBeenCalled();
      });

      it('seeds ✅/❌ on the question and a ✅ tap answers yes', async () => {
        await say('/setup-project Side project');
        const seeded = client.sendEvent.mock.calls
          .filter((c) => c[0] === NEW_ROOM && c[1] === 'm.reaction')
          .map((c) => c[2]['m.relates_to'].key);
        expect(seeded).toEqual(['✅', '❌']);

        await ch.processSync(
          {
            next_batch: 'sZ',
            rooms: {
              join: {
                [NEW_ROOM]: {
                  timeline: {
                    events: [
                      {
                        type: 'm.reaction',
                        event_id: '$r1',
                        sender: '@owner:test',
                        origin_server_ts: 1,
                        content: {
                          'm.relates_to': {
                            rel_type: 'm.annotation',
                            event_id: '$sent',
                            key: '✅',
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
          { deliver: true },
        );
        expect(project.setUp).toHaveBeenCalledTimes(1);
      });

      it('reports a failed setup', async () => {
        project.setUp.mockRejectedValueOnce(new Error('name already exists'));
        await say('/setup-project Side project');
        await answer('yes');
        expect(roomBodies().at(-1)).toContain('name already exists');
      });
    });
  });

  describe('outbound', () => {
    it('sends text with an HTML copy', async () => {
      await ch.sendMessage(JID, '**hi**');
      expect(client.sendEvent).toHaveBeenCalledWith(ROOM, 'm.room.message', {
        msgtype: 'm.text',
        body: '**hi**',
        format: 'org.matrix.custom.html',
        formatted_body: '<p><strong>hi</strong></p>',
      });
    });

    it('splits very long messages', async () => {
      await ch.sendMessage(JID, 'x'.repeat(40000));
      expect(client.sendEvent).toHaveBeenCalledTimes(3);
    });

    it('swallows send failures', async () => {
      client.sendEvent.mockRejectedValueOnce(new Error('boom'));
      await expect(ch.sendMessage(JID, 'hi')).resolves.toBeUndefined();
    });

    it('uploads media and marks voice notes', async () => {
      const file = path.join(tmpRoot.dir, 'note.ogg');
      fs.writeFileSync(file, 'ogg');
      await ch.sendMedia(JID, file, { caption: 'listen' });
      expect(client.upload).toHaveBeenCalledWith(
        expect.any(Buffer),
        'note.ogg',
        'audio/ogg',
      );
      const content = client.sendEvent.mock.calls[0][2];
      expect(content).toMatchObject({
        msgtype: 'm.audio',
        body: 'listen',
        filename: 'note.ogg',
        url: 'mxc://test/abc',
        'org.matrix.msc3245.voice': {},
      });
    });

    it('sends as a plain file when asked to', async () => {
      const file = path.join(tmpRoot.dir, 'anim.gif');
      fs.writeFileSync(file, 'gif');
      await ch.sendMedia(JID, file, { as: 'document' });
      expect(client.sendEvent.mock.calls[0][2].msgtype).toBe('m.file');
    });

    it('refuses files over the upload limit', async () => {
      const file = path.join(tmpRoot.dir, 'big.bin');
      fs.writeFileSync(file, '');
      fs.truncateSync(file, MAX_MEDIA_BYTES + 1);
      await expect(ch.sendMedia(JID, file)).rejects.toThrow(/upload limit/);
      expect(client.upload).not.toHaveBeenCalled();
    });

    it('sets and clears typing', async () => {
      await ch.setTyping(JID, true);
      await ch.setTyping(JID, false);
      expect(client.setTyping).toHaveBeenNthCalledWith(1, ROOM, BOT, true);
      expect(client.setTyping).toHaveBeenNthCalledWith(2, ROOM, BOT, false);
    });

    it('owns only mx: JIDs', () => {
      expect(ch.ownsJid(JID)).toBe(true);
      expect(ch.ownsJid('tg:123')).toBe(false);
    });
  });
});
