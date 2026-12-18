// AI Browser Bridge — Google Meet recorder (content script on https://meet.google.com/*).
//
// Watches whether this tab is in a call (the red "leave call" button is on screen).
// Every time the tab joins a call it offers to record it: a card that stays until it is
// answered. "Не надо" (or ×) folds it into a small "● Записать звонок" button that stays
// for the rest of the call. The toolbar panel (popup.html) records the call too.
// Recording itself is done by the macOS app (ScreenCaptureKit: this window, Chrome's
// sound and the microphone), asked through the extension's service worker and the local
// bridge server. When the call ends — the user leaves or the tab closes — or "stop" is
// pressed in the panel or the menu bar, the recording stops and lands in
// ~/Documents/Meet Recordings/.
//
// Nothing of ours is on the page while it records: the card and the button go away
// before the first frame, and the "recording" sign is the REC badge on the toolbar
// button, which the recorder crops out (it records the page area only).

(() => {
  const VERSION = 2;
  // A newer copy (after an extension update) takes over; an older one stays quiet.
  if ((window.__aiBridgeMeet || 0) >= VERSION) return;
  window.__aiBridgeMeet = VERSION;
  const superseded = () => window.__aiBridgeMeet !== VERSION;
  const alive = () => { try { return !!chrome.runtime.id; } catch { return false; } };

  const CODE_RE = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:$|[/?#])/;
  const meetingCode = () => (location.pathname.match(CODE_RE) || [])[1] || "";

  function inCall() {
    for (const b of document.querySelectorAll('button, [role="button"]')) {
      const label = b.getAttribute("aria-label") || "";
      const text = (b.textContent || "").trim();
      if (text.startsWith("call_end") || /^(leave call|покинуть звонок|выйти из звонка|завершить вызов)/i.test(label)) {
        if (b.getClientRects().length) return true;
      }
    }
    return false;
  }

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ meet: true, ...msg }, (r) => { void chrome.runtime.lastError; resolve(r || {}); });
      } catch { resolve({}); }   // extension reloaded: this old content script is orphaned
    });
  }

  // ---------- UI: one card or the folded button, in a shadow root so Meet's CSS stays out ----------

  const HOST_ATTR = "data-ai-bridge-meet";
  let host = null, hideTimer = null, shown = "";   // shown: "" | "offer" | "pill" | "note"
  function card(html, { kind = "note", autoHideMs = 0, onClick } = {}) {
    hide();
    // copies left by an older version of this script
    document.querySelectorAll(`[${HOST_ATTR}]`).forEach((n) => n.remove());
    host = document.createElement("div");
    host.setAttribute(HOST_ATTR, String(VERSION));
    host.style.cssText = "position:fixed;left:16px;bottom:96px;z-index:2147483647";
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      .c{position:relative;font:13px/1.4 system-ui,-apple-system,sans-serif;color:#e8eaed;background:#202124;border:1px solid #3c4043;
         border-radius:12px;padding:12px 30px 12px 14px;box-shadow:0 6px 24px rgba(0,0,0,.45);max-width:340px}
      .t{font-weight:600;font-size:14px;margin-bottom:4px;display:flex;align-items:center;gap:8px}
      .dot{width:10px;height:10px;border-radius:50%;background:#ea4335;flex:none}
      .s{color:#9aa0a6;font-size:12px;word-break:break-word}
      .b{margin-top:10px;display:flex;gap:8px}
      button{font:inherit;border:0;border-radius:18px;padding:6px 14px;cursor:pointer}
      .p{background:#8ab4f8;color:#202124;font-weight:600} .q{background:transparent;color:#8ab4f8}
      .x{position:absolute;top:6px;right:10px;color:#9aa0a6;cursor:pointer;font-size:16px;line-height:1}
      .pill{display:flex;align-items:center;gap:8px;font:600 13px/1 system-ui,-apple-system,sans-serif;color:#e8eaed;
         background:#202124;border:1px solid #3c4043;border-radius:18px;padding:8px 12px;cursor:pointer;
         box-shadow:0 4px 16px rgba(0,0,0,.4);opacity:.85} .pill:hover{opacity:1}
    </style>${html}`;
    root.addEventListener("click", (e) => {
      const el = e.target && e.target.closest ? e.target.closest("[data-act]") : null;
      const act = el && el.getAttribute("data-act");
      if (act && onClick) onClick(act);
    });
    (document.body || document.documentElement).appendChild(host);
    shown = kind;
    if (autoHideMs) hideTimer = setTimeout(hide, autoHideMs);
  }
  function hide() {
    clearTimeout(hideTimer);
    if (host) { host.remove(); host = null; }
    shown = "";
  }
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const fmtDur = (sec) => { const m = Math.round((sec || 0) / 60); return m >= 60 ? `${Math.floor(m / 60)} ч ${m % 60} мин` : `${m} мин`; };

  // Stays until answered: no timer while the call lasts.
  function offer() {
    card(`<div class="c"><span class="x" data-act="no" title="Свернуть">×</span>
      <div class="t"><span class="dot"></span>Записать этот звонок?</div>
      <div class="s">Видео окна, звук звонка и ваш микрофон сохранятся в «Документы → Meet Recordings». Остановится сама, когда выйдете из звонка.</div>
      <div class="b"><button class="p" data-act="rec">Записать</button><button class="q" data-act="no">Не надо</button></div></div>`,
      { kind: "offer", onClick: (a) => { if (a === "rec") start(); else pill(); } });
  }

  // The folded offer: one click records, × removes it until the next call (the toolbar button still brings the card back).
  function pill() {
    card(`<div class="pill" data-act="rec" title="Записать этот звонок (AI Browser Bridge)"><span class="dot"></span>Записать звонок
      <span class="x" style="position:static;margin-left:4px" data-act="close" title="Убрать до следующего звонка">×</span></div>`,
      { kind: "pill", onClick: (a) => { if (a === "rec") start(); else hide(); } });
  }

  function showError(text) {
    card(`<div class="c"><div class="t">Запись не началась</div><div class="s">${esc(text)}</div>
      <div class="b"><button class="p" data-act="retry">Ещё раз</button><button class="q" data-act="ok">Понятно</button></div></div>`,
      { onClick: (a) => { if (a === "retry") start(); else if (inCall()) pill(); else hide(); } });
  }

  function showSaved(r) {
    const name = String(r.file || "").split("/").pop();
    card(`<div class="c"><div class="t"><span class="dot" style="background:#34a853"></span>Запись сохранена · ${fmtDur(r.durationSec)}</div>
      <div class="s">${esc(name)}</div>${r.warning ? `<div class="s">${esc(r.warning)}</div>` : ""}
      <div class="b"><button class="p" data-act="show">Показать в Finder</button><button class="q" data-act="ok">Закрыть</button></div></div>`,
      { autoHideMs: 120000, onClick: (a) => { if (a === "show") send({ op: "reveal", file: r.file }); hide(); } });
  }

  // ---------- recording ----------

  let starting = false;
  async function start() {
    if (starting) return;
    if (!inCall()) { showError("Сначала войдите в звонок."); return; }
    starting = true;
    hide();
    // let the card's removal reach the screen before the first frame is captured
    await new Promise((r) => setTimeout(r, 350));
    const r = await send({
      op: "start",
      window: document.title,
      code: meetingCode(),
      crop: { top: Math.max(0, window.outerHeight - window.innerHeight), width: window.innerWidth },
    });
    starting = false;
    if (!r.ok) showError(r.error || "мост не ответил — проверьте, что сервер AI Browser Bridge запущен");
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (superseded() || !msg || !msg.meetPage) return;
    if (msg.op === "startNow") start();
    if (msg.op === "showOffer") { if (inCall()) offer(); else showError("Сначала войдите в звонок — тогда окно записи появится само."); }
    if (msg.op === "saved") showSaved(msg);
    if (msg.op === "failed") showError(msg.error || "запись не сохранилась");
  });

  // ---------- call watcher ----------

  let was = false, misses = 0;
  async function tick() {
    if (superseded() || !alive()) { clearInterval(timer); if (!superseded()) hide(); return; }
    const now = inCall();
    if (now) {
      misses = 0;
      if (was) return;
      was = true;                          // joined (or the page was opened mid-call): offer, every time
      const st = await send({ op: "state" });
      if (!st.recording && !st.other && !starting) offer();
      return;
    }
    if (!was) return;
    if (++misses < 2) return;            // a re-render can hide the button for a moment
    was = false;
    if (shown === "offer" || shown === "pill") hide();
    const st = await send({ op: "state" });
    if (st.recording) await send({ op: "stop", reason: "left the call" });
  }
  const timer = setInterval(tick, 1500);
  tick();
})();
