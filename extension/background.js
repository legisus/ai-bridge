// AI Browser Bridge — extension service worker.
// Maintains a WebSocket to the local bridge server and executes commands
// against chrome.* APIs.
//
// Direct mode (params.direct === true — the CLI default): the command is
// executed with ordinary extension APIs and never attaches chrome.debugger.
// eval runs through chrome.userScripts.execute() in the page's MAIN world
// (the documented API for running user-supplied code; the user enables it once
// with the "Allow User Scripts" toggle on the extension card); click / type /
// insertText / key are emulated with synthetic DOM events. No DevTools session,
// no "…is debugging this browser" banner, less overhead — at the cost of
// untrusted events (isTrusted:false) and active-tab-only screenshots.
//
// Debugger mode (params.direct === false — the CLI's --debugger, approved by
// the user): trusted input and eval go through chrome.debugger (DevTools
// protocol), which rich-text editors and CSP-strict apps require, plus pdf and
// background-tab screenshots. Chrome shows its banner while it is attached.

const DEFAULTS = { port: 8765, token: "", allowlist: [], indicator: true, idleDetachMs: 120000, provisionedBy: "" };

let ws = null;
let attached = new Set(); // tabIds with debugger attached
const attaching = new Map(); // tabId -> in-flight attach promise (dedupes concurrent first-touch)
const lastActivity = new Map(); // tabId -> last command timestamp (for idle auto-detach)

// ---------- config ----------

async function config() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

// ---------- connection ----------

const NATIVE_HOST = "com.ai_bridge.host";
let lastProvisionAttempt = 0;

// Ask the native messaging host (server/native-host.js, registered with
// `npm run register-host`) for the token and port. The host also starts the
// relay server if it is not running. Silently a no-op when no host is
// registered — the manual Options-page path keeps working.
function provisionViaNativeHost(reason) {
  const now = Date.now();
  if (now - lastProvisionAttempt < 15000) return;   // throttle: once per 15 s
  lastProvisionAttempt = now;
  let port;
  try { port = chrome.runtime.connectNative(NATIVE_HOST); } catch { return; }
  port.onMessage.addListener(async (msg) => {
    if (!msg || msg.type !== "hello" || !msg.token) return;
    const cfg = await config();
    const changed = cfg.token !== msg.token || cfg.port !== msg.port;
    await chrome.storage.local.set({ token: msg.token, port: msg.port, provisionedBy: "native-host", provisionedAt: now });
    try { port.disconnect(); } catch {}
    if (changed || !ws) { try { ws && ws.close(); } catch {} ws = null; connect(); }
  });
  port.onDisconnect.addListener(() => {
    // Reading lastError marks it handled. It is "Specified native messaging
    // host not found." when nothing is registered — expected on a manual
    // install; the Options-page path still works.
    void chrome.runtime.lastError;
  });
}

let connecting = false; // guards the async gap before `ws` is assigned

