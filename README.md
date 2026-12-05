# agd — Agent Dashboard

A keyboard-driven (vim-style) dashboard for running many **Claude Code** and **Codex CLI** sessions in parallel on macOS.

[日本語版 README はこちら](README.ja.md)

![agd demo](docs/demo.gif)

*(demo recorded with the built-in `:mask` mode — layout and colors are real, text is scrambled. [Higher-quality video](docs/demo.mp4))*

agd discovers **existing sessions** — including ones you started in plain iTerm2 tabs or tmux panes — and gives you:

- **Live screen grid** — full-color terminal screens of every running session, updated every 2.5s, with pagination (no scrolling)
- **AI one-line summaries** — an LLM-generated status line per session ("what is it doing / waiting for"), refreshed when work finishes or input is needed (headless `claude -p` on haiku; rolling incremental prompts keep cost negligible; `:sum` to refresh manually)
- **One-tap prompt responses** — permission prompts are detected from the screen and rendered as buttons: numbered (`❯ 1. Yes`) and cursor-style (`❯ Yes`), for both Claude (`❯`) and Codex (`›`). Answer with a click or the number keys
- **Send prompts from the browser** — per-card input with slash-command hints (Claude/Codex aware, custom commands included), Shift+Enter for multiline
- **Full transcripts** — collapsible thinking/tool-call entries, diff rendering for edits, subagent logs, incremental paging back through history, full-text search across every session
- **Vim everywhere** — `hjkl` to move between session cards, `i` to type, `:q` to kill a session, `?` for the full keymap
- **Notifications** — macOS notifications (click to jump to the terminal) and/or browser notifications when a session needs input or finishes
- **Session lifecycle** — spawn new sessions (`n` palette with directory completion), duplicate (`Ctrl+N`), fork a conversation into a new session (`Ctrl+C`), resume past sessions, close (`:q`)
- **Screenshot mode** — `:mask` scrambles all text while keeping layout and colors intact

Everything works for sessions agd did not start — no wrapper process required.

## Requirements

