# AI Browser Bridge

A minimal, open-source bridge that lets an **AI coding agent** (Claude Code, or any local
tool that can run a shell command) drive **your real, logged-in browser** — safely, on
localhost, with no cloud in the loop.

Born from a practical problem: an AI agent working in a terminal needed to download email
attachments, fill review forms, and drive web editors on sites the user was logged into.
OS-level input synthesis is platform-bound, steals window focus, and its
synthetic events are rejected by CSP-strict web apps and rich-text editors. This bridge
fixes all of that with three small pieces:

```
AI agent / your scripts          bridge server               Chrome extension
   `bridge <cmd>` CLI  ⇄  ws://127.0.0.1:8765 (token)  ⇄  service worker (MV3)
                                                             │ chrome.tabs / scripting
                                                             │ chrome.debugger  → trusted input, CSP-proof eval
                                                             │ chrome.downloads → authenticated downloads
```

## Why the `chrome.debugger` route matters

- **Trusted input.** `Input.dispatchMouseEvent` / `Input.insertText` produce events with
  `isTrusted: true` — rich editors (contenteditable, ProseMirror- and Slate-class apps) accept
  them where synthetic DOM events are ignored.
- **CSP-proof eval.** `Runtime.evaluate` works on pages whose Content-Security-Policy
  blocks injected `eval`.
- **No focus stealing.** Everything runs in background tabs (`newTab` opens with
  `active:false`); your work is never interrupted.
- **Your sessions, no re-login.** The extension lives in your normal profile, so webmail,
  dashboards, internal tools — anything you're logged into — just work. This also sidesteps
  Chrome 136+'s restriction on `--remote-debugging-port` with the default profile.
- **Cross-platform.** macOS, Windows, Linux — no OS-level input scripting or
  accessibility APIs required.

## Direct mode by default, debugger on approval

