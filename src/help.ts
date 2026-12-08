/**
 * `/help` — every chat command NanoClaw intercepts before the agent sees it.
 *
 * Keep this in step with the onMessage dispatch in index.ts (and the channel
 * built-ins in channels/matrix.ts) when adding or renaming a command.
 */

export interface HelpEntry {
  usage: string;
  description: string;
  ownerOnly?: boolean;
}

export interface HelpSection {
  title: string;
  entries: HelpEntry[];
}

export const HELP_SECTIONS: HelpSection[] = [
  {
    title: '🧭 Session',
    entries: [
      { usage: '/info', description: 'Status of the running agent' },
      { usage: '/stop', description: 'Cancel the running agent' },
      {
        usage: '/new  ·  ☀️ 🌞 🌅',
        description: 'Reset the conversation (asks to confirm)',
      },
      {
        usage: 'nosleep / yessleep',
        description: 'Lift / restore the agent’s runtime cap',
      },
      { usage: '/ping', description: 'Check the bot is online' },
      { usage: '/chatid', description: 'Show this chat’s ID' },
      {
        usage: '/setup-project <name>',
        description:
          'New project: room, folder ~/Documents/koko/<name> mounted, optional GitHub repo',
        ownerOnly: true,
      },
      {
        usage: '/restart-nanoclaw',
        description: 'Restart NanoClaw (asks first if agents are running)',
        ownerOnly: true,
      },
      {
        usage: '/scripts',
        description: 'List package.json scripts in this project, by folder',
      },
      {
        usage: '/run <script> [args]',
        description:
          'Run a script on your Mac (outside the container); asks where if it exists in several folders',
        ownerOnly: true,
      },
      {
        usage: '/running',
        description: 'Scripts still running (dev servers etc.)',
      },
      {
        usage: '/inspect [script|#n]',
        description: 'Latest output of a run, full log attached',
      },
      {
        usage: '/run-stop [#n]',
        description: 'Stop a running script',
        ownerOnly: true,
      },
    ],
  },
  {
    title: '🧠 Model, account & tools',
    entries: [
      {
        usage: '/usage',
        description:
          'Subscription usage (5-hour and weekly) for this chat’s org',
      },
      { usage: '/models', description: 'List selectable models' },
      {
        usage: '/model [n|name]',
        description: 'Show or switch the model',
        ownerOnly: true,
      },
      { usage: '/org', description: 'Which Anthropic account this chat uses' },
      {
        usage: '/agents',
        description: 'Dev-team roles the agent can spawn',
      },
      {
        usage: '/tools',
        description: 'Optional tools (Notion, Design…) and whether they’re on',
      },
      {
        usage: '/tools <name> on|off',
        description: 'Switch a tool for this chat',
        ownerOnly: true,
      },
      {
        usage: '/mounts',
        description: 'Folders mounted into this chat’s agent',
      },
      {
        usage: '/mount <path> [ro|rw] [as <name>]',
        description:
          'Mount a host folder at /workspace/extra/<name> (read-only unless rw)',
        ownerOnly: true,
      },
      {
        usage: '/unmount <path|name>',
        description: 'Remove a folder added with /mount',
        ownerOnly: true,
      },
      {
        usage: '/docs',
        description:
          'Shared CLAUDE.md files above this chat’s mounts, and which are on',
      },
      {
        usage: '/docs <name> on|off',
        description: 'Load a shared doc into this chat’s agent, or stop',
        ownerOnly: true,
      },
      {
        usage: '/ssh',
        description: 'Whether SSH is on, and which keys this chat gets',
      },
      {
        usage: '/ssh on|off',
        description: 'Give this chat’s agent its added SSH keys, or stop',
        ownerOnly: true,
      },
      {
        usage: '/ssh-list',
        description: 'Private keys in ~/.ssh that can be added',
      },
      {
        usage: '/ssh-add <key> [key…]',
        description: 'Give this chat a key from ~/.ssh',
        ownerOnly: true,
      },
      {
        usage: '/ssh-remove <key> [key…]',
        description: 'Take a key away from this chat',
        ownerOnly: true,
      },
      {
        usage: '/switch <org>',
        description: 'Switch Anthropic account',
        ownerOnly: true,
      },
    ],
  },
  {
    title: '📨 Telegram',
    entries: [
      {
        usage: '/telegram',
        description: 'Which Telegram bot feeds this room, and who it answers',
      },
      {
        usage: '/telegram link <token>',
        description:
          'Link a @BotFather bot: its messages reach this room and the agent; yours go back as koko-human',
        ownerOnly: true,
      },
      {
        usage: '/telegram allow|deny <id|all>',
        description: 'Who on Telegram the agent answers (locked by default)',
        ownerOnly: true,
      },
      {
        usage: '/telegram unlink',
        description: 'Disconnect the bot',
        ownerOnly: true,
      },
      {
        usage: 'On the bot: /new /stop /help /cmds',
        description:
          'Approved Telegram users can reset (with buttons), stop, and see commands',
      },
    ],
  },
  {
    title: '🌿 Git',
    entries: [
      {
        usage: '/git-info',
        description: 'Branch on your machine vs the agent, plus worktrees',
      },
      {
        usage: '/git-safety [on|off]',
        description: 'Keep the agent on your checked-out branch (default on)',
        ownerOnly: true,
      },
    ],
  },
  {
    title: '🗄️ Prisma',
    entries: [
      {
        usage: '/prisma-db-generate',
        description:
          'Regenerate this chat’s Prisma clients on your Mac now (also runs automatically when the agent changes a schema)',
      },
    ],
  },
  {
    title: '📌 Memory & context',
    entries: [
      {
        usage: '/pin <text> or 📌 <text>',
        description: 'Pin a standing instruction',
      },
      { usage: '/pins', description: 'List pins' },
      { usage: '/unpin <n>', description: 'Remove pin n' },
      { usage: '/consumables', description: 'List reference docs (main chat)' },
      {
        usage: '/consume <name>',
        description: 'Load a reference doc (main chat)',
      },
      {
        usage: '/consumed',
        description: 'Docs loaded this session (main chat)',
      },
    ],
  },
  {
    title: '🖥️ Host access',
    entries: [
      {
        usage: '/godmode [on|off]',
        description: 'Terminal access on the Mac (main chat)',
        ownerOnly: true,
      },
      {
        usage: '/simulator [on|off]',
        description: 'Drive the iOS Simulator / Android Emulator',
        ownerOnly: true,
      },
      {
        usage: '/docker-restart',
        description: 'Force-restart Docker',
        ownerOnly: true,
      },
      {
        usage: '/remote-control',
        description:
          'Start a remote-control session, end with /remote-control-end (main chat)',
      },
    ],
  },
  {
    title: 'ℹ️ Help',
    entries: [{ usage: '/help  ·  /cmds', description: 'This list' }],
  },
];

export function formatHelp(): string {
  const lines = ['🤖 Commands', ''];
  for (const section of HELP_SECTIONS) {
    lines.push(section.title);
    for (const e of section.entries) {
      lines.push(`• ${e.usage} — ${e.description}${e.ownerOnly ? ' 🔒' : ''}`);
    }
    lines.push('');
  }
  lines.push(
    '🔒 = owner only. /gitinfo, /gitsafety and /prisma_db_generate work too. Anything else goes to the agent.',
  );
  return lines.join('\n');
}