- macOS with [iTerm2](https://iterm2.com) (tmux panes inside iTerm2 also supported)
  - **Other terminals** (Terminal.app, WezTerm, Ghostty…): run your agent **inside tmux** and
    everything works — capture and control go through tmux, not the terminal app.
    Terminal.app additionally works without tmux (screen capture and sending text),
    but key presses such as Esc/arrows still require tmux.
- [Bun](https://bun.sh)
- [Claude Code](https://claude.com/claude-code) and/or [Codex CLI](https://developers.openai.com/codex/cli)
- Optional:
  - `python3` — iTerm2 Python API helper: full-color capture and fast terminal control (falls back to AppleScript without it)
  - `terminal-notifier` — click-to-jump macOS notifications
  - `swiftc` (Xcode CLI tools) — native desktop app shell
  - `fzf` + `jq` — terminal picker (`agd` CLI)

## Install

```bash
git clone https://github.com/wand125/agd.git
cd agd
ln -s "$PWD/bin/agd" ~/.local/bin/agd   # or anywhere on your PATH

# Recommended: iTerm2 Python API helper (color capture + fast focus/typing)
cd web
python3 -m venv .venv
.venv/bin/pip install iterm2
```

For the helper, also enable the API in iTerm2: **Settings → General → Magic → Enable Python API**.

## Usage

```bash
agd web      # browser dashboard → http://localhost:8787
agd          # fzf picker: jump to / resume sessions from the terminal
agd list     # plain table of all sessions
agd watch    # auto-refreshing table
```

### Key bindings (dashboard)

Press `?` in the dashboard for the full list. Highlights:

| Key | Action |
|---|---|
| `h j k l` | move between session cards (crosses pages at the edges) |
| `[` / `]` | previous / next page |
| `g` / `G` | first / last card |
| `i` / `Esc` | insert mode (focus the send box) / back to normal mode |
| `Enter` | confirm — send ⏎ to a session that is waiting for input |
| `1`–`9` | answer a detected permission prompt |
| `o` / `f` | open transcript view / focus the real terminal |
| `m` / `s` | send Shift+Tab (permission mode cycle) / Esc (interrupt) |
| `n` / `Ctrl+N` / `Ctrl+C` | new session palette / duplicate / fork conversation |
| `p`, `⇧HJKL` | pin session / reorder cards (swap left/down/up/right) |
| `t` / `/` / `:` | switch tab / filter & full-text search / command line |

Inside the transcript view (`o`), `j`/`k` select log entries, `Enter` folds/unfolds them, and `:` targets the viewed session.

Command line (`:`): `q` close session · `sum` refresh summary · `mask` screenshot mode · `esc`/`mode`/`key <K>` send keys · `/<cmd>` forward a slash command · `new` · `show`

## Desktop app (macOS)

```bash
bash scripts/install-macapp.sh
```

This registers the server as a login item (launchd) and creates `agd.app` — a **native WKWebView shell** (compiled on the spot with `swiftc`; falls back to a dedicated-profile Chromium app window if unavailable). The app is completely independent of your browser, so it never collides with browser automation, and clicking its Dock icon focuses the existing window. Set `AGD_PATH_STRIP` / `AGD_PORT` when running the script to bake them in.

Once installed, manage the server with `launchctl kickstart -k gui/$(id -u)/com.agd.server` (restart) and `/tmp/agd-server.log` (logs). Note: in the native shell, use macOS notifications — the in-page browser-notification toggle is a no-op there.

## Configuration

| Variable | Effect |
|---|---|
| `AGD_PORT` | dashboard port (default 8787) |
| `AGD_PATH_STRIP` | path prefix to abbreviate as `…` in the UI (e.g. `~/projects`) |
| `AGD_INDEX_DAYS` | full-text index window in days (default 14) |
| `AGD_INDEX_MAX_MB` | rebuild the search DB if it exceeds this size (default 1000) |

macOS notifications and AI summaries are toggled from the dashboard header (stored in `~/.cache/agd/config.json`).

## How it works

The server (Bun, no dependencies) keeps the event loop free: anything heavy runs off the main thread.

- **Session discovery** — `claude agents --json` (official, includes state) plus `ps`/`lsof` process scanning matched against Codex rollout files. Sessions sharing a session id (duplicates) get stable per-process card keys
- **Screens** — iTerm2 Python API helper (per-cell styles → ANSI) or `tmux capture-pane -e`, with an AppleScript fallback
- **Terminal control** — focus/typing/keys/close go through the persistent helper (millisecond responses, no Apple Events queue), falling back to `tmux send-keys` or AppleScript. Multiline input is wrapped in bracketed paste
- **Transcripts** — incremental byte-offset tail parsing of `~/.claude/projects/**.jsonl` and `~/.codex/sessions/**.jsonl`
- **Search & summaries** — a dedicated Worker thread owns the SQLite FTS5 index (trigram, with a LIKE fallback for short CJK terms) and the summarizer, so indexing never blocks the UI

The server binds to `127.0.0.1` only — it can type into your terminals, so never expose it to a network.

## Mobile view

`/m` is a separate view built for phones — a monitoring board, not a copy of the desktop UI.
One row per session with its AI summary, waiting sessions first, and permission prompts you
can answer straight from the list. Opening the desktop UI on a narrow screen offers a link to it.

## Remote access (tailnet)

The server binds to `127.0.0.1` and has no authentication by default, because whoever can reach
it can type into your terminals. To reach it from a phone, put it on your tailnet and require a token:

```bash
# 1. add a token to the server (launchd users: put it in the plist)
AGD_TOKEN=$(openssl rand -hex 24) agd web

# 2. expose it to your tailnet only
tailscale serve --bg --http=8787 http://127.0.0.1:8787
```

Then open `http://<host>.<tailnet>.ts.net:8787/m?token=<token>` once; the token is stored in a
cookie afterwards. Requests without it get 401 — including from localhost, because a proxy like
`tailscale serve` also connects from `127.0.0.1`, so exempting loopback would defeat the token.
`scripts/install-macapp.sh` picks up `AGD_TOKEN` and bakes it into `agd.app` for you. Add it to your home screen for an app-like launch.

| Variable | Effect |
|---|---|
| `AGD_TOKEN` | require this token (query `?token=`, cookie, or `Authorization: Bearer`) |
| `AGD_BIND` | bind address (default `127.0.0.1`). Binding elsewhere without `AGD_TOKEN` refuses to start |
| `AGD_READONLY` | reject every mutating API — view only |

## Antigravity CLI (agy)

Like Claude Code and Codex, running `agy` sessions appear in the list with their screen, key sending, jump, new session (press Tab in the new-session palette to pick agy) and resume (`agy --conversation <id>`).

- Conversations are read (read-only) from `~/.gemini/antigravity-cli/conversation_summaries.db` (`AGD_AGY_HOME` to override). Messages are rebuilt from its search table, so the log shows messages but not tool calls
- A running process is matched to its conversation by `--conversation` when given, otherwise by working directory and start time
- agy has no fork, so duplicating a running session resumes the same conversation

## LLM for summaries

The one-line card summaries are made with `claude -p --model haiku` by default. If you point agd at a local OpenAI-compatible `/chat/completions` server, the "One-line summary" setting in the settings screen (⚙) switches between Claude and the local model ("Off" stops summaries). The choice is saved in the config file.

```bash
export AGD_SUMMARY_URL=http://127.0.0.1:11434/v1   # Ollama
export AGD_SUMMARY_MODEL=gemma4:12b                 # both URL and model are required
export AGD_SUMMARY_BACKEND=local                    # default before you choose in the UI (claude if unset)
agd web
```

- Reasoning models may return an empty answer, so requests carry `reasoning_effort: "none"`. Set `AGD_SUMMARY_REASONING=` (empty) to omit it
- Summaries are stored in `~/.cache/agd/summaries.db`, so they survive when `search.db` is rebuilt after hitting its size cap

## Translation (opt-in)

When a card's content is in English, a "訳" button appears in its header and toggles between the original and a translation made by a local LLM.
It is enabled only when you point agd at an OpenAI-compatible `/chat/completions` server (Ollama, llama.cpp, LM Studio, ...); the text is sent only to that server.

```bash
export AGD_TRANSLATE_URL=http://127.0.0.1:11434/v1   # Ollama
export AGD_TRANSLATE_MODEL=hf.co/pfnet/plamo-3-translate-8b-GGUF:Q4_K_M  # default
export AGD_TRANSLATE_TARGET=ja                        # default
agd web
```

- In the detail view (including the right side of the split view), the header button translates the terminal screen, and each English reply in the conversation log gets its own button at the top right
- It translates the full-screen TUI's last reply when there is one, otherwise the terminal screen text. Code blocks are kept as they are
- The translation is a snapshot from when you pressed the button; if the content changes, a "translate again" link appears
- Models whose name contains `plamo` get the PLaMo Translate settings line; other models get a plain "output only the translation" instruction
- PLaMo Translate is under the PLaMo Community License; check its terms before commercial use
- The feature lives in `web/translate.ts` (server) and `web/public/translate.js` (UI). When disabled, the UI file is not loaded. To remove it, delete those two files and the few lines mentioning `translate` in `api.ts` and `app.js`

## MCP (opt-in)

MCP runs separately from the UI, using Streamable HTTP at `127.0.0.1:8790/mcp`:

```bash
export AGD_MCP=1
export AGD_MCP_PUBLIC_URL=https://mcp.example.com
export AGD_MCP_PASSPHRASE='replace-with-a-long-random-passphrase'
export AGD_MCP_WRITE=0  # default: read-only; set 1 to enable terminal input
export AGD_MCP_PORT=8790  # optional
agd web
```

Expose only this MCP port through an HTTPS reverse proxy or tunnel; keep the UI port private. `AGD_MCP_PUBLIC_URL` must be the public HTTPS origin (without `/mcp`). In ChatGPT, enable developer mode in **Settings → Apps/Connectors → Advanced settings**, create a custom connector/app with `https://mcp.example.com/mcp`, choose **OAuth** with dynamic client registration (DCR), and enter the passphrase on the agd authorization page. Start by testing `list_sessions`. Labels and availability depend on your ChatGPT workspace; see the [official setup guide](https://developers.openai.com/api/docs/guides/custom-mcp-server).

Read tools: `list_sessions`, `get_session`, `get_last_reply`. With `AGD_MCP_WRITE=1`, `send_message`, `answer_prompt`, `interrupt`, and `start_session` are also available. **Enabling writes lets an external client type into your terminals and approve prompts.** Writes are limited to 10/minute globally; `AGD_READONLY` also disables them. Existing remote sessions are supported; new sessions launch locally in existing directories under HOME. Session contents and prompt labels are untrusted data.

OAuth requires PKCE S256 and exact registered redirect URIs. Access tokens expire after one hour; rotating refresh tokens after 30 days. Only token hashes and registered client metadata are persisted in `~/.agd/mcp-tokens.json` (0600). Stop agd and remove this file to revoke all clients/tokens. The 0600 audit log, `~/.agd/mcp-audit.log`, contains message prefixes (200 characters) and terminal screen excerpts; protect it as sensitive data and manage its retention. Never enable proxy access logging of OAuth query strings or request bodies. Passphrase failures are limited by the direct peer IP; clients behind a tunnel share its loopback address. In-flight authorization pages/codes expire after five minutes and are lost on restart. MCP notifications/streaming are not provided; clients poll the read tools.

## Launch profiles

`POST /api/new` and the MCP `start_session` tool accept an optional `profile` name. Profiles are defined in `web/launch-profiles.ts`; the API accepts only the name, never raw arguments. `GET /api/launch-profiles` lists them.

- `codex-nomcp` (Codex only, local only): starts Codex with `--disable plugins --disable apps -c web_search=disabled` plus `-c mcp_servers.<name>.enabled=false` for **every** server that `codex mcp list --json` reports for the target directory and account. agd runs `mcp list` again with the final arguments and refuses to launch unless every server reports `enabled: false` (it also refuses on unsafe server names, timeouts or unreadable output). The response includes `disabledMcp`.
  - `-c 'mcp_servers={}'` does not work: Codex merges it into the existing table.
  - Command-line overrides make Codex run in embedded mode (without the shared background server), so the Codex CLI on agd's PATH itself must support your configured model. With codex-cli 0.164.0 `gpt-6.2-astra` failed with `model_not_found`; 0.171.0 worked.
  - Built-in MCP servers (`codex_tui` on 0.171, `codex_worktrees` on 0.164) cannot be disabled through config. They are local (threads and worktrees), but `list_threads` / `read_thread` can read other Codex sessions of the same account.

```sh
curl -s -H "Authorization: Bearer $AGD_TOKEN" -H 'Content-Type: application/json' \
  -d '{"agent":"codex","cwd":"~/path/to/project","profile":"codex-nomcp"}' http://127.0.0.1:8787/api/new
```

Verify after launch: `/mcp` in the TUI shows every configured server as `disabled (0 tools)` and only the built-in server above as connected; `/mcp verbose` lists its tools. Before launch you can reproduce the check with `codex <same arguments> mcp list --json`.

## Development

```bash
bun install          # dev dependencies only
bun run check        # typecheck + tests
```

`bun test` covers the pure logic (transcript parsing, prompt detection, tmux output parsing);
everything touching terminals is verified by hand. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

agd can type into your terminal sessions, so reaching its port is equivalent to shell access.
It binds to `127.0.0.1` and refuses to bind elsewhere without a token. See
[SECURITY.md](SECURITY.md) before exposing it to a network, and to report a vulnerability.

## License

[MIT](LICENSE)
