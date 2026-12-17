/**
 * Sign one Anthropic org in to claude.ai for `/tools design on`.
 *
 * Runs `claude auth login` in a container, which exits once you've signed in,
 * then checks the account signed in to is the one that org's .env token belongs to. A browser
 * that's already logged in to another account would otherwise bill it
 * silently.
 *
 * Usage: npm run design-login -- <org>
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { listOrgs, resolveOrg } from '../src/config.js';
import {
  DESIGN_LOGIN_DIR,
  designLoginDir,
  designLoginFile,
  migrateDesignLogin,
} from '../src/design-login.js';
import { readEnvFile } from '../src/env.js';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** The organization a .env token bills to; sent back on every API response. */
async function organizationOf(envKey: string): Promise<string | null> {
  const token = readEnvFile([envKey])[envKey];
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'oauth-2025-04-20',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1,
      messages: [{ role: 'user', content: '.' }],
    }),
  });
  return res.headers.get('anthropic-organization-id');
}

const org = resolveOrg(process.argv[2] ?? '');
if (!org) {
  fail(
    `Usage: npm run design-login -- <org>\nOrgs: ${listOrgs()
      .map((o) => o.name)
      .join(', ')}`,
  );
}

migrateDesignLogin();

// Sign in to a scratch folder, so a wrong account never replaces a good login.
const pending = path.join(DESIGN_LOGIN_DIR, `.pending-${org.name}`);
fs.rmSync(pending, { recursive: true, force: true });
fs.mkdirSync(pending, { recursive: true, mode: 0o700 });

console.log(
  `\nSigning in for "${org.name}". Open the link, pick that account, and paste the code back if asked.\n`,
);
spawnSync(
  process.env.CONTAINER_RUNTIME || 'docker',
  [
    'run',
    '-it',
    '--rm',
    '--entrypoint',
    'claude',
    '-v',
    `${pending}:/home/node/.claude`,
    'nanoclaw-agent',
    'auth',
    'login',
    '--claudeai',
  ],
  { stdio: 'inherit' },
);

try {
  const file = path.join(pending, '.credentials.json');
  if (!fs.existsSync(file)) throw new Error('No sign-in was saved.');
  const signedIn = JSON.parse(fs.readFileSync(file, 'utf-8')).claudeAiOauth
    ?.organizationUuid;

  if (org.authMode === 'oauth') {
    const expected = await organizationOf(org.envKey);
    if (!expected || !signedIn) {
      throw new Error(
        `Couldn't confirm which account this is, so nothing was saved. Check ${org.envKey} and try again.`,
      );
    }
    if (signedIn !== expected) {
      throw new Error(
        `That's a different account from the one behind ${org.envKey}, so nothing was saved.\nLog out of claude.ai in your browser (or use a private window) and try again.`,
      );
    }
  } else {
    console.log(
      `"${org.name}" uses an API key, so the account can't be checked.`,
    );
  }

  fs.mkdirSync(designLoginDir(org.name), { recursive: true, mode: 0o700 });
  fs.renameSync(file, designLoginFile(org.name));
  console.log(`Saved the design login for "${org.name}".`);
} catch (err) {
  process.exitCode = 1;
  console.error(err instanceof Error ? err.message : err);
} finally {
  fs.rmSync(pending, { recursive: true, force: true });
}