async function connect() {
  if (connecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  connecting = true;
  let cfg;
  try { cfg = await config(); } finally { connecting = false; }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (!cfg.token) { provisionViaNativeHost("no token"); return; } // not provisioned yet — native host, or paste in Options
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${cfg.port}`);
  } catch (e) {
    provisionViaNativeHost("socket error");
    return;
  }
  ws = sock;
  let opened = false;
  sock.onopen = () => {
    opened = true;
    sock.send(JSON.stringify({ type: "auth", role: "extension", token: cfg.token }));
  };
  sock.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "auth" && msg.ok) { sock.__authed = true; return; }
    if (msg.type === "ext-response") { settleExtRequest(msg); return; }
    if (msg.type !== "command") return;
    let reply;
    try {
      const result = await handle(msg.cmd, msg.params || {});
      reply = { type: "response", id: msg.id, ok: true, result };
    } catch (e) {
      reply = { type: "response", id: msg.id, ok: false, error: String(e && e.message || e) };
    }
    try { sock.send(JSON.stringify(reply)); } catch {}
  };
  sock.onclose = () => {
    // Only the socket we currently own may clear `ws` and schedule a retry.
    // A superseded socket (the server closes the previous extension socket
    // when a new one authenticates) must not knock out the live one.
    if (ws !== sock) return;
    ws = null;
    if (!opened) {
      // Never opened → server is down (or the token is stale). Chrome logs one
      // ERR_CONNECTION_REFUSED for this attempt; don't add more by retrying
      // blindly every second — let the native host start the server / refresh
      // the token (its hello calls connect()), with the 24 s alarm as backstop.
      provisionViaNativeHost("connect failed");
      return;
    }
    setTimeout(connect, 1000); // server restarted or superseded us: quick reconnect while SW is alive
  };
  sock.onerror = () => { try { sock.close(); } catch {} };
}

chrome.alarms.create("reconnect", { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "reconnect") { connect(); idleDetachSweep(); recSweep(); tgSweep(); } });
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();

// ---------- allowlist ----------

async function assertAllowed(tabId) {
  const cfg = await config();
  if (!cfg.allowlist || cfg.allowlist.length === 0) return; // empty = allow all (see README)
  const tab = await chrome.tabs.get(tabId);
  const host = (() => { try { return new URL(tab.url).hostname; } catch { return ""; } })();
  const ok = cfg.allowlist.some((pat) =>
    pat === "*" || host === pat || host.endsWith("." + pat)
  );
  if (!ok) throw new Error(`host "${host}" not in allowlist`);
}

// ---------- debugger helpers ----------

async function dbgAttach(tabId) {
  if (attached.has(tabId)) return;
  // Dedupe concurrent first-touch: several commands hitting the same not-yet-attached
  // tab at once must share ONE attach, or Chrome rejects the extras with
  // "Another debugger is already attached". Later callers await the same promise.
  let p = attaching.get(tabId);
  if (!p) {
    p = chrome.debugger.attach({ tabId }, "1.3")
      .then(() => { attached.add(tabId); return setIndicator(tabId, true); })
      .finally(() => { attaching.delete(tabId); });
    attaching.set(tabId, p);
  }
  return p;
}

chrome.debugger.onDetach.addListener((src) => { if (src.tabId) { attached.delete(src.tabId); attaching.delete(src.tabId); lastActivity.delete(src.tabId); setIndicator(src.tabId, false); } });
chrome.tabs.onRemoved.addListener((tabId) => { attached.delete(tabId); attaching.delete(tabId); lastActivity.delete(tabId); });

function dbg(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params || {});
}

// Detach one tab: release the debugger, clear its indicator and activity record.
async function detachTab(tabId) {
  if (attached.has(tabId)) {
    try { await chrome.debugger.detach({ tabId }); } catch (e) { /* already gone */ }
    attached.delete(tabId);
  }
  lastActivity.delete(tabId);
  await setIndicator(tabId, false);
}

// Auto-detach tabs left idle past `idleDetachMs`, so debugger banners never pile
// up on tabs the agent is done with. Runs on the reconnect alarm (~every 24s).
// A later command simply re-attaches — the per-tab lock keeps that safe.
async function idleDetachSweep() {
  const ms = (await config()).idleDetachMs;
  if (!ms || ms <= 0) return;
  const now = Date.now();
  for (const tabId of [...attached]) {
    if (now - (lastActivity.get(tabId) || 0) > ms) await detachTab(tabId);
  }
}

// ---------- visual indicator ----------

// An animated neon frame + title dot on tabs the agent is actively driving, so autonomous
// work is visible per-tab — more granular than Chrome's global debugger banner
// (it shows WHICH tabs are live). Toggle via the "indicator" option; removal
// always runs regardless of the flag so nothing is left stuck on.
async function setIndicator(tabId, on) {
  if (on && !(await config()).indicator) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (on) => {
        const ID = "__ai_bridge_frame__";
        const STYLE_ID = "__ai_bridge_frame_style__";
        let el = document.getElementById(ID);
        let st = document.getElementById(STYLE_ID);
        if (on) {
          if (!st) {
            st = document.createElement("style");
            st.id = STYLE_ID;
            st.textContent =
              "@property --__ai_bridge_a__{syntax:'<angle>';inherits:false;initial-value:0deg}" +
              "#" + ID + "::before,#" + ID + "::after{content:'';position:absolute;inset:0;border-radius:inherit;" +
              "border:3px solid transparent;" +
              "background:conic-gradient(from var(--__ai_bridge_a__),#00e5ff,#8b5cf6,#ff2ec4,#22ffb2,#00e5ff) border-box;" +
              "-webkit-mask:linear-gradient(#000 0 0) padding-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;" +
              "mask:linear-gradient(#000 0 0) padding-box,linear-gradient(#000 0 0);mask-composite:exclude;" +
              "animation:__ai_bridge_snake__ 5s linear infinite}" +
              "#" + ID + "::after{border-width:4px;filter:blur(16px);opacity:.55}" +
              "@keyframes __ai_bridge_snake__{to{--__ai_bridge_a__:360deg}}";
            (document.documentElement || document.body).appendChild(st);
          }
          if (!el) {
            el = document.createElement("div");
            el.id = ID;
            (document.documentElement || document.body).appendChild(el);
          }
          el.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;border-radius:14px";
          if (!window.__aiBridgeFav) {
            const orig = [...document.querySelectorAll('link[rel~="icon"]')];
            const srcHref = (orig.find((l) => l.href) || {}).href || location.origin + "/favicon.ico";
            orig.forEach((l) => l.remove());
            const link = document.createElement("link");
            link.rel = "icon";
            (document.head || document.documentElement).appendChild(link);
            const c = document.createElement("canvas");
            c.width = c.height = 32;
            const ctx = c.getContext("2d");
            let hue = 190;
            let logo = null;
            const img = new Image();
            img.crossOrigin = "anonymous";
            img.onload = () => { logo = img; };
            img.src = srcHref;
            const draw = () => {
              ctx.clearRect(0, 0, 32, 32);
              if (logo) ctx.drawImage(logo, 0, 0, 32, 32);
              const g = ctx.createRadialGradient(22, 22, 1, 22, 22, 10);
              g.addColorStop(0, "hsl(" + hue + " 100% 80%)");
              g.addColorStop(0.6, "hsl(" + hue + " 100% 55%)");
              g.addColorStop(1, "hsl(" + hue + " 100% 55% / 0)");
              ctx.fillStyle = g;
              ctx.beginPath();
              ctx.arc(22, 22, 10, 0, Math.PI * 2);
              ctx.fill();
              try { link.href = c.toDataURL("image/png"); }
              catch (e) { if (logo) { logo = null; draw(); } } // cross-origin logo tainted the canvas — badge only
            };
            draw();
            window.__aiBridgeFav = { orig, link };
            window.__aiBridgeFavTimer = setInterval(() => { hue = (hue + 12) % 360; draw(); }, 400);
          }
        } else {
          if (el) el.remove();
          if (st) st.remove();
          if (window.__aiBridgeTitle != null) { document.title = window.__aiBridgeTitle; window.__aiBridgeTitle = null; }
          if (window.__aiBridgeFavTimer) { clearInterval(window.__aiBridgeFavTimer); window.__aiBridgeFavTimer = null; }
          if (window.__aiBridgeFav) {
            window.__aiBridgeFav.link.remove();
            for (const l of window.__aiBridgeFav.orig) (document.head || document.documentElement).appendChild(l);
            window.__aiBridgeFav = null;
          }
        }
      },
      args: [on],
    });
  } catch (e) { /* injection blocked on chrome://, PDF viewer, etc. — non-fatal */ }
}

// Resolve a CSS selector to its viewport-center coordinates (CSS px), scrolling it
// into view first — lets click target elements by selector with no pixel math.
async function selectorCenter(tabId, selector) {
  await dbgAttach(tabId);
  const r = await dbg(tabId, "Runtime.evaluate", {
    expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: "center", inline: "center" }); const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`,
    returnByValue: true,
  });
  return (r.result && r.result.value) || null;
}