By default every command runs in **direct mode**: the extension drives the tab with
ordinary extension APIs and *never* attaches `chrome.debugger`, so there is no
DevTools session and no "… is debugging this browser" banner. `eval` runs through
`chrome.userScripts.execute()` in the page's MAIN world — Chrome's documented API
for user-supplied code (enable it once with **Allow User Scripts** on the extension
card, see [Install](#install)); `click`/`type`/`insertText`/`key` are emulated with
synthetic DOM events. Direct mode is lighter and is enough for most reading,
scraping and form work — at the cost of untrusted events (`isTrusted: false`) and
active-tab-only screenshots.

When you need the `chrome.debugger` route — trusted input for rich-text editors,
`pdf`, or background-tab screenshots — request it per command with **`--debugger`**.
Because attaching the debugger shows the browser banner, it requires **approval**,
resolved in this order:

1. `--debugger` flag on the call — pre-approved (works headless).
2. `AI_BRIDGE_DEBUGGER=1` in the environment — pre-approved (works headless).
3. Otherwise, if stdin is a TTY — an interactive `y/N` prompt.
4. Needed but not approved and no TTY — the command **fails fast** (exit 5)
   rather than silently attaching or hanging.

`pdf` and background-tab `screenshot` are CDP-only, so they always need approval.
(`--stealth` and `--no-stealth` from releases before 0.1.10 are still accepted as
aliases of the default and of `--debugger`.)

## Install

Short version (full first-time walkthrough with troubleshooting, background
service templates and Windows notes: **[docs/INSTALL.md](docs/INSTALL.md)**).
On a Mac, the easiest path is the **menu-bar app**: download the `.dmg` from the
[releases](https://github.com/legisus/ai-bridge/releases), drag to Applications,
open — it registers the native host, starts the server and guides you through
adding the extension ([details](docs/INSTALL.md#macos-app)). No Node.js? The
single-file `ai-bridge` binary (server, native host and CLI in one executable) is
on the same page: [Binary install](docs/INSTALL.md#binary-install-no-nodejs).

1. **Server** (Node ≥ 18):
   ```bash
   git clone https://github.com/legisus/ai-bridge.git && cd ai-bridge
   npm install
   npm start          # generates ~/.ai-browser-bridge/token on first run (chmod 600)
   ```
2. **Extension:** open `chrome://extensions` → enable *Developer mode* → *Load unpacked* →
   select the `extension/` folder.
3. **Provision:** `npm run register-host` registers a [native messaging host](docs/INSTALL.md#3-register-the-native-host)
   so Chrome can start the server and fetch the token by itself — then reload the
   extension and click *Details* → turn on **Allow User Scripts** (needed by `eval`
   in direct mode; Chrome 138+). No native host? Paste the token from
   `~/.ai-browser-bridge/token` into *Extension options* instead.
4. **Smoke test:**
   ```bash
   node server/cli.js ping
   # {"pong":true,"version":"0.1.10"}
   ```
   `connect failed` = server not running; `extension not connected` = token not saved
   or wrong — re-save Options, wait 30 s, retry.
5. **Keep it running:** not needed with the native host — Chrome starts the server
   on demand. Otherwise copy a template from `deploy/`, fix the paths, load it.

## Usage

```bash
bridge() { node /path/to/ai-bridge/server/cli.js "$@"; }

bridge listTabs
bridge newTab   '{"url":"https://example.com"}'               # opens in background
bridge newTab   '{"url":"https://example.com","newWindow":true}'  # own unfocused window (isolates activateTab)
bridge eval     '{"tabId":123,"code":"document.title"}'
bridge eval     '{"tabId":123}' --file scrape.js              # long scripts from a file
bridge click    '{"tabId":123,"x":420,"y":310}'               # trusted click at CSS px
bridge click    '{"tabId":123,"selector":".submit-btn"}'      # …or click an element by selector (no pixel math)
bridge insertText '{"tabId":123,"text":"Hello"}'              # trusted "paste" at caret
bridge type     '{"tabId":123,"text":"hello"}'                # real per-char keystrokes (autocomplete/React widgets)
bridge key      '{"tabId":123,"key":"Enter"}'
bridge key      '{"tabId":123,"key":"v","modifiers":4,"commands":["paste"]}'  # native paste from the clipboard
bridge waitFor  '{"tabId":123,"selector":"#results"}'         # poll until an element appears
bridge waitFor  '{"tabId":123,"code":"document.readyState==='"'"'complete'"'"'"}'  # …or a JS condition
bridge scroll   '{"tabId":123,"bottom":true}'                 # also: {selector}, {top}, {dx,dy}
bridge download '{"url":"https://.../file.pdf","filename":"file.pdf"}'   # uses your cookies
bridge pdf      '{"tabId":123}' --out page.pdf
bridge screenshot '{"tabId":123}' --out page.png
bridge selectTab '{"tabId":123}'                              # activate tab, don't focus its window
bridge activateTab '{"tabId":123}'                            # activate tab AND bring its window to front
bridge status                                                 # version + which tabs are attached
bridge closeTab '{"tabId":123}'
bridge detach   '{"tabId":123}'                               # release debugger + clear the tab indicator
bridge detachAll                                              # release every attached tab in one call
bridge reloadExtension                                        # reload the extension after a git pull (no chrome://extensions visit)
```

For an AI agent, the contract is simple: every command is one shell invocation that
prints JSON to stdout and exits non-zero on failure.

## Record a browser window with sound (macOS app)

For video manuals the **AI Browser Bridge** menu-bar app records one window with ScreenCaptureKit
(real cursor, Retina pixels, H.264 + AAC, written to disk as it goes — hours-long recordings are fine):

```bash
bridge recordStart '{"window":"app=Google Chrome","fps":30,"audio":true,"cursor":true}'   # → {"recId":"rec-ab12cd34",…}
bridge mark        '{"recId":"rec-ab12cd34","label":"Open the Settings page"}'          # step label for the voice-over
# …drive the browser: click / type / key / navigate are journaled automatically…
bridge recordStatus
bridge recordStop  '{"recId":"rec-ab12cd34"}' --out manual.mp4    # → manual.mp4 + manual.mp4.steps.json
```

- `area`: `"content"` (**default**) records only the page — the tab strip, address bar, bookmarks and the
  “started debugging” bar are cut off with ScreenCaptureKit's `sourceRect`; `"window"` records the whole window.
  For `content` the CLI measures the page through the tab (`innerWidth/innerHeight/outerWidth/outerHeight`
  via the size of a visible-tab screenshot — no User Scripts, no debugger needed; fallback: `eval` of
  `innerHeight/outerHeight`, which needs “Allow User Scripts” or `--debugger`) and crops everything above the
  viewport (+1 px) from the top. The tab must be the visible one of its window (`activateTab`). **The crop is fixed at start**: resizing the window during a recording does not recompute
  it, so set the window size *before* `recordStart`. Keep page zoom at 100 % and DevTools undocked.
- `window`: a substring of the window title, or `app=<name>` (default `app=Google Chrome`, the active
  Chrome window). `{"tabId":N}` instead of `window` finds the window by that tab's title.
- `manual.mp4.steps.json` lists `mark` labels plus every bridge `click`/`type`/`key`/`navigate`/`scroll`
  (selector, url, key, text *length* — typed text is never stored) with `t` / `end` in seconds from the
  start of the video. Use it to lay the voice-over over the steps. The relay (`ai-bridge serve`) must be
  the build that contains this feature; restart a long-running server after updating.
- Moving or resizing the window does not break the recording (the stream follows the window; a resized
  window is scaled into the frame size fixed at start, aspect ratio kept). Closing it ends the recording
  with the file intact; `recordStop` still returns it.
- **Audio** is the sound of the *application* that owns the window (all Chrome tabs/windows, not other apps,
  not this app's own sound). ScreenCaptureKit cannot isolate a single tab. Mute other tabs for a clean track.
- **Permission, once, for the app** (not the terminal, not Claude): *System Settings → Privacy & Security →
  Screen & System Audio Recording → AI Browser Bridge*. The first `recordStart` triggers the system prompt;
  without it the command fails with exit code 7 and this path in the message. macOS ties the grant to the
  app's code signature — an ad-hoc rebuild (`macos/build-app.sh`) may need the switch turned off/on again;
  a Developer-ID-signed release keeps it.
- **Native popups are not recorded.** A `<select>` dropdown, autofill/permission bubbles and other Chrome
  popups are separate macOS windows, and a single-window capture contains only that one window (not verified
  on a live dropdown: synthetic mouse events need an Accessibility grant that the test machine did not have).
  For manuals: avoid opening native dropdowns on camera — set the value with `eval`/`click` on a custom
  widget, or use `<select size=…>`/in-page menus. If a popup must be shown, the workaround is a display
  capture with a crop to the page (`SCContentFilter(display:…)` + `sourceRect`, not implemented yet; it records
  everything visible on that display, so keep it clear of other windows).
- The window must be **visible and not covered**: Chrome stops painting occluded windows, so the recording would show an empty page. Open the page in its own window (`newTab` with `newWindow:true`) and `activateTab` it before `recordStart`.
- The `.mp4` is moved to `--out` by the CLI (so the app never needs access to Documents/Desktop).

## Record the screen without the CLI — the toolbar panel, the menu bar, Google Meet calls

- **Toolbar panel** (click the extension icon): pick what to record like a browser's "share your screen"
  dialog — *This Chrome window* (default, optionally the page only), *Window* (a grid of live previews of
  every window) or *Entire screen* (a preview per display); *Window sound* and *Microphone* switches;
  *Record*. While recording: a timer and *Stop and save*. Files go to `~/Documents/Screen Recordings/`.
- **Menu-bar menu** of the app: *Record this window* (the window in front when the menu opened), *Record
  window ▸*, *Record entire screen*, *Microphone in recording*, *Stop and save*, with a timer in the bar.
- **Google Meet**: on every join the call page offers to record it; *No thanks* folds the offer into a
  pill that brings it back. The recording stops itself when you leave the call and lands in
  `~/Documents/Meet Recordings/<date> <title> (<code>).mp4`. The microphone (macOS 15+) is a second track
  the app mixes into the sound with ffmpeg.

### Meet calls → a Telegram group, with a summary

Options page → *Записи звонков → Telegram*: a rule per meeting link → a group (found with *Find groups*
once the bot is in it) or a topic (paste the topic's *Copy link*, `https://t.me/c/<chat>/<topic>`),
with two switches: *send the video* and *summary after the call*.

- The bot token is read from the environment, `TELEGRAM_BOT_TOKEN`, or `~/.ai-browser-bridge/.env`
  (`TELEGRAM_BOT_TOKEN=123:abc`) — never stored by the extension; rules live in
  `~/.ai-browser-bridge/telegram.json`.
- A bot may upload ≤ 50 MB a file: a bigger recording is re-encoded (720p, 10 fps, the best bitrate that
  fits) and goes as ONE video up to ~47 minutes; a longer call is cut into the fewest equal parts
  (an hour → 2). The original stays on disk.
- **Summary**: the sound is transcribed on the Mac with whisper.cpp (`brew install whisper-cpp`, models
  `ggml-large-v3-turbo-q5_0.bin` + `ggml-silero-v5.1.2.bin` in `~/.ai-browser-bridge/models/`; Metal + VAD:
  a one-hour call takes ~2 minutes), then the `claude` CLI writes *what was discussed / agreed / tasks /
  epics and ideas / open questions*. `<name>.transcript.txt` and `<name>.summary.md` are filed next to the
  recording; the summary goes to the topic as a message, the transcript as a file.
- Sending is automatic, without review: whatever is on screen or said in the call reaches the group.

## Agent mode — hand it a whole task

Instead of driving the bridge command-by-command, you can hand it a complete task
and let the built-in **token-saver agent** do the driving:

```bash
bridge agent "open https://example.com and report the page title and first heading"
bridge agent "…" --timeout 600000 --verbose
```

It spawns headless Claude Code sessions (`claude -p`) and walks an escalation
ladder: a cheap model attempts the task first, a strong model judges the evidence,
and only on failure does a stronger model retry —

```
ops: Opus 5.5       → judge (Fable 5.1) → pass? done
ops: Fable 5.1      → judge (Fable 5.1) → pass? done
ops: Codex Astra 6  → judge (Fable 5.1) → final verdict   (needs the `codex` CLI; skipped with an error otherwise)
```

The judge only ever sees the task plus the ops session's short evidence report —
never the full browsing transcript — so the expensive model's token spend stays
minimal. The command prints the verdict, the evidence report, and a per-stage
token/cost summary, and exits 0 only on a pass.

Requirements & notes:

- **[Claude Code](https://docs.anthropic.com/en/docs/claude-code) must be
  installed and logged in** — usage bills to your existing Claude subscription.
- The agent pings the bridge before spending any model tokens, and fails fast if
  the server or extension is down.
- Give it a complete, self-contained task description: URLs, credentials context
  ("I'm already logged in"), and what "done" looks like.
- Default timeout is 10 minutes per stage (`--timeout` is in ms).
- The ops sessions are confined to bridge CLI calls (`--allowedTools`), and a
  recursion guard stops them from invoking `bridge agent` themselves.

## Concurrency

The server is a many-CLI → single-extension relay. Any number of CLI clients can
connect at once; each request carries a random id and its response is routed back to
the CLI that sent it, so concurrent clients never cross wires.

The scaling axis is **tabs, not throughput** — everything funnels through one browser
and one extension. The rule that keeps concurrency safe:

- **One CLI per tab.** Driving N *different* tabs from N parallel CLI calls works
  cleanly — each tab attaches its own debugger session independently.
- **Don't point two clients at the same tab.** Concurrent trusted input (`click`,
  `insertText`, `key`) on one tab interleaves into garbage, and — before v0.1.2 —
  simultaneous *first* commands on a not-yet-attached tab could race the debugger
  attach (`Another debugger is already attached`). v0.1.2 dedupes that attach, but
  same-tab writes are still logically single-writer: serialize them.

## Use from Claude Code

One command writes the `CLAUDE.md` block that teaches Claude Code every command,
with this machine's CLI path filled in (no pasting):

```bash
npm run claude-md            # appends to ~/.claude/CLAUDE.md — or: node server/cli.js claude-md
node server/cli.js claude-md --project   # ./CLAUDE.md of the current project only
node server/cli.js claude-md --print     # just show the block
```

See **[docs/CLAUDE-CODE.md](docs/CLAUDE-CODE.md)** for the block itself, plus
permission and troubleshooting notes. Once added, you can ask things like *"open the dashboard tab and screenshot
the error"* and the agent composes the CLI calls itself.

## Security model

Full policy: [PRIVACY.md](PRIVACY.md). Read this before installing — the extension can act as *you* on any site you're logged into.

- The server binds **127.0.0.1 only**; nothing is reachable from the network.
- Every client must present the **token** from `~/.ai-browser-bridge/token`
  (created `chmod 600`). Without it, sockets are dropped.
- Optional **host allowlist** (extension Options): restrict commands to named domains
  and their subdomains. Empty list = allow all — set it if you want defense in depth.
- Every command is **logged** to `~/.ai-browser-bridge/bridge.log`.
- Commands run in **direct mode by default** (no debugger, no banner). The
  `chrome.debugger` route is opt-in via `--debugger` and gated behind approval —
  see [Direct mode by default, debugger on approval](#direct-mode-by-default-debugger-on-approval).
- Chrome shows its native **"… is debugging this browser"** banner whenever the
  debugger is attached — so whenever you *do* approve `--debugger`, you always see
  that trusted-input mode is active. Clear it with `detach` (one tab) or
  `detachAll` (every attached tab). Idle tabs also auto-detach after `idleDetachMs`
  (default 2 min; set in Options), so banners never pile up. (The banner is
  browser-enforced and can't be hidden from an extension; that's the point.)
- **Per-tab activity indicator** (on by default, toggle in Options): a thin neon
  frame with colors flowing around the page edge, plus a small color-shifting glow
  badge on the tab's favicon, mark exactly which tabs the agent is driving —
  finer-grained than the global banner. The original favicon is restored and the
  frame removed on `detach`.
- No analytics, no telemetry, no external requests of any kind.

## Test

```bash
npm test    # spins up the server, a simulated extension, and the real CLI; asserts round-trips
```

## Project layout

```
extension/    Manifest V3 extension (service worker + options page)
server/       relay server (server.js), CLI client (cli.js), token-saver agent (agent.js),
              native messaging host (native-host.js) + its registrar (register-native-host.js),
              main.js = dispatcher for the single-executable build
scripts/      build-sea.js — Node SEA build of the `ai-bridge` binary (npm run build:sea)
macos/        menu-bar app (Swift/AppKit; Recorder.swift = ScreenCaptureKit window recorder) + build-app.sh → .app and .dmg (npm run build:mac)
deploy/       launchd / systemd templates to run the server as a background service
docs/         INSTALL.md (first-time setup) and CLAUDE-CODE.md (Claude Code integration)
test/         protocol round-trip, agent ladder, native-host, recording-journal, recorder, Telegram, summary and binary tests
```

## Contributing

Improvements welcome — new CDP-backed commands, a Firefox port, reliability fixes.
See **[CONTRIBUTING.md](CONTRIBUTING.md)** for dev setup, the two-layer test
suite, and the security ground rules every PR must preserve.

## License

MIT © 2026 [Mykola Bielousov](https://scholar.google.com/citations?user=dOwVd0sAAAAJ)
