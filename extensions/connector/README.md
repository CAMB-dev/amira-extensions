# connector

> **Experimental.** Phase 1: Feishu / Lark only. Commands, settings and file formats may still change.

Use Amira from a chat platform. A background **hub** process holds the single bot connection
and runs one `amira --rpc` session per chat thread; you set it up and manage it from the TUI
with `/connector`, or from scripts with `amira connector …`.

```sh
amira ext install connector
```

Then, in Amira, type `/connector`. Requires Amira extension API `^0.1.73`.

## Setting up (TUI)

`/connector` walks through:

1. **Platform** — Feishu (open.feishu.cn) or Lark (open.larksuite.com). Slack comes later.
2. **Create the bot app** — either _scan a QR code_ (recommended: Feishu creates an app with
   the bot, events and card callbacks preset) or _paste an existing App ID and App Secret_.
3. Scanning asks whether to **collect all group messages**. That adds the sensitive
   `im:message.group_msg` permission, which your admin may need to approve; without it the bot
   only sees messages that @ it.
4. The **QR screen** draws the code with half-block characters, centred, and always shows the
   link and the user code below it. Keys: `o` open in the browser, `c` copy the link, `v` invert
   the code (if your scanner cannot read it), `a` link only, `r` new code, Esc cancel. A terminal
   too small for the code says how large it must be; an ASCII-only theme or `TERM=dumb` draws
   `##` blocks or falls back to the link.
5. The **existing-app form** masks the secret and has _Test connection_ (Ctrl+T); it checks the
   credentials (tenant token + bot info) before continuing.
6. **Finish**: the workspace for chat sessions, who may start sessions in groups, what chat shows
   of a turn, and whether to start the hub now.

After that the manager opens with an **owner claim code** (`482193-50`): DM it to the bot and you
become its owner (allowlisted, approver, and your DM is the bot's home channel).

The new app's credentials are saved as soon as the scan completes, so cancelling a later step
does not lose the app; run `/connector` again to finish.

## Managing (TUI)

`/connector` (once set up) opens a full-screen manager with five tabs. Tab moves between the tab
bar and the list. The manager's pages hide Amira's input, so nothing typed there reaches your main
conversation; Esc or `q` closes the manager and brings the input back.

| Tab      | Shows                                                                                            | Keys                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Overview | hub state, PID, uptime, last error; connection; sessions; pending approvals and pairing requests | `s` start · `x` stop · `r` restart · `t` test connection · `l` hub log · `u` set up again                                 |
| Threads  | chats and their threads, with state (working / idle / blocked / released)                        | Enter recent activity · `x` stop the turn · `r` release the process · `n` new session · `m` mute                          |
| Response | DM and group policies, what chat shows, per-group overrides and workspaces                       | Enter choose · `c` set a group's workspace · `.` use the current directory                                                |
| Access   | owner, allowlist and approvers, pairing requests                                                 | `a` add · `d` remove · `p` toggle approver · `o` claim code · on a request `y` approve, `p` approve as approver, `n` deny |
| Logs     | hub log lines as they arrive                                                                     | `f` only warnings and errors                                                                                              |

**Talking to a thread from the terminal.** Enter on a thread opens its recent activity, which
updates while it is open. While the hub runs, the input under that page belongs to the thread (its
border reads `→ thread <title>`): what you send goes to that thread's Amira session as the owner
at this terminal, and steers the turn when one is running. It is not posted in the chat; the
session's reply streams to the chat as usual. A muted thread refuses it until you unmute it.
This needs Amira with extension API 0.1.74 or later; older versions show the page read-only.

Credentials are not edited in the manager (its prompts cannot mask input): `u` closes it and runs
setup again. `/connector start|stop|restart|status|logs|setup [feishu|lark]|pair <code>` do the same
things directly. The status bar shows `Feishu ● 2` (two active threads), `Feishu ○ stopped`, or
`· 1 pending` when someone waits for approval or pairing.

## Who can use the bot

- **Chat sessions use the same permission mode and rules as your terminal sessions.** The hub
  passes no `--permission-mode`; tool approvals appear in chat as cards, and only **approvers**
  can click them. Chat has no command to change permissions, the model, or the working directory.
- **Groups**: every message the bot can see is collected as _untrusted context_; whether it
  responds is configurable per group. The default is _allowlisted people, when they @ the bot_
  (follow-ups in an active thread need no @). Other choices: allowlisted people with any message,
  anyone who @s the bot, anyone with any message (not recommended), or record only.
- **DMs** from people not on the allowlist get a pairing code; approve it in Access or with
  `amira connector pair approve <code>`.
- **Content**: `summary` (default) shows tool names and short titles in chat; `full` adds output
  excerpts; `link-only` sends one short message when a turn ends.

## CLI

```text
amira connector setup [--brand feishu|lark] [--no-qr] [--existing --app-id cli_… --app-secret-stdin]
                      [--cwd DIR] [--group-policy allowlist-mention|allowlist|mention-only|respond-all|record-only]
                      [--collect-group|--no-collect-group] [--exposure summary|full|link-only] [--no-start]
amira connector serve [--detached]
amira connector start | stop | restart | status
amira connector logs [-f] [-n N]
amira connector config get [path] | config set <path> <json>
amira connector allow <userKey> [--approver] | deny <userKey>
amira connector approvers add|remove <userKey>
amira connector pair list | approve <code> [--approver] | deny <code>
amira connector claim
amira connector threads | thread stop|release|reset <threadRef>
amira connector test
```

Every command accepts `--json`. No output contains the App Secret or the hub's IPC token.
`setup` prints the QR code on a terminal (black on white, so it reads on dark and light themes)
plus the link; `--no-qr` or a non-terminal prints only the link. `--app-secret-stdin` keeps the
secret out of your shell history:

```sh
printf %s "$SECRET" | amira connector setup --existing --app-id cli_0123456789abcdef --app-secret-stdin
```

Exit codes: 0 ok, 1 error, 2 usage, 3 hub already running, 4 not set up.

## Files

Everything lives in `<home>/connector/` (`$AMIRA_HOME` or `~/.amira`), a directory only you can
read (0700; an owner-only ACL on Windows):

| File                            | Holds                                                                                                 |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `config.json`                   | platform, policies, allowlist, approvers, pairing requests — no secrets                               |
| `credentials.json`              | App ID and App Secret (`AMIRA_CONNECTOR_LARK_APP_ID` / `AMIRA_CONNECTOR_LARK_APP_SECRET` override it) |
| `threads.json`, `chats/*.jsonl` | thread ↔ session mapping and collected group messages                                                 |
| `hub.json`, `hub.lock`          | the running hub's PID, endpoint and IPC token; the single-instance lock                               |
| `hub.log`, `hub.log.1..3`       | JSONL log, 5 MB × 4, redacted; chat text only with `AMIRA_CONNECTOR_DEBUG=1`                          |

Amira's `settings.json` holds only local preferences of this extension: the status bar item,
the QR style (`auto`, `halfblock`, `ascii`, `link`) and QR inversion.

## Known limits

- One hub per machine (a lock and a named pipe ensure it). Feishu delivers each event to one of
  several connections at random, so do **not** run a second hub for the same app on another
  machine.
- The hub must keep running to receive messages; closing the TUI does not stop it.
- Proxies: the long connection uses Bun's WebSocket; whether an HTTP proxy applies is not verified.
- The QR screen guesses the background from `tui.theme`/`themeVariant` (dark when automatic); if
  your scanner cannot read the code, press `v`.

## Development

```sh
bun install
bun run link-amira /path/to/an/Amira/checkout
bun test
bun run typecheck
bun run lint
```