// Run a self-contained fn(arg) in the page. Prefers chrome.scripting (no debugger
// banner); if the page blocks injection (about:blank, chrome://, the Web Store),
// falls back to CSP-proof debugger eval. fn must not close over outer variables.
async function pageRun(tabId, fn, arg, noDebugger) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: fn, args: [arg] });
    return res && res.result;
  } catch (e) {
    if (noDebugger) throw e; // direct mode: never fall back to the debugger
    await dbgAttach(tabId);
    const r = await dbg(tabId, "Runtime.evaluate", { expression: `(${fn.toString()})(${JSON.stringify(arg)})`, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result && r.result.value;
  }
}

// Chrome allows ~2 captureVisibleTab calls per second for the whole browser
// (MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND). Parallel automations trip that,
// so direct screenshots go through a FIFO pacer that spaces calls ≥ 520 ms
// apart — no call is wasted on a guaranteed quota error and callers are served
// in order. The catch/retry below is only a safety net for edge timing.
const CAPTURE_GAP_MS = 520;
let captureQueue = Promise.resolve();
let lastCaptureAt = 0;
function pacedCapture(windowId) {
  const run = async () => {
    const wait = lastCaptureAt + CAPTURE_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    for (let attempt = 0; ; attempt++) {
      try {
        lastCaptureAt = Date.now();
        return await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
      } catch (e) {
        if (!/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/.test(String(e && e.message || e)) || attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, CAPTURE_GAP_MS));
      }
    }
  };
  const p = captureQueue.then(run, run);
  captureQueue = p.catch(() => {});
  return p;
}

// ---------- direct-mode (no-debugger) helpers ----------
// All of these use chrome.scripting only — they never attach the debugger, so
// no DevTools session is opened and no banner is shown. Injected functions must be
// self-contained (no closures over outer variables).

// Evaluate a user-supplied code string in the page's MAIN world through
// chrome.userScripts.execute() — the documented API for user-provided code
// (no eval, no remotely hosted code in the extension context). The user enables
// it once via "Allow User Scripts" on the extension card (Chrome 138+) or
// Developer mode (Chrome 135–137). Promises are awaited; the completion value
// of the script is returned, like Runtime.evaluate.
const USER_SCRIPTS_HELP = 'User Scripts API is not enabled for AI Browser Bridge: open chrome://extensions, click Details on the extension, turn on "Allow User Scripts" (Chrome 138+) or Developer mode (Chrome 135–137) — or add --debugger for this call';
async function directEval(tabId, code) {
  if (!chrome.userScripts || typeof chrome.userScripts.execute !== "function") throw new Error(USER_SCRIPTS_HELP);
  let results;
  try {
    results = await chrome.userScripts.execute({
      target: { tabId },
      js: [{ code: String(code) }],
      world: "MAIN",
      injectImmediately: true,
    });
  } catch (e) {
    throw new Error(`direct eval failed: ${e && e.message || e}`);
  }
  const res = results && results[0];
  if (res && res.error) throw new Error(`direct eval: ${res.error.message || res.error}`);
  return res && res.result;
}

// Run a fixed, self-contained fn(arg) via chrome.scripting (no debugger, no
// eval — CSP-safe). Default ISOLATED world is enough: page listeners still
// receive events dispatched here (one shared DOM); only event.isTrusted differs.
async function directRun(tabId, fn, arg) {
  const [res] = await chrome.scripting.executeScript({
    target: { tabId }, func: fn, args: [arg === undefined ? null : arg],
  });
  return res && res.result;
}

// Synthetic click on a selector's element (found + scrolled in-page) or the
// element at viewport point (x,y). Dispatches the full pointer/mouse sequence
// plus focus, so page handlers fire as they would for a real click.
function __directClick(o) {
  let el, x = o.x, y = o.y;
  if (o.selector) {
    el = document.querySelector(o.selector);
    if (!el) return { error: "selector not found: " + o.selector };
    el.scrollIntoView({ block: "center", inline: "center" });
    const b = el.getBoundingClientRect();
    x = b.left + b.width / 2; y = b.top + b.height / 2;
  } else {
    el = document.elementFromPoint(x, y);
    if (!el) return { error: "no element at point (" + x + "," + y + ")" };
  }
  const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0 };
  try { el.focus && el.focus(); } catch (e) {}
  el.dispatchEvent(new PointerEvent("pointerdown", { ...base, pointerId: 1, isPrimary: true }));
  el.dispatchEvent(new MouseEvent("mousedown", base));
  el.dispatchEvent(new PointerEvent("pointerup", { ...base, pointerId: 1, isPrimary: true }));
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
  return { ok: true, x: Math.round(x), y: Math.round(y) };
}

