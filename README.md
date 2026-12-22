# agent-bridge

Let Claude Code and OpenAI Codex work on the same project as colleagues instead of strangers.

- **Live messages between running sessions.** Each agent session takes a name (`integration`, `stores`, ...). Either side can send a short note to a named session, read its inbox and reply. Notes have IDs and delivery receipts, so "did they see it?" has an answer.
- **Independent reviews.** Either agent can ask the other for a second opinion in a named thread: *"Ask Codex to review my uncommitted changes."* The consulted agent is read-only by default, can't call back, and every exchange is saved as a readable transcript.
- **You can watch.** `watch` follows both kinds of exchange in a terminal while the agents work. See [Watch the messages yourself](#watch-the-messages-yourself).

![Terminal running "agent-bridge.mjs watch": notes between a Claude session named limiter and Codex and Claude sessions named api and docs](docs/watch-sessions.png)

The bridge is a single Node.js MCP server and CLI with no third-party dependencies. Keep `agent-bridge.mjs`, `live.mjs` and `watch.mjs` together. See [examples/review-thread.md](examples/review-thread.md) for what a review conversation looks like.

> Independent project. Not affiliated with or endorsed by Anthropic or OpenAI. "Claude" and "Codex" are their respective owners' trademarks.

## What this is not

- **Not a security boundary.** Everything runs as you, on your machine. Any program running under your account can read the mailbox and transcripts.
- **Not an orchestrator.** Nothing is started or resumed automatically by a live note. Each agent decides what to do with what it reads, and notes from the other agent never count as your approval.
- **Not private storage.** Notes and transcripts are plain text on disk. Don't put secrets in them.
- **Not stable against CLI changes.** It drives both CLIs through their documented flags and Claude Code's session inbox, which can change between versions. Run `doctor` after updating either CLI.

## Requirements

- Node.js 18.18 or later
- Codex CLI, signed in: `npm i -g @openai/codex`, then `codex login`
- Claude Code CLI, signed in: `npm i -g @anthropic-ai/claude-code` (or the native installer), then run `claude` once

## Setup

The examples use `C:\tools\agent-bridge` as the folder's location. Replace it with wherever you keep this folder. The registrations point at that path, so it has to stay put.

**1. Check that both CLIs work.** This runs a short two-turn conversation with each, which uses a little of each account's usage:

```powershell
node C:\tools\agent-bridge\agent-bridge.mjs doctor
```

Add `--dry-run` to only show how each CLI would be started, without the live test.

**2. Register it in Claude Code** (for all projects):

```powershell
claude mcp add --scope user --transport stdio agent-bridge -- node C:\tools\agent-bridge\agent-bridge.mjs --as claude
```

**3. Register it in Codex.** Add this to `%USERPROFILE%\.codex\config.toml`:

```toml
[mcp_servers.agent-bridge]
command = "node"
args = ['C:\tools\agent-bridge\agent-bridge.mjs', "--as", "codex"]
tool_timeout_sec = 1000   # Codex's default is 60 seconds; Claude often needs longer
env_vars = ["AGENT_BRIDGE_DEPTH"]   # lets the no-call-back guard work in any folder
```

`codex mcp add agent-bridge -- node C:\tools\agent-bridge\agent-bridge.mjs --as codex` also works, but you still need to add `tool_timeout_sec` by hand.

Reconnect the MCP server when convenient to refresh its tools. Current sessions can use the CLI immediately.

## Coordinate with active sessions

Use a single absolute project root for everyone. When you work in separate Git worktrees, pass the same primary checkout path as `--cwd` or MCP `cwd`. This selects a mailbox. Each agent continues working in its own checkout. The live commands work from an existing session's shell even if its MCP server was started before this upgrade.

1. In each active Codex thread, register its own name from the thread's shell. The CLI uses `CODEX_THREAD_ID`. Pick a distinct name for each thread.
2. In the target Claude Code session, run the listener using a background Bash task. It needs Claude's own messaging environment. Keep that task running for incoming alerts. Do not copy the socket or authentication token elsewhere.
3. List the names, then send a short note from either side. A successful send returns a message ID. Check its status if timing matters.

```powershell
# In the Codex thread. Use your shared project path throughout.
$bridge = 'C:/tools/agent-bridge/agent-bridge.mjs'
$root = 'C:/projects/example'
node $bridge join --as codex --name integration --cwd $root
node $bridge sessions --as codex --cwd $root
```

```bash
# In the receiving Claude session, as a background Bash task
node C:/tools/agent-bridge/agent-bridge.mjs listen --as claude --name stores --cwd C:/projects/example
```

```powershell
'Which branch owns the interface?' | node $bridge send --as codex --to stores --cwd $root
node $bridge wait --as codex --seconds 30 --cwd $root
node $bridge status --as codex --id MESSAGE_UUID --cwd $root
```

```bash
# In the same Claude session, using the notification's ID
bridge=C:/tools/agent-bridge/agent-bridge.mjs
node "$bridge" inbox --as claude --cwd C:/projects/example
node "$bridge" read --as claude --id MESSAGE_UUID --cwd C:/projects/example
printf '%s' 'Our team owns the interface.' | node "$bridge" reply --as claude --id MESSAGE_UUID --cwd C:/projects/example
```

Use `--as codex` or `--as claude` according to the **sender** for send and reply. Use your own role on all other commands too. In Windows PowerShell 5.1 set `$OutputEncoding = [Text.UTF8Encoding]::new($false)` before piping non-ASCII text. CLI bodies use UTF-8 stdin. MCP takes the body as the `message` field.

| MCP tool | CLI | Effect |
|---|---|---|
| `list_sessions` | `sessions` | Shows project names, transport and UTC expiry. A binding can outlive an open window. |
| `join_session` | `join` or `listen` | Reserves `name` for eight hours. Claude's MCP process must have its own messaging environment, otherwise use Bash. |
| `send_message` | `send` | Addresses one registered `to` name. Maximum 16,000 characters. |
| `inbox` / `wait_message` | `inbox` / `wait` | List unread notes or wait 1–120 seconds for them. Neither acknowledges a note. |
| `read_message` / `reply_message` | `read` / `reply` | Acknowledge retrieval by `id`. A reply links to the original message and goes only to the original binding. |
| `message_status` | `status` | Shows the notification state and `readAt`. Reading does not mean agreement or completion. |
| `leave_session` | `leave` | Releases only your own binding and ends its listener. The agent session continues. |

The bridge sends a retrieval notice using [Codex queue](https://developers.openai.com/codex/cli/reference#codex-queue) or [Claude Code's own inbox](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket). It never resumes a target or launches a second agent for a live message. Codex queue delivery can be delayed during a turn. A Claude listener writes an authenticated input event on Windows. Claude may hold or drop it under local messaging settings. The notification event format is [version-sensitive](https://github.com/anthropics/claude-code/issues/103048). Keep inbound restrictions in place. Use `inbox` or `wait` when the host cannot display a notice.

`pending` means the notice is waiting for a transport, `attempted` means the listener claimed it, and `queued` or `socket-written` confirms only the transport step. Check `readAt` or a linked reply for evidence of retrieval. On `failed` the note stays in the recipient's inbox. Check it there before resending. Absent or expired targets are rejected. A repeated Codex join renews the same lease. To change names or refresh Claude's listener, leave and then join again. A new binding needs a new send. A reply cannot follow a reassigned name.

### Privacy and ownership

Live notes are peer input. They cannot grant user approval, change tool permissions or transfer ownership by themselves. Confirm responsibilities with the current owner before editing shared files. No replies are generated automatically. Only the local agent's own shell should register its identity. This is same-user coordination, not isolation from other programs running under your account.

Live notes, addresses and receipts stay in `~/.agent-bridge/live/<project-hash>/` outside the checkout by default. They are plaintext and remain after a binding expires. Avoid secrets, use a private user directory, and follow your retention policy. The bridge never stores the Claude socket token or passes it to a review process. The native notification contains a retrieval command and message ID. The message body stays off the command line. No new network listener is exposed.

## Independent reviews

The review tools run a separate headless agent in the project folder. Each named thread has its own saved session and a readable transcript. When a live peer is registered, the bridge requires `independent: true` for a separate review. Use live messages for ownership, sequencing and handoffs.

- In Claude Code: *"Ask Codex to review my uncommitted changes, in a thread called `review`."*
- In Claude Code: *"Debate with Codex whether this should use SQLite or Postgres. At most 3 rounds, then summarize where you agree."*
- In Codex: *"Ask Claude whether the retry logic in src/http.js is correct."*

| Tool | What it does |
|---|---|
| `ask_codex` / `ask_claude` | Sends `message` and returns the reply. Optional: `thread` (default `main`), `mode` (`read-only` or `write`), `cwd` (project path). |
| `list_threads` | Lists the conversations saved in the project. |
| `read_thread` | Returns a conversation's transcript (the newest part, if it's long). |

## Independent review safeguards

- **Read-only by default.** Codex runs with `--sandbox read-only`. Claude runs with `--permission-mode dontAsk`, without Edit, Write or NotebookEdit, and with Bash limited to `git status`, `git diff`, `git log` and `git show`. Allow rules in your own Claude settings still apply on top of these, so if you've allowed broad Bash commands there, the consulted Claude can use them too.
- **Write mode is off** unless you set `AGENT_BRIDGE_ALLOW_WRITE=1`. Even then, it's used only when the asking agent passes `mode: "write"`. Codex then gets `workspace-write` and Claude gets `acceptEdits`.
- **No call-backs.** While Codex is answering Claude, it can't ask Claude something through the bridge, and the reverse, so two agents can't keep calling each other. Two checks enforce this: an environment variable passed to the consulted agent, and, in case its host drops that variable, a lock file in `.agent-chat/inflight/` matched against the caller's process tree. Only the call you were started inside blocks you; other sessions in the same project can still ask while it runs.
- **Limits.** Each thread is capped at 12 turns, and each reply at 15 minutes. A thread handles one call at a time. A stopped or timed-out call kills the whole process tree.
- **The message never goes on a command line.** It's sent over stdin, so quotes, `&`, `%` and the like reach the other agent unchanged and are never run as shell syntax.
- The other Claude starts with `--strict-mcp-config`, so it loads no MCP servers (including this one).
- `.agent-chat/` contains a `.gitignore`, so transcripts aren't committed. Delete that file if you want to commit them.

## Watch the messages yourself

Run this in any terminal. It shows recent notes between live sessions, then prints new notes and new review text within about a second:

```powershell
node C:\tools\agent-bridge\agent-bridge.mjs watch --cwd C:\projects\example
```

![The same command showing a review: Claude's request to Codex, then Codex's reply](docs/watch-review.png)

| Option | Effect |
|---|---|
| `--cwd` | The shared project root. Defaults to the current folder. |
| `--last 50` | How many earlier notes to show first. Default 20. |
| `--only stores` | Only notes to or from that session name. Review text is still shown. |
| `--once` | Print the notes and stop instead of following. |

Watching is read-only: it does not mark notes as read, and the agents can't tell you're watching. You see whole messages, so a review reply appears when the other agent has finished it. Set `NO_COLOR=1` to turn colors off.

The screenshots use invented messages. Real notes can contain project details, so check yours before sharing one.

## Settings

Set these as environment variables on the MCP server:

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_BRIDGE_HOME` | `~/.agent-bridge` | Private absolute directory shared by the participating local sessions for live routing |
| `AGENT_BRIDGE_MAX_TURNS` | `12` | Turns per thread |
| `AGENT_BRIDGE_TIMEOUT_SEC` | `900` | Longest wait for one reply |
| `AGENT_BRIDGE_ALLOW_WRITE` | off | `1` lets the asking agent request `mode: "write"` |
| `AGENT_BRIDGE_CLAUDE_TOOLS` | Read, Grep, Glob, read-only git | Tools the consulted Claude may use, comma-separated, e.g. `Read,Grep,Glob,Bash(npm test *)` |
| `AGENT_BRIDGE_CLAUDE_MODEL` / `AGENT_BRIDGE_CODEX_MODEL` | CLI default | Model for the consulted agent |
| `AGENT_BRIDGE_CLAUDE_CMD` / `AGENT_BRIDGE_CODEX_CMD` | found on PATH | Full path to the CLI, if it isn't found |
| `AGENT_BRIDGE_ROOT` | the agent's project | Default project folder when `cwd` isn't passed |
| `AGENT_BRIDGE_PROGRESS_SEC` | `15` | Interval between progress updates while waiting |

To set them in Claude Code, use `-e` and keep another option between it and the name:

```powershell
claude mcp add --scope user -e AGENT_BRIDGE_MAX_TURNS=20 --transport stdio agent-bridge -- node C:\tools\agent-bridge\agent-bridge.mjs --as claude
```

In Codex, add `env = { AGENT_BRIDGE_MAX_TURNS = "20" }` to the `[mcp_servers.agent-bridge]` table.

## Review files in your project

```
.agent-chat/
  .gitignore            keeps all of this out of git
  <thread>.md           the readable transcript
  threads/<thread>.json turn count and saved session ids
  inflight/<thread>.json lock for the call in progress
```

## Troubleshooting

- **"Codex CLI not found" or "Claude CLI not found":** the agent started the bridge with a PATH that doesn't include the CLI. Run `(Get-Command codex).Source` (or `claude`) and set `AGENT_BRIDGE_CODEX_CMD` (or `AGENT_BRIDGE_CLAUDE_CMD`) to that path.
- **Codex says the tool call timed out after about 60 seconds:** add `tool_timeout_sec = 1000` (see setup step 3).
- **Claude fails with a login error, only when Codex asks it:** Codex may start MCP servers with a reduced environment. Forward the variables Claude needs by adding them to `env_vars` in the Codex table: `env_vars = ["AGENT_BRIDGE_DEPTH", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOME"]`.
- **"If its saved session for this thread is gone, use a new thread name":** the agent's saved session was deleted or expired. Use a new thread name; you can tell the agent to read the old `.agent-chat/<thread>.md` for background.
- On Windows, npm's `codex.cmd` / `claude.cmd` wrappers are opened and the real script or `.exe` is run directly. Any other `.cmd` file runs through `cmd.exe`, which only ever receives fixed arguments.

## Tests

```powershell
npm test
```

The watch tests check ordering, filters, live updates, and that watching writes nothing. The live tests exercise both CLI and MCP with a local test socket and a fake queue. They check isolation, expiry, claim conflicts, notification failures, replies and receipts. The review tests use stand-in `codex` and `claude` programs (`test/fake-*.mjs`), so they need no accounts and cost nothing. They cover session resume, separate threads, read-only and write flags, the turn limit, timeouts, cancellation, progress updates, busy threads, refused call-backs, error reporting, shell metacharacters, and Windows `.cmd` wrappers.

The command-line flags come from the Codex and Claude Code docs and Codex's source as of December 2026. Run `doctor` after updating either CLI to confirm they still match.
