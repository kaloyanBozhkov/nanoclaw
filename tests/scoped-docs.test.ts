import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// realpath so macOS's /var -> /private/var symlink doesn't break comparisons.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'docs-')));
const allowlistPath = path.join(tmp, 'mount-allowlist.json');
const eh = path.join(tmp, 'eh');
const eh2 = path.join(tmp, 'eh2');
for (const dir of [
  path.join(eh, 'apps', 'web'),
  path.join(eh, 'api'),
  path.join(eh2, 'site'),
]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), 'above the root');
fs.writeFileSync(
  path.join(eh, 'CLAUDE.md'),
  'eh rules\n@shared.md\n@koko420/shared',
);
fs.writeFileSync(path.join(eh, 'shared.md'), 'imported text');
fs.writeFileSync(path.join(eh, 'apps', 'CLAUDE.md'), 'apps rules');
fs.writeFileSync(path.join(eh, 'apps', 'web', 'CLAUDE.md'), 'own doc');
fs.writeFileSync(
  allowlistPath,
  JSON.stringify({
    allowedRoots: [
      { path: eh, allowReadWrite: true },
      { path: eh2, allowReadWrite: true },
    ],
    blockedPatterns: [],
    nonMainReadOnly: false,
  }),
);

vi.mock('../src/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config.js')>()),
  MOUNT_ALLOWLIST_PATH: allowlistPath,
}));

const docs = await import('../src/scoped-docs.js');
const { _initTestDatabase } = await import('../src/db.js');
type RegisteredGroup = import('../src/types.js').RegisteredGroup;

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
beforeEach(() => _initTestDatabase());

const group = (mounts: string[], enabled?: string[]) =>
  ({
    name: 'G',
    folder: 'g',
    trigger: '@Andy',
    added_at: '',
    containerConfig: {
      additionalMounts: mounts.map((hostPath) => ({
        hostPath,
        readonly: true,
      })),
      ...(enabled ? { docs: enabled } : {}),
    },
  }) as RegisteredGroup;

const ehDoc = path.join(eh, 'CLAUDE.md');
const appsDoc = path.join(eh, 'apps', 'CLAUDE.md');

describe('findScopedDocs', () => {
  it('walks up to the allowed root, outermost first, skipping the mount’s own doc', () => {
    const found = docs.findScopedDocs(group([path.join(eh, 'apps', 'web')]));
    expect(found.map((d) => d.filePath)).toEqual([ehDoc, appsDoc]);
    expect(found.map((d) => d.name)).toEqual(['eh', 'apps']);
    expect(found.every((d) => !d.enabled)).toBe(true);
  });

  it('never reads above the allowed root', () => {
    const found = docs.findScopedDocs(group([path.join(eh, 'api')]));
    expect(found.map((d) => d.filePath)).toEqual([ehDoc]);
  });

  it('a sibling root with a shared prefix is not inside eh', () => {
    expect(docs.findScopedDocs(group([path.join(eh2, 'site')]))).toEqual([]);
  });

  it('dedupes a doc reached from two mounts and ignores mounting the root itself', () => {
    const found = docs.findScopedDocs(
      group([path.join(eh, 'api'), path.join(eh, 'apps', 'web'), eh]),
    );
    expect(found.map((d) => d.filePath)).toEqual([ehDoc, appsDoc]);
  });

  it('skips mounts that fail the allowlist', () => {
    expect(docs.findScopedDocs(group([path.join(tmp, 'nope')]))).toEqual([]);
  });
});

describe('resolveScopedDoc', () => {
  const found = () =>
    docs.findScopedDocs(group([path.join(eh, 'apps', 'web')]));
  it('matches by name, folder or file, with or without a trailing slash', () => {
    expect(docs.resolveScopedDoc(found(), 'EH')?.filePath).toBe(ehDoc);
    expect(docs.resolveScopedDoc(found(), eh + '/')?.filePath).toBe(ehDoc);
    expect(docs.resolveScopedDoc(found(), appsDoc)?.filePath).toBe(appsDoc);
    expect(docs.resolveScopedDoc(found(), 'web')).toBeUndefined();
  });
});

describe('readScopedDoc', () => {
  it('inlines relative .md imports and leaves package names alone', () => {
    const text = docs.readScopedDoc({ filePath: ehDoc, scope: eh });
    expect(text).toContain('imported text');
    expect(text).toContain('@koko420/shared');
  });
});

describe('scopedDocsForContainer', () => {
  const web = path.join(eh, 'apps', 'web');

  it('sends nothing until a doc is switched on', () => {
    expect(docs.scopedDocsForContainer(group([web]), 's1')).toEqual([]);
  });

  it('sends enabled docs, but not one already injected into this session', () => {
    const g = docs.withDocSetting(group([web]), ehDoc, true);
    expect(docs.scopedDocsForContainer(g, 's1').map((d) => d.content)).toEqual([
      'eh rules\nimported text\n@koko420/shared',
    ]);

    docs.recordInjectedDoc('g', 's1', ehDoc);
    expect(docs.scopedDocsForContainer(g, 's1')).toEqual([]);
    // A different (new) session doesn't hold the injected copy.
    expect(docs.scopedDocsForContainer(g, 's2')).toHaveLength(1);
  });

  it('an injection before the first session id carries into that session until /new', () => {
    const g = docs.withDocSetting(group([web]), ehDoc, true);
    docs.recordInjectedDoc('g', undefined, ehDoc);
    expect(docs.scopedDocsForContainer(g, 's1')).toEqual([]);
    docs.clearInjectedDocs('g');
    expect(docs.scopedDocsForContainer(g, undefined)).toHaveLength(1);
  });

  it('drops an enabled doc once no mount reaches it', () => {
    const g = group([path.join(eh2, 'site')], [ehDoc]);
    expect(docs.scopedDocsForContainer(g, 's1')).toEqual([]);
  });
});

describe('withDocSetting', () => {
  it('removes the key when the last doc goes off', () => {
    const on = docs.withDocSetting(group([]), ehDoc, true);
    expect(on.containerConfig?.docs).toEqual([ehDoc]);
    const off = docs.withDocSetting(on, ehDoc, false);
    expect(off.containerConfig).not.toHaveProperty('docs');
  });
});
