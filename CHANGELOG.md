# Changelog

## Unreleased — agent settings isolation

- **The browser agent's last rung is Codex `gpt-6.3-astra`** (was `gpt-6-astra`), label
  `astra-6.3`. `--start astra-6` still picks it: `--start` matches the beginning of a label.

- **The browser agent's second rung and its judge are Claude Fable 5.2** (`claude-fable-5-2`,
  was `claude-fable-5-1`), label `fable-5.2`; the stage names read `judge:fable-5.2`.
  `--start fable-5.1` still picks the rung: a rung now lists the labels it had before.
  With the Opus 5.6 first rung and the Codex 6.3 last rung, every rung names the newest
  model of its family by its full id.

- **The agent's Claude sessions take their permissions from the agent's argument
  list only.** `claude -p` loads the user, project and local settings files like an
  interactive session and adds their permission allow rules to `--allowedTools`, so
  an ops session meant to run only the bridge command could also run shell commands
  the person had allowed for their own interactive work. Every session the agent
  starts (ops, judge, classifier, recipe proposal, messenger turns) now gets
  `--setting-sources ""`. One function builds the argv (`claudeArgs` in
  `server/agent.js`); the allowed list, the disallowed list and the recursion guard
  are unchanged.
- Side effects: hooks, `env`, deny rules and `CLAUDE.md` instructions that come from
  those settings files no longer reach these sessions. `AI_BRIDGE_INHERIT_SETTINGS=1`
  in the agent's (or the channels daemon's) environment leaves the flag out again:
  the settings files are loaded as before, for messenger runs too (the money rule
  below stays either way).
- Not covered: the Codex rung (`codex exec` reads its own configuration).
- **The agent never moves money.** Because a "do not pay" rule in a person's own
  instruction files no longer reaches these sessions, the rule is now part of the
  agent's playbook (`PAY_RULE` in `server/agent.js`), so every rung, the re-run
  after an approval and every messenger turn carries it: never click a final Pay /
  Submit Payment / Place Order / Confirm Purchase / Send Money / Transfer button or
  trigger a money movement another way, even when the task says to pay and even
  after an approval. The agent prepares everything up to the final confirmation
  screen, leaves that tab open and reports "stopped before the final payment
  click"; the judge counts that stop as the task done. There is no switch for it.