// Insert text at the caret of the focused element (paste-equivalent), via
// execCommand then a native-setter + input-event fallback.
function __directInsert(o) {
  const el = document.activeElement;
  if (!el) return { error: "no active element to insert into" };
  const text = o.text || "";
  try { el.focus && el.focus(); } catch (e) {}
  try { if (document.execCommand("insertText", false, text)) return { ok: true }; } catch (e) {}
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
    : el instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
  if (proto) {
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, (el.value || "") + text);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    return { ok: true };
  }
  if (el.isContentEditable) {
    el.textContent = (el.textContent || "") + text;
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
    return { ok: true };
  }
  return { error: "unsupported element for insertText" };
}

// keyCode/which for the legacy handlers many composers still gate Enter on —
// the KeyboardEvent constructor ignores both, so they're defined explicitly.
const __KEYCODES = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, " ": 32, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35 };

// Synthetic key press (keydown/keypress/keyup) on the focused element.
function __directKey(o) {
  const el = document.activeElement || document.body;
  const key = o.key, code = o.code || key, m = o.modifiers || 0;
  const KC = o.keycodes;
  const kc = KC[key] != null ? KC[key] : (key && [...key].length === 1 ? key.toUpperCase().charCodeAt(0) : 0);
  const mk = (type) => {
    const e = new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true, composed: true,
      altKey: !!(m & 1), ctrlKey: !!(m & 2), metaKey: !!(m & 4), shiftKey: !!(m & 8) });
    Object.defineProperty(e, "keyCode", { get: () => kc });
    Object.defineProperty(e, "which", { get: () => kc });
    return e;
  };
  el.dispatchEvent(mk("keydown"));
  el.dispatchEvent(mk("keypress"));
  el.dispatchEvent(mk("keyup"));
  return { ok: true };
}

// Synthetic per-character typing — keydown + value update + input + keyup per
// char, the sequence autocomplete / React widgets listen for.
async function __directType(o) {
  const el = document.activeElement;
  if (!el) return { error: "no active element to type into" };
  try { el.focus && el.focus(); } catch (e) {}
  const text = String(o.text == null ? "" : o.text), delay = o.delay || 0;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
    : el instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
  const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value").set : null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const ch of text) {
    const kc = ch.toUpperCase().charCodeAt(0);
    const mk = (type) => {
      const e = new KeyboardEvent(type, { key: ch, code: "Key" + ch.toUpperCase(), bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(e, "keyCode", { get: () => kc });
      Object.defineProperty(e, "which", { get: () => kc });
      return e;
    };
    el.dispatchEvent(mk("keydown"));
    if (setter) { setter.call(el, (el.value || "") + ch); el.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch, inputType: "insertText" })); }
    else if (el.isContentEditable) { try { document.execCommand("insertText", false, ch); } catch (e) { el.textContent = (el.textContent || "") + ch; } }
    el.dispatchEvent(mk("keyup"));
    if (delay) await sleep(delay);
  }
  return { ok: true, typed: [...text].length };
}

// ---------- commands ----------

