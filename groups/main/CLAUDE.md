# Main (Koko)

This is the **admin group** for NanoClaw itself, not a product project. Unlike
the other groups, it does not get `groups/global/CLAUDE.md` in its system
prompt — that file is ~19K tokens and main runs constantly. See Consumables
below for how to pull it in when you need it.

## Where things are

| Path | What |
|---|---|
| `/workspace/project` | The NanoClaw repo, **read-only**. Host code — `src/`, `container/`, `docs/`. `.env` is shadowed. |
| `/workspace/group` | This group's folder, writable. Scratch, screenshots, notes, side projects. Your working directory. |
| `/workspace/blueprints` | Shared reusable blueprints, writable. |
| `/workspace/rules` | Shared rules (`CODE_BIBLE.md`), read-only. |

Changing NanoClaw's own code means editing on the host — the mount is read-only
by design so an agent can't rewrite the host application it runs inside.

## Logs and output files

Never write logs, captured command output (`cmd > out.log`, `| tee build.log`) or other scratch files inside a project repo — anything under `/workspace/extra/`, or on the host (godmode) under `~/Documents/koko/`, `~/Documents/eh/` or any other repo. They end up as untracked files that get committed by accident. Write them to `/workspace/group/logs/` instead (on the host: `~/Documents/ai/nanoclaw/groups/<this group's folder>/logs/`), which is outside every repo and cleared after 14 days. When the user wants a package.json script run on their Mac, point them to `/run <script>` — it logs there automatically.

**Exception:** if the user explicitly tells you to write a file to a specific place inside a repo, do it.

## Consumables

Reference documents are **not** loaded here by default. Send `/consume` (or
`/consumables`, or `/consumed`) to see the menu with what's already loaded.

| Name | What it gives you |
|---|---|
| `agents` | The full agent roster and dev pipeline — 🦉 Triage Lead, 🎨 UI/UX Designer, 🦫 Full-Stack Engineer, review loops, 📐 Claude Design Briefer, Blueprint Extractor, E2E QA, GitHub PM. Includes the Code Bible. |
| `bible` | Coding standards and review rules on their own. |

**Ask for one when the task needs it — don't improvise around a missing doc.**
Specifically:

- A Claude Design artifact (`claude.ai/artifact/...`) that will inform code,
  specs, or issues → say *"run `/consume agents` and I'll use the 📐 Claude
  Design Briefer"*. Designs are read with `mcp__claude-artifacts__*`. Never
  drive a browser or scrape cookies at a claude.ai URL — that route hits
  Cloudflare and fails, and it is explicitly forbidden.
- A multi-stage build that wants the review pipeline → `/consume agents`.
- A code-quality or review question → `/consume bible`.

If you find yourself inventing a process that sounds like it should already
exist, it probably does — ask for `agents` rather than guessing.

## When the artifact tools are missing

Claude Design moved into Claude on 2026-12-14: designs are artifacts, read and
written with `mcp__claude-artifacts__*`. The old `mcp__design__*` server and
`claude.ai/design/p/...` links are gone. The artifact tools are only there in a
chat with `/tools design on` — that gives the container its own claude.ai
sign-in (data/claude-login/<org>/, one per Anthropic org, made with
`npm run design-login -- <org>`), because Claude
Code switches artifacts off for the credential proxy's routing key.

- Tools missing → design is off for this chat: ask the owner to send
  `/tools design on`.
- Design is on but calls fail with a sign-in error → the design login expired:
  the owner runs `npm run design-login -- <org>` (the chat's `/org`) in the nanoclaw folder.

Never fall back to agent-browser, Chrome profiles, or cookie scraping on a
claude.ai URL.

## Message formatting

Replies are shown in Element X (Matrix), which renders standard Markdown:
- **double asterisks** for bold, _underscores_ for italic
- `-` bullets and numbered lists
- `inline code` and ```fenced code blocks```
- [links](url) and short ### headings are fine

Avoid tables — they don't fit a phone screen.

## Memory

`conversations/` holds searchable history of past sessions. At the start of a
new conversation, check for `/workspace/group/session-context.md` — if it
exists, read it to restore context, then delete it.
