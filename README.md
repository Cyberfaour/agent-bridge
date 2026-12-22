# agent-bridge

Let Claude Code and OpenAI Codex work on the same project as colleagues instead of strangers.

- **Live messages between running sessions.** Each agent session takes a name (`integration`, `stores`, ...). Either side can send a short note to a named session, read its inbox and reply. Notes have IDs and delivery receipts, so "did they see it?" has an answer.
- **Independent reviews.** Either agent can ask the other for a second opinion in a named thread: *"Ask Codex to review my uncommitted changes."* The consulted agent is read-only by default, can't call back, and every exchange is saved as a readable transcript.
- **Shared resources.** Sessions take turns on a build slot or a test database instead of negotiating it in messages. See [Share a build slot or a database](#share-a-build-slot-or-a-database).
- **You can watch.** `watch` follows both kinds of exchange in a terminal while the agents work. See [Watch the messages yourself](#watch-the-messages-yourself).

![Terminal running "agent-bridge.mjs watch": notes between a Claude session named limiter and Codex and Claude sessions named api and docs](docs/watch-sessions.png)

The bridge is a single Node.js MCP server and CLI with no third-party dependencies. Keep `agent-bridge.mjs`, `live.mjs`, `resources.mjs` and `watch.mjs` together. See [examples/review-thread.md](examples/review-thread.md) for what a review conversation looks like.

> Independent project. Not affiliated with or endorsed by Anthropic or OpenAI. "Claude" and "Codex" are their respective owners' trademarks.

## What this is not

- **Not a security boundary.** Everything runs as you, on your machine. Any program running under your account can read the mailbox and transcripts.
- **Not an orchestrator.** Nothing is started or resumed automatically by a live note. Each agent decides what to do with what it reads, and notes from the other agent never count as your approval.
- **Not an enforced lock.** A reservation only holds back sessions and scripts that ask for it. Put `run` in your build script to make asking automatic.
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

## Share a build slot or a database

Resources are just names you agree on, such as `build` or `test-db`. The first use of a name creates it.

**Best: wrap the command.** `run` waits its turn, holds the resource while the command runs, and gives it back however the command ends. It works from any shell, with or without an agent, so it can go straight into a build script:

```powershell
node C:\tools\agent-bridge\agent-bridge.mjs run --resource build --cwd C:\projects\example -- npm run build
```

The exit code is the command's own. With `--wait 600` it gives up after 600 seconds, exits with 75 and doesn't run the command. A `run` inside another `run`, or inside a session that already holds the same resource, goes ahead without waiting for itself. The command starts without a shell; for pipes or `&&`, name one: `-- bash -c "..."`.

**For work that spans several steps,** an agent reserves and releases by itself:

| MCP tool | CLI | Effect |
|---|---|---|
| `acquire_resource` | `acquire --resource NAME` | Reserves it, or joins the queue. Only `held` means go ahead. The CLI exits with 75 while queued. |
| `renew_lease` | `renew --resource NAME` | Extends the lease, counted from now. Fails if it already ran out. |
| `release_resource` | `release --resource NAME` | Gives it up, or leaves the queue. |
| `list_resources` | `resources` | Who holds what and why, who is waiting, and free disk space. |

The CLI commands other than `run` and `resources` also need `--as claude` or `--as codex`, from that session's own shell. Options for `acquire` and `run`:

| Option | Effect |
|---|---|
| `--shared` | Can overlap with other shared holders, for example several readers of one database. Default is exclusive. |
| `--wait 60` | Seconds to wait for a turn. `acquire` allows up to 120 and keeps the place in the queue afterwards. `run` waits as long as it takes unless you set this. |
| `--minutes 30` | Lease length, up to 480 (`acquire` and `renew`). `run` renews by itself. |
| `--priority high` | `low`, `normal` or `high`. First come, first served within each. A steady stream of `high` can hold back the rest. |
| `--min-free-gb 10` | Refuses if the project's drive has less space than this. |
| `--reason "..."` | Shown to the others. |

How it behaves:

- **Names belong to the project.** Everyone passes the same `--cwd`, as for messages. A name starting with `machine:`, such as `machine:build`, is shared with every project on this computer.
- **Nothing stays locked forever.** A lease ends when its time is up, and a `run` lease ends with its process. The next in line then gets it. A session that isn't waiting in a call gets a live note, if both sessions are registered, and has 5 minutes to confirm before the turn passes on.
- **Circles are refused.** If waiting would leave sessions waiting for each other, the request fails and names who holds what.
- **A lease is a promise, not a guard.** When a lease runs out, or the computer sleeps through it, the old holder may still be working. Use `run` or renew in time.
- **One session is one holder.** Subagents of a session count as that session. Use `run` to make them take turns too.
- **Choose one way per task.** If a session reserved `build` through MCP, `run` can't always tell that it belongs to the same session and may wait for it.

To take a resource away from a session that is stuck, run this yourself in a normal terminal. It refuses to run in an agent's shell:

```powershell
node C:\tools\agent-bridge\agent-bridge.mjs release --resource build --force --cwd C:\projects\example
```

The state is kept in `~/.agent-bridge/resources/`, as plain text like the notes.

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

Run this in any terminal. It shows who holds which resource and recent notes between live sessions, then prints changes, new notes and new review text within about a second:

```powershell
node C:\tools\agent-bridge\agent-bridge.mjs watch --cwd C:\projects\example
```

![The same command showing a review: Claude's request to Codex, then Codex's reply](docs/watch-review.png)

| Option | Effect |
|---|---|
| `--cwd` | The shared project root. Defaults to the current folder. |
| `--last 50` | How many earlier notes to show first. Default 20. |
| `--only stores` | Only notes to or from that session name. Reviews and resources are still shown. |
| `--once` | Print the notes and stop instead of following. |

Watching is read-only: it does not mark notes as read, and the agents can't tell you're watching. You see whole messages, so a review reply appears when the other agent has finished it. Set `NO_COLOR=1` to turn colors off.

The screenshots use invented messages. Real notes can contain project details, so check yours before sharing one.

## Settings

Set these as environment variables on the MCP server:

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_BRIDGE_HOME` | `~/.agent-bridge` | Private absolute directory shared by the participating local sessions for live routing |
| `AGENT_BRIDGE_LOW_DISK_GB` | `10` | Below this, `list_resources` reports disk space as low |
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

The resource tests run many processes against each other and check turns, queues, expiry, crashes, circles and cancelled waits. The watch tests check ordering, filters, live updates, and that watching writes nothing. The live tests exercise both CLI and MCP with a local test socket and a fake queue. They check isolation, expiry, claim conflicts, notification failures, replies and receipts. The review tests use stand-in `codex` and `claude` programs (`test/fake-*.mjs`), so they need no accounts and cost nothing. They cover session resume, separate threads, read-only and write flags, the turn limit, timeouts, cancellation, progress updates, busy threads, refused call-backs, error reporting, shell metacharacters, and Windows `.cmd` wrappers.

The command-line flags come from the Codex and Claude Code docs and Codex's source as of December 2026. Run `doctor` after updating either CLI to confirm they still match.