async function handle(cmd, p) {
  // Record activity so the idle sweep leaves actively-driven tabs attached.
  if (p && p.tabId != null) lastActivity.set(p.tabId, Date.now());
  switch (cmd) {
    case "reloadExtension":
      // Reload this extension so an updated extension/ folder takes effect
      // (same as the reload icon on chrome://extensions). The socket drops;
      // the new service worker reconnects within a second.
      setTimeout(() => chrome.runtime.reload(), 50);
      return { ok: true, reloading: true };

    case "ping":
      return { pong: true, version: chrome.runtime.getManifest().version };

    case "listTabs": {
      const tabs = await chrome.tabs.query({});
      return tabs.map((t) => ({
        id: t.id, windowId: t.windowId, active: t.active,
        url: t.url, title: t.title,
      }));
    }

    case "newTab": {
      // active:false → opens in background, never steals the user's focus.
      // newWindow:true → its own (unfocused) window, so later activateTab calls
      // never change the active tab of the user's / other automations' windows.
      if (p.newWindow) {
        const win = await chrome.windows.create({ url: p.url, focused: !!p.active });
        const tab = (win.tabs && win.tabs[0]) || (await chrome.tabs.query({ windowId: win.id }))[0];
        return { id: tab.id, windowId: win.id, newWindow: true };
      }
      // windowId → open in that specific window (e.g. an automation's own
      // window), not whichever window was focused last.
      const opts = { url: p.url, active: !!p.active };
      if (p.windowId != null) opts.windowId = p.windowId;
      const tab = await chrome.tabs.create(opts);
      return { id: tab.id, windowId: tab.windowId };
    }

    case "navigate": {
      await assertAllowed(p.tabId);
      await chrome.tabs.update(p.tabId, { url: p.url });
      return { ok: true };
    }

    case "activateTab": {
      // Focus a tab and bring its window to the front.
      const tab = await chrome.tabs.update(p.tabId, { active: true });
      if (tab && tab.windowId != null) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      return { ok: true, tabId: p.tabId, windowId: tab && tab.windowId };
    }

    case "selectTab": {
      // Make the tab active WITHIN its window without focusing the window —
      // for background automation that must never steal the user's focus
      // (activateTab does both; this does only the tab half).
      await chrome.tabs.update(p.tabId, { active: true });
      return { ok: true, tabId: p.tabId };
    }

    case "closeTab":
      await chrome.tabs.remove(p.tabId);
      return { ok: true };

    case "eval": {
      // Direct mode: chrome.userScripts.execute in the MAIN world (no CDP).
      // Debugger mode: Runtime.evaluate (trusted context, works on every page).
      await assertAllowed(p.tabId);
      if (p.direct) return await directEval(p.tabId, p.code);
      await dbgAttach(p.tabId);
      const r = await dbg(p.tabId, "Runtime.evaluate", {
        expression: p.code,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      }
      return r.result?.value;
    }

    case "click": {
      // Trusted click at viewport coordinates (CSS px), or at a CSS `selector`'s
      // center (resolved in-page — no screenshot/DPR pixel math needed).
      // Direct mode: synthetic pointer/mouse events instead of CDP Input.dispatch*.
      await assertAllowed(p.tabId);
      if (p.direct) {
        const out = await directRun(p.tabId, __directClick, { selector: p.selector, x: p.x, y: p.y });
        if (out && out.error) throw new Error(`click: ${out.error}`);
        return out;
      }
      await dbgAttach(p.tabId);
      let x = p.x, y = p.y;
      if (p.selector) {
        const c = await selectorCenter(p.tabId, p.selector);
        if (!c) throw new Error(`click: selector not found: ${p.selector}`);
        x = Math.round(c.x); y = Math.round(c.y);
      }
      const base = { x, y, button: "left", clickCount: p.clickCount || 1 };
      await dbg(p.tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...base, button: "none" });
      await dbg(p.tabId, "Input.dispatchMouseEvent", { type: "mousePressed", ...base });
      await dbg(p.tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...base });
      return { ok: true, x, y };
    }

    case "insertText": {
      // Trusted text insertion at the current caret (equivalent of a real paste).
      // Direct mode: execCommand/native-setter insertion instead of CDP Input.insertText.
      await assertAllowed(p.tabId);
      if (p.direct) {
        const out = await directRun(p.tabId, __directInsert, { text: p.text });
        if (out && out.error) throw new Error(`insertText: ${out.error}`);
        return out;
      }
      await dbgAttach(p.tabId);
      await dbg(p.tabId, "Input.insertText", { text: p.text });
      return { ok: true };
    }

    case "key": {
      // Trusted key press, e.g. {key:"Enter", code:"Enter", modifiers:0}.
      // Optional `commands` (e.g. ["paste"], ["selectAll"]) run the matching
      // editing command with the keyDown, so shortcuts like Cmd/Ctrl+V trigger
      // the browser's native paste instead of just delivering the raw key.
      // Direct mode: synthetic KeyboardEvents (keyCode/which set for legacy handlers)
      // instead of CDP Input.dispatchKeyEvent. `commands` (native editing ops)
      // are CDP-only and are ignored in direct mode.
      await assertAllowed(p.tabId);
      if (p.direct) {
        return await directRun(p.tabId, __directKey,
          { key: p.key, code: p.code, modifiers: p.modifiers || 0, keycodes: __KEYCODES });
      }
      await dbgAttach(p.tabId);
      const mods = p.modifiers || 0;
      const ev = { key: p.key, code: p.code || p.key, modifiers: mods };
      const down = { type: "keyDown", ...ev };
      // A printable character needs `text` set, or CDP delivers the key event
      // without actually inserting the character. Skip it when Ctrl/Meta is held
      // (that's a shortcut like Ctrl+A, not text entry).
      const isChar = typeof p.key === "string" && [...p.key].length === 1;
      const ctrlOrMeta = (mods & 2) || (mods & 4); // Ctrl=2, Meta=4
      const text = p.text != null ? p.text : (isChar && !ctrlOrMeta ? p.key : null);
      if (text != null) { down.text = text; down.unmodifiedText = text; }
      if (Array.isArray(p.commands) && p.commands.length) down.commands = p.commands;
      await dbg(p.tabId, "Input.dispatchKeyEvent", down);
      await dbg(p.tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...ev });
      return { ok: true };
    }

    case "screenshot": {
      await assertAllowed(p.tabId);
      if (p.direct) {
        // No CDP: fall back to captureVisibleTab, which only shoots the ACTIVE
        // tab of its window. Background-tab capture is a CDP-only capability.
        const tab = await chrome.tabs.get(p.tabId);
        if (!tab.active) throw new Error("direct screenshot: tab must be active in its window (captureVisibleTab limitation) — call selectTab first, or add --debugger");
        const dataUrl = await pacedCapture(tab.windowId);
        return { base64: (dataUrl.split(",")[1]) || "" };
      }
      await dbgAttach(p.tabId);
      const r = await dbg(p.tabId, "Page.captureScreenshot", { format: "png" });
      return { base64: r.data };
    }

    case "pdf": {
      await assertAllowed(p.tabId);
      if (p.direct) throw new Error("direct pdf: Page.printToPDF is CDP-only — add --debugger for this command");
      await dbgAttach(p.tabId);
      const r = await dbg(p.tabId, "Page.printToPDF", {
        printBackground: true,
        displayHeaderFooter: false,
      });
      return { base64: r.data };
    }

    case "download": {
      // Uses the browser's own cookie jar — authenticated downloads just work.
      // filename is relative to the user's Downloads directory.
      const id = await chrome.downloads.download({
        url: p.url,
        filename: p.filename,
        conflictAction: "uniquify",
        saveAs: false,
      });
      // Poll until the download settles.
      const deadline = Date.now() + (p.timeoutMs || 60000);
      while (Date.now() < deadline) {
        const [item] = await chrome.downloads.search({ id });
        if (item && item.state === "complete") return { id, path: item.filename };
        if (item && item.state === "interrupted") throw new Error(`download interrupted: ${item.error}`);
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error("download timeout");
    }

    case "detach": {
      await detachTab(p.tabId);
      return { ok: true };
    }

    case "detachAll": {
      // Release every attached tab at once — clears all debugger banners the
      // bridge is holding in a single call.
      const ids = [...attached];
      for (const tabId of ids) await detachTab(tabId);
      return { ok: true, detached: ids };
    }

    case "type": {
      // Real per-character keystrokes — what autocomplete / React widgets listen
      // for, where insertText (a paste) is silently ignored.
      // Direct mode: synthetic per-char keydown/input/keyup instead of CDP.
      await assertAllowed(p.tabId);
      if (p.direct) {
        const out = await directRun(p.tabId, __directType, { text: p.text, delay: p.delay || 0 });
        if (out && out.error) throw new Error(`type: ${out.error}`);
        return out;
      }
      await dbgAttach(p.tabId);
      const text = String(p.text ?? "");
      const delay = p.delay || 0;
      for (const ch of text) {
        await dbg(p.tabId, "Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch });
        await dbg(p.tabId, "Input.dispatchKeyEvent", { type: "keyUp", key: ch });
        if (delay) await new Promise((r) => setTimeout(r, delay));
      }
      return { ok: true, typed: [...text].length };
    }

    case "scroll": {
      // Scroll a tab: to a `selector`, to `top`/`bottom`, or by `dx`/`dy`.
      // pageRun uses chrome.scripting (no banner), falling back to the debugger
      // on special-scheme pages it can't inject into.
      await assertAllowed(p.tabId);
      const out = await pageRun(p.tabId, (o) => {
        if (o.selector) { const el = document.querySelector(o.selector); if (!el) return { error: "selector not found" }; el.scrollIntoView({ block: "center", inline: "center" }); return { ok: true, into: o.selector }; }
        if (o.top) { window.scrollTo(0, 0); return { ok: true, y: 0 }; }
        if (o.bottom) { window.scrollTo(0, document.body.scrollHeight); return { ok: true, y: window.scrollY }; }
        window.scrollBy(o.dx || 0, o.dy || 0); return { ok: true, x: window.scrollX, y: window.scrollY };
      }, { selector: p.selector, dx: p.dx, dy: p.dy, top: !!p.top, bottom: !!p.bottom }, p.direct);
      if (out && out.error) throw new Error(`scroll: ${out.error}`);
      return out || { ok: true };
    }

    case "waitFor": {
      // Poll until a `selector` exists or a JS `code` condition is truthy.
      // Code uses CSP-proof debugger eval; selectors go through pageRun (no banner
      // on normal pages, debugger fallback on special-scheme ones).
      await assertAllowed(p.tabId);
      const timeout = p.timeoutMs || 10000;
      const poll = p.pollMs || 200;
      const start = Date.now();
      while (Date.now() < start + timeout) {
        let ok = false;
        if (p.code) {
          if (p.direct) {
            ok = !!(await directEval(p.tabId, `(() => { try { return !!(${p.code}); } catch (e) { return false; } })()`));
          } else {
            await dbgAttach(p.tabId);
            const r = await dbg(p.tabId, "Runtime.evaluate", { expression: `(() => { try { return !!(${p.code}); } catch (e) { return false; } })()`, returnByValue: true });
            ok = !!(r.result && r.result.value);
          }
        } else {
          ok = !!(await pageRun(p.tabId, (sel) => !!document.querySelector(sel), p.selector || "", p.direct));
        }
        if (ok) return { ok: true, waitedMs: Date.now() - start };
        await new Promise((r) => setTimeout(r, poll));
      }
      throw new Error(`waitFor timed out after ${timeout}ms`);
    }

    case "status": {
      const cfg = await config();
      return { version: chrome.runtime.getManifest().version, extensionId: chrome.runtime.id, attachedTabs: [...attached], indicator: cfg.indicator, idleDetachMs: cfg.idleDetachMs, provisionedBy: cfg.provisionedBy || "manual" };
    }

    default:
      throw new Error(`unknown command: ${cmd}`);
  }
}