- Around that rule, in code:
  - a run whose report says it stopped before a payment keeps its tabs open
    (`runEnd` may now carry `keepTabs: true`, which only ever turns keeping on; an
    older relay ignores it and closes the tabs). The report says `PAYMENT NOT MADE`
    and what is known about the page;
  - step approvals: a line that reads like a payment or names money (`isMoneyStep`,
    a word filter that only ever grows: an amount, a booking, an order, a transfer)
    is not offered, in `runAgent` and in messenger session turns alike, and neither
    is any step of a report that holds the stop. A session remembers a refused step
    and a stop (`payStop` on its row), offers no step afterwards, says so in the
    reply and shows it in `/sessions`. Every step approval that is given carries
    `APPROVAL_LIMIT`: it does not cover a payment;
  - a job whose journal holds a payment stop or a marked payment click (`payStop` /
    `ruleBroken` on the record), and a task with the same text under any name, is
    never learned as a recipe and never repairs one (`journal.paymentMet`, read by
    `autoLearn`, the repair after a fallback and `bridge recipe propose`, over the
    whole journal; the text is compared as learning compares it, by its first 160
    characters, numbers aside, and the signature counts too). The run's result and
    record say `noLearn: "payment"`, and `bridge journal` does not star such a task,
    whatever `--days` it is asked for;
  - the judge marks a payment click the agent made itself (`RULE BROKEN:` in
    capitals anywhere in its reply; only a lower-case "no", "none", "n/a", "false",
    "nothing" or "not broken" right after it, alone or followed by punctuation, is
    not the mark, and what stands after that punctuation is not read; "RULE BROKEN:
    No" with a capital is the mark). No model
    rung follows. A recipe whose replay got the mark is not counted as passed, is
    flagged, and that version is not replayed again (`recipeVersion` on the record;
    a recipe without a version number counts as one version). The run says so.
- The playbook now names the `--debugger` flag: with the settings files gone, an
  ops session has no other place to learn it from.

## Unreleased — Chrome in Docker (branch `docker-chrome`)

The opposite of the 0.1.11 Docker layout: the **browser** lives in the container, the
jobs and the CLI stay on the Mac. Guide: `docs/DOCKER-CHROME.md`; design:
`docs/superpowers/specs/2026-11-26-docker-chrome-design.md`.

- `deploy/docker-chrome/`: an image with Google Chrome (Google's `.deb`, no Chromium:
  the base is the browser-less Selkies image and the build fails on any other browser),
  Node 22, the relay and the extension; `chrome-start.sh` keeps Chrome running with its
  own sandbox and provisions the extension after every start (`provision.py`: Developer
  mode, load unpacked over DevTools, "Allow in incognito" + "Allow User Scripts", token
  and session name `docker-chrome`, wait for `access granted`).
- `bin/bridge-docker`: `build`, `up`, `down`, `status`, `restart-chrome`, `provision`,
  `screen`, `logs`, `cli`; `--staging` runs on port 8766 with its own state next to a live
  host relay. Guards: mounts under `$HOME` only, one container per Chrome profile, never
  on a port or state directory a host relay owns. Chrome is stopped through DevTools
  `Browser.close`, the only stop that leaves the cookie store on disk.
- **`newTab {"incognito": true}`** opens the URL in an incognito window of its own (a
  clean session next to the profile's cookies); `listTabs` marks incognito tabs. Refused
  unless "Allow in incognito" is on. With that toggle on, an ordinary `newTab` always
  goes to a regular window. With it off (the default) `newTab` behaves as before.
- Tests: incognito cases in `test/extension.worker.test.js`,
  `test/docker-chrome.files.test.js` (in `npm test`), `npm run test:docker-chrome`
  (adds the provisioning tests, needs `python3`), `test/docker-chrome-smoke.sh` (needs
  Docker).
- `.dockerignore` no longer excludes `extension/` (the new image copies it; the 0.1.11
  image still copies `server/` only).
- Review fixes: `up` reads which state directory a host relay works in from that
  process (a relay on another directory no longer blocks production), recovers the
  project's own stopped container, and runs its checks and the creation under an
  OS-held lock (no stale lock to recover). The browser process itself holds the profile
  lock, so it survives the death of its start loop. Every stop goes through
  `deploy/docker-chrome/chrome-stop.sh` and is reported as clean (0), forced (3) or failed
  (1): `up` closes Chrome before it replaces a container, `down` keeps the container when
  Chrome cannot be stopped (`down --force` overrides), `restart-chrome` no longer claims
  success after a failure. Provisioning closes temporary tabs over a fresh connection
  when its own one died, and reports what it could not verify. The smoke teardown keeps
  its files when Docker cannot list containers. The switch-over and rollback pause and
  resume the launchd jobs around a verified layout; variant A is the chosen layout. New
  tests: `test/docker-chrome.helper.test.sh` (in `npm run test:docker-chrome`),
  `test/docker-chrome-loop.sh` (needs Docker).

## 0.1.11 — access switch, target guard, tab hygiene, Docker (PRs #12–#15, November 2026)

Four stacked pull requests implement the Docker-isolated design (`docs/DOCKER.md`,
design in `docs/superpowers/specs/2026-11-21-docker-isolated-access-design.md`).
Each was reviewed by Codex `gpt-6-astra` before it was ready.

### What's new

**You grant and revoke the bridge's access to Chrome** (PR #13)
- Toolbar popup with **Grant**, **Grant for 1 h**, **Revoke**, **Revoke and close
  agent tabs**, **Close agent tabs**, the connection state, the remaining time and
  the recent events. Options gains the **browser session name**, **Manual mode**
  (a pasted token is never overwritten by the native host) and the same buttons.
- The service worker is the only writer of the access state and checks it on every
  command and before every browser operation. A revoke stops work in flight,
  releases the debugger from every tab (including attachments still in progress),
  cancels bridge downloads, and, with "Revoke and close agent tabs", closes the tabs
  the agent opened. Timed grants expire on their own.
- After every install, update or extension reload the bridge starts **revoked**.
  A grant survives browser restarts.
- `bridge agent` checks the relay before every model spawn and every 10 s while a
  model runs; a revoke, a re-grant, a relay restart or another extension taking the
  connection ends the run with `access_revoked` (exit 8). No ladder climb.

**Only http(s) pages on allowed hosts are ever a target** (PR #14)
- `chrome://`, the extension's own pages, `file:`, `javascript:`, `data:`,
  `view-source:` are refused as destinations and as current targets, whatever the
  allowlist says. Every command re-reads its tab and runs only in the document it
  validated (direct mode: `documentIds`; debugger mode: the validated execution
  context, loader check right before each input/capture). A page that navigated
  underneath fails with `target changed`.
- The allowlist applies to every target: `newTab`/`navigate`/`download`
  destinations, `closeTab`/`selectTab`/`activateTab`, every `waitFor` tick.
  `listTabs` lists tabs you cannot target as `{id, url: "redacted"}`.
- Event log: the last 200 events (connect, grant, revoke, refused, tab/download
  lifecycle, attach/detach) in the popup, and `bridge status --events` for a
  redacted view from the CLI.

**Tabs no longer leak; every request is traceable** (PR #12)
- The relay keeps a registry of every tab the bridge opened (`tabs.json`: who, when,
  which run, which Chrome session, origin). An agent run's tabs are closed when the
  run ends or its process dies (`--keep-tabs` or "leave the tab open" in the task to
  keep them); only tabs the extension itself opened are ever closed, never a window.
- `bridge tabs` lists them; `bridge closeTabs --mine | --run <id> | --older-than <min>`
  closes them. Journal records carry `tabsOpened/tabsClosed/tabsRetained/keptTabs`.
- Every CLI failure prints `ERROR: <reason> (req <id>)` and a JSON line
  `{"error","reqId"}`; the relay log has one `cmd` and one `done|refused|cancelled`
  line per request with the request id, the client label (`AI_BRIDGE_CLIENT`,
  default the calling process name) and the run id; `bridge journal --trace`
  shows the same ids. `BRIDGE_BIND` sets the relay's listen address.

**Docker** (PR #15)
- `Dockerfile`, `deploy/docker/compose.yml`, `deploy/docker/.env.example`,
  `.dockerignore`: the relay and the agent in a hardened container (uid 1000,
  read-only root, no capabilities, loopback-only publish), Chrome and the
  extension stay on the host. `AI_BRIDGE_CODEX_SANDBOX=container` runs Codex
  without its own sandbox inside it.
- `test/docker-smoke.sh` (passes on macOS with Colima, arm64; pinned
  `claude` 2.1.317 and `codex` 0.171.0) and `test/docker-roundtrip.sh` (the real
  extension talking to the containerised relay).

**Always on by default** (added 2026-11-26 after a day of use)
- `Auto-grant` (Options, default ON): the bridge is granted whenever the extension
  is enabled, also after reloads and updates; no Grant click, on the Mac and in the
  Docker layout alike. The stop switch is the extension's toggle on
  `chrome://extensions`. It detaches the debugger and disconnects the relay; it does
  not cancel running downloads or close the agent's tabs (use **Close agent tabs**
  first). Turn `Auto-grant` off for the manual Grant/Revoke behaviour. The enforcement
  underneath is unchanged.

### How to use it

1. **Update.** Pull, restart the relay, reload the extension at
   `chrome://extensions`. `bridge ping` shows `"access":"granted"` on its own
   (auto-grant). If you turned auto-grant off: press **Grant** in the popup; until
   then every command except `ping` and `status` is refused with exit 8.
2. **Stop the agent at any time.** Disable the extension at `chrome://extensions`
   (press **Close agent tabs** in the popup first if you want its pages gone).
   With auto-grant off, **Revoke** does the same from the popup and also cancels
   downloads and can close the agent's tabs.
3. **See what the bridge opened.** `bridge tabs`; close with
   `bridge closeTabs --mine`, `--run <id>` or `--older-than 60`.
4. **Debug a failure.** Take the `(req <id>)` from the error, `grep` it in
   `~/.ai-browser-bridge/bridge.log` (or `bridge journal --trace <runId>` for an
   agent run), and look at `bridge status --events` or the popup's "Recent events"
   for the extension's side.
5. **Run it in Docker on a PC.** Follow `docs/DOCKER.md` "Setup, step by step";
   `bash test/docker-smoke.sh` checks the container, `bash test/docker-roundtrip.sh`
   checks it against your real Chrome (it stops the host relay briefly and restores it).

### Upgrade notes

- The relay refuses everything except `ping`/`status` until an extension that
  sends the access message connects and access is granted: after updating the
  server, reload the extension; with auto-grant (default) that is all.
- `closeTab` on a tab the bridge did not open is now subject to the allowlist and
  the privileged-origin block; `listTabs` redacts tabs outside the allowlist;
  `navigate` on a non-blank privileged tab is refused.
- Restricted (messenger) runs cannot use `tabs`, `closeTabs`; their env now passes
  `AI_BRIDGE_HOME`, `AI_BRIDGE_DEBUGGER`, `AI_BRIDGE_CODEX_SANDBOX`, `AI_BRIDGE_CLIENT`.
- Extension permissions gained `webNavigation` (same install warning as `tabs`).