// ---------- Screen recorder: the toolbar panel and the Google Meet card ----------
// popup.html is the toolbar panel: record this Chrome window (the default), another window
// or the whole screen, with the sound and the microphone; stop and save. extension/meet.js
// offers the same on a Meet call and stops the recording when the call ends. The recording
// itself is done by the macOS app, asked through the bridge server ({type:"ext-request"} on
// our own socket — see server/meet-record.js), and the app files the mp4. One recording at a
// time; its state lives in storage.session so a service-worker restart in the middle of an
// hour-long call loses nothing.

const extPending = new Map();   // id -> {resolve, reject, timer}

function settleExtRequest(msg) {
  const p = extPending.get(msg.id);
  if (!p) return;
  extPending.delete(msg.id);
  clearTimeout(p.timer);
  if (msg.ok) p.resolve(msg.result);
  else p.reject(new Error(msg.error || "bridge server error"));
}

async function extRequest(cmd, params, timeoutMs = 180000) {
  connect();
  for (let i = 0; i < 40 && !(ws && ws.readyState === WebSocket.OPEN && ws.__authed); i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (i % 8 === 7) connect();
  }
  if (!(ws && ws.readyState === WebSocket.OPEN && ws.__authed)) {
    throw new Error("нет связи с сервером AI Browser Bridge (ws://127.0.0.1) — он запущен?");
  }
  const id = "ext-" + crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { extPending.delete(id); reject(new Error("сервер AI Browser Bridge не ответил")); }, timeoutMs);
    extPending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ type: "ext-request", id, cmd, params }));
  });
}

const REC_KEY = "rec", LAST_KEY = "lastRec";
const getRec = async () => (await chrome.storage.session.get(REC_KEY))[REC_KEY] || null;
const setRec = (rec) => rec ? chrome.storage.session.set({ [REC_KEY]: rec }) : chrome.storage.session.remove(REC_KEY);
const isMeetUrl = (u) => /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:$|[/?#])/.test(u || "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function paintRecBadge() {
  const rec = await getRec();
  await chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
  await chrome.action.setBadgeText({ text: rec ? "REC" : "" });
  await chrome.action.setTitle({ title: rec
    ? `Идёт запись: ${rec.label} — нажмите, чтобы остановить и сохранить`
    : "AI Browser Bridge — запись экрана: нажмите, чтобы записать это окно" });
}

const savedFiles = new Map();   // notification id -> file
function notify(title, message, file) {
  if (!chrome.notifications) return;
  const id = "rec-" + Date.now();
  if (file) savedFiles.set(id, file);
  chrome.notifications.create(id, { type: "basic", iconUrl: "icon128.png", title, message, priority: 1 }, () => void chrome.runtime.lastError);
}
if (chrome.notifications) chrome.notifications.onClicked.addListener((id) => {
  const file = savedFiles.get(id);
  if (file) extRequest("recReveal", { file }).catch(() => {});
  chrome.notifications.clear(id);
});

let recBusy = Promise.resolve();   // start/stop never interleave
const recSerial = (fn) => { const p = recBusy.then(fn, fn); recBusy = p.catch(() => {}); return p; };

// req: {source: {type:"chrome", title, crop?} | {type:"window", windowId} | {type:"display"},
//       audio, mic, label, tabId?, meet?: {title, code}}
function startRecording(req) {
  return recSerial(async () => {
    const cur = await getRec();
    if (cur) {
      if (req.meet && cur.tabId === req.tabId) return { ok: true, recId: cur.recId };
      return { ok: false, error: `уже идёт запись «${cur.label}» — сначала остановите её` };
    }
    try {
      await sleep(400);   // let the panel / the card leave the screen before the first frame
      const r = await extRequest("recStart", { source: req.source, audio: req.audio !== false, mic: req.mic !== false, meet: req.meet || null });
      await setRec({ recId: r.recId, tabId: req.tabId ?? null, meet: !!req.meet, code: req.meet ? req.meet.code : "", label: req.label || "запись", startedAt: Date.now(), dir: r.dir });
      await paintRecBadge();
      if (r.micNote) notify("Запись идёт без микрофона", r.micNote);
      return { ok: true, recId: r.recId };
    } catch (e) {
      const error = String(e && e.message || e);
      notify("Запись не началась", error);
      return { ok: false, error };
    }
  });
}

// recId: stop a recording the app has but we did not start (from the menu bar) — the app files it the same way.
function stopRecording(reason, recId) {
  return recSerial(async () => {
    const rec = await getRec();
    const id = rec ? rec.recId : recId;
    if (!id) return { ok: false, error: "запись не идёт" };
    if (rec) { await setRec(null); await paintRecBadge(); }   // first: a second stop (tab closed + left the call) is a no-op
    let res;
    try {
      const r = await extRequest("recStop", { recId: id }, 16 * 60 * 1000);
      res = { ok: true, ...r };
      await chrome.storage.local.set({ [LAST_KEY]: { file: r.file, durationSec: r.durationSec, warning: r.warning || "", at: Date.now() } });
      const name = String(r.file).split("/").pop();
      const t = r.telegram;
      const tgLine = !t ? "" : t.jobIds && t.jobIds.length ? ` Отправляю в Telegram «${t.chatTitle}»${t.jobIds.some((x) => x.startsWith("sum-")) ? ", сводка придёт через несколько минут" : ""}.` : t.error ? ` В Telegram «${t.chatTitle}» не ушло: ${t.error}` : "";
      notify("Запись сохранена", `${name}${r.warning ? ` (${r.warning})` : ""}.${tgLine} Нажмите, чтобы показать в Finder.`, r.file);
      for (const jid of (t && t.jobIds) || []) await watchTgJob(jid);
    } catch (e) {
      res = { ok: false, error: String(e && e.message || e) };
      notify("Запись не сохранилась", res.error);
    }
    if (rec && rec.tabId != null && rec.meet) {
      chrome.tabs.sendMessage(rec.tabId, { meetPage: true, op: res.ok ? "saved" : "failed", ...res }, () => void chrome.runtime.lastError);
    }
    return { ...res, reason };
  });
}

// ---------- sending a call's recording to Telegram (server/telegram.js does the work) ----------
const TG_KEY = "tgJobs";   // storage.session: job ids still being sent
async function watchTgJob(id) {
  const ids = (await chrome.storage.session.get(TG_KEY))[TG_KEY] || [];
  await chrome.storage.session.set({ [TG_KEY]: [...ids, id] });
}
async function tgSweep() {
  const ids = (await chrome.storage.session.get(TG_KEY))[TG_KEY] || [];
  if (!ids.length) return;
  let jobs;
  try { ({ jobs } = await extRequest("tgJobs", { ids }, 15000)); } catch { return; }
  const left = [];
  for (const j of jobs) {
    const what = j.kind === "summary" ? "Сводка звонка" : "Запись";
    if (j.state === "done") notify(j.kind === "summary" ? "Сводка звонка готова" : "Запись ушла в Telegram",
      j.kind === "summary" ? `${j.chatTitle ? `Отправлена в «${j.chatTitle}». ` : ""}Нажмите, чтобы показать файл.` : `«${j.chatTitle}»${j.parts > 1 ? `: ${j.parts} части` : ""}.`, j.file);
    else if (j.state === "failed") notify(`${what}: не получилось`, `${j.chatTitle ? `«${j.chatTitle}»: ` : ""}${j.error}`, j.file);
    else if (j.state === "lost") notify("В Telegram не отправилось", "сервер AI Browser Bridge перезапустился во время отправки — файл остался на диске.");
    else left.push(j.id);
  }
  await chrome.storage.session.set({ [TG_KEY]: left });
}

async function recStatus() {
  const [rec, app, last] = await Promise.all([
    getRec(),
    extRequest("recStatus", {}, 15000).catch((e) => ({ error: String(e && e.message || e) })),
    chrome.storage.local.get(LAST_KEY).then((o) => o[LAST_KEY] || null),
  ]);
  return { rec, app, last };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !(msg.meet || msg.rec)) return;
  const tabId = sender.tab ? sender.tab.id : null;
  (async () => {
    if (msg.meet && tabId != null) {   // from meet.js on a Meet page
      switch (msg.op) {
        case "state": {
          const rec = await getRec();
          return { recording: !!rec && rec.tabId === tabId, other: !!rec && rec.tabId !== tabId };
        }
        case "start": return startRecording({ source: { type: "chrome", title: msg.window, crop: msg.crop }, audio: true, mic: true,
          tabId, label: msg.window, meet: { title: msg.window, code: msg.code } });
        case "stop": {
          const rec = await getRec();
          if (!rec || rec.tabId !== tabId) return { ok: false, error: "эта вкладка не записывается" };
          return stopRecording(msg.reason || "page");
        }
        case "reveal": return extRequest("recReveal", { file: msg.file }).then(() => ({ ok: true }), (e) => ({ ok: false, error: e.message }));
        default: return { ok: false, error: "unknown op" };
      }
    }
    switch (msg.op) {   // from popup.js, the toolbar panel
      case "status": return recStatus();
      case "windows": return extRequest("recWindows", { thumbs: !!msg.thumbs }, 30000);
      case "start": return startRecording(msg.req || {});
      case "stop": return stopRecording("toolbar panel", msg.recId);
      case "reveal": return extRequest("recReveal", { file: msg.file }).then(() => ({ ok: true }), (e) => ({ ok: false, error: e.message }));
      case "tg": {   // options.js / popup.js: the Telegram settings, passed through to the server
        if (!/^tg(Status|Chats|SaveRules|Test|Target)$/.test(msg.cmd || "")) return { ok: false, error: "unknown tg command" };
        return extRequest(msg.cmd, msg.params || {}, 30000).then((r) => ({ ok: true, ...r }), (e) => ({ ok: false, error: e.message }));
      }
      case "openFolder": return extRequest("recOpenFolder", { meet: !!msg.meet }).then((r) => ({ ok: true, ...r }), (e) => ({ ok: false, error: e.message }));
      default: return { ok: false, error: "unknown op" };
    }
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
  return true;   // async sendResponse
});

async function ensureMeetScript(tabId) {
  try { await chrome.scripting.executeScript({ target: { tabId }, files: ["meet.js"] }); } catch {}   // meet.js guards against a second copy
}

// A Meet call recording ends with the call: the tab closes or leaves the meeting page.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const rec = await getRec();
  if (rec && rec.meet && rec.tabId === tabId) stopRecording("tab closed");
});
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (!info.url) return;
  const rec = await getRec();
  if (rec && rec.meet && rec.tabId === tabId && !info.url.includes(rec.code || "\u0000")) stopRecording("left the meeting page");
});

// Backstop on the 24 s alarm: the Meet tab is gone, the recorder lost the window, or the
// recording was stopped elsewhere (the menu-bar menu).
async function recSweep() {
  const rec = await getRec();
  if (!rec) return;
  if (rec.meet && rec.tabId != null) { try { await chrome.tabs.get(rec.tabId); } catch { return stopRecording("tab gone"); } }
  try {
    const st = await extRequest("recStatus", {}, 15000);
    const r = (st.recordings || []).find((x) => x.recId === rec.recId);
    if (!r) { await setRec(null); await paintRecBadge(); return; }   // stopped elsewhere, or the app restarted
    if (r.error && /find any displays or windows/i.test(r.error)) stopRecording("window closed");
  } catch {}
}

// After an install/update, Meet tabs that are already open get the script too.
chrome.runtime.onInstalled.addListener(async () => {
  for (const t of await chrome.tabs.query({ url: "https://meet.google.com/*" })) ensureMeetScript(t.id);
});
paintRecBadge();
