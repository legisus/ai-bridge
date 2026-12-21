// The toolbar panel: what to record (this Chrome window by default, another window, the
// whole screen), with the sound and the microphone; while recording — the time and
// "stop and save". The work is done by background.js (see "Screen recorder" there).

const $ = (id) => document.getElementById(id);
const ask = (msg) => new Promise((resolve) => chrome.runtime.sendMessage({ rec: true, ...msg }, (r) => { void chrome.runtime.lastError; resolve(r || {}); }));
const MEET_RE = /^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:$|[/?#])/;
const clock = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60;
  const p = (n) => String(n).padStart(2, "0"); return h ? `${h}:${p(m)}:${p(x)}` : `${p(m)}:${p(x)}`; };
const fmtDur = (sec) => { const m = Math.round((sec || 0) / 60); return m < 1 ? "меньше минуты" : m >= 60 ? `${Math.floor(m / 60)} ч ${m % 60} мин` : `${m} мин`; };

let tab = null, win = null, meet = null, recId = null, ticker = null;

function show(id) {
  for (const s of ["loading", "idle", "recording", "saving", "problem"]) $(s).hidden = s !== id;
  document.body.classList.toggle("rec", id === "recording");
  $("titleText").textContent = id === "recording" ? "Идёт запись" : "Запись экрана";
}

function problem(text) { $("problemText").textContent = text; show("problem"); }

function showLast(last) {
  if (!last || !last.file) return;
  const name = last.file.split("/").pop();
  $("last").hidden = false;
  $("last").innerHTML = "";
  const t = document.createElement("span");
  t.textContent = `Последняя: ${name} · ${fmtDur(last.durationSec)} — `;
  const a = document.createElement("a");
  a.textContent = "показать в Finder";
  a.onclick = () => ask({ op: "reveal", file: last.file });
  $("last").append(t, a);
}

function showRecording(label, elapsedSec, id, canStop) {
  recId = id;
  $("recLabel").textContent = label ? `Записывается: ${label}` : "";
  const t0 = Date.now() - (elapsedSec || 0) * 1000;
  const tick = () => { $("recTime").textContent = clock((Date.now() - t0) / 1000); };
  tick(); clearInterval(ticker); ticker = setInterval(tick, 500);
  $("stop").hidden = !canStop;
  if (!canStop) $("recNote").textContent = "Эту запись начала другая программа (командная строка) — остановит и сохранит её она.";
  show("recording");
}

// The picker, like a browser's "share your screen" dialog: a preview of every window and display.
let kind = "chrome", pickedWindow = null, pickedDisplay = null;

function card(thumb, app, title, on) {
  const c = document.createElement("button");
  c.className = "card" + (on ? " on" : "");
  const shot = document.createElement("div");
  shot.className = "shot";
  if (thumb) shot.style.backgroundImage = `url("${thumb}")`; else shot.textContent = "без превью";
  const t = document.createElement("div");
  t.className = "t";
  if (app) { const a = document.createElement("span"); a.className = "a"; a.textContent = app + " · "; t.append(a); }
  t.append(document.createTextNode(title));
  c.append(shot, t);
  return c;
}

function pick(gridId, el) {
  for (const c of $(gridId).querySelectorAll(".card")) c.classList.toggle("on", c === el);
}

function setKind(k) {
  kind = k;
  for (const b of document.querySelectorAll(".tabs button")) b.classList.toggle("on", b.dataset.kind === k);
  $("paneChrome").hidden = k !== "chrome";
  $("paneWindow").hidden = k !== "window";
  $("paneDisplay").hidden = k !== "display";
  $("start").disabled = (k === "window" && !pickedWindow) || (k === "display" && !pickedDisplay);
}

async function loadWindows() {
  const r = await ask({ op: "windows", thumbs: true });
  const wg = $("winGrid"), dg = $("dispGrid");
  wg.textContent = ""; dg.textContent = "";
  const empty = (g, text) => { const d = document.createElement("div"); d.className = "empty"; d.textContent = text; g.append(d); };
  const list = r.windows || [];
  if (!list.length) empty(wg, r.error ? `Не удалось получить окна: ${r.error}` : "Других окон нет");
  for (const w of list) {
    const c = card(w.thumb, w.app, w.title, false);
    c.onclick = () => { pickedWindow = { id: w.id, label: `${w.app}: ${w.title}` }; pick("winGrid", c); setKind("window"); };
    c.ondblclick = () => $("start").click();
    wg.append(c);
  }
  const disps = r.displays || [];
  if (!disps.length) empty(dg, "Экраны не найдены");
  disps.forEach((d, i) => {
    const name = d.name || `Экран ${i + 1}`;
    const c = card(d.thumb, "", `${name}${d.main ? " (основной)" : ""} · ${d.w}×${d.h}`, false);
    c.onclick = () => { pickedDisplay = { id: d.id, label: `весь экран «${name}»` }; pick("dispGrid", c); setKind("display"); };
    c.ondblclick = () => $("start").click();
    dg.append(c);
    if (disps.length === 1 || d.main) { pickedDisplay = pickedDisplay || { id: d.id, label: `весь экран «${name}»` }; if (pickedDisplay.id === d.id) c.classList.add("on"); }
  });
  if (tab && !chromeShotSet) {   // this Chrome window in the app's list: its title starts with the tab's
    const me = list.find((w) => /chrome/i.test(w.app) && w.thumb && tab.title && w.title.startsWith(tab.title));
    if (me) setChromeShot(me.thumb);
    else if (!chromeShotSet) $("chromeShot").textContent = "без превью";
  }
  if (kind !== "chrome") setKind(kind);
}

// This Chrome window's preview: the visible page (the panel was opened from it, so activeTab allows it).
// Chrome refuses some pages (its own, the extension's): then the app's preview of this window stands in.
let chromeShotSet = false;
function setChromeShot(url) {
  if (!url || chromeShotSet) return;
  chromeShotSet = true;
  const el = $("chromeShot");
  el.textContent = "";
  el.style.backgroundImage = `url("${url}")`;
}
function loadChromeShot() {
  try {
    chrome.tabs.captureVisibleTab(win ? win.id : undefined, { format: "jpeg", quality: 60 }, (url) => { void chrome.runtime.lastError; setChromeShot(url); });
  } catch {}   // noreport: no preview is fine — the app's one may come, or the card says "без превью"
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  win = tab ? await chrome.windows.get(tab.windowId) : null;
  const m = tab && (tab.url || "").match(MEET_RE);
  meet = m ? { title: tab.title, code: m[1] } : null;

  const prefs = await chrome.storage.local.get(["recMic", "recAudio", "recPageOnly"]);
  $("mic").checked = prefs.recMic !== false;
  $("audio").checked = prefs.recAudio !== false;
  $("pageOnly").checked = prefs.recPageOnly !== false;
  $("chromeTitle").textContent = tab ? tab.title : "";
  $("meetHint").hidden = !meet;
  if (meet) ask({ op: "tg", cmd: "tgTarget", params: { code: meet.code } }).then((r) => {
    if (!r || !r.ok || !r.rule) return;
    $("meetTg").textContent = r.token
      ? `После сохранения уйдёт в Telegram «${r.rule.chatTitle || r.rule.chatId}»${r.rule.threadId ? `, топик ${r.rule.threadTitle || r.rule.threadId}` : ""}.`
      : `Правило на Telegram «${r.rule.chatTitle || r.rule.chatId}» есть, но нет токена бота — запись не уйдёт.`;
    $("meetTg").hidden = false;
  });

  const st = await ask({ op: "status" });
  showLast(st.last);
  if (st.app && st.app.error) return problem(`Нет связи с AI Browser Bridge: ${st.app.error}`);
  const appRecs = (st.app && st.app.recordings) || [];
  if (st.rec) {
    const r = appRecs.find((x) => x.recId === st.rec.recId);
    return showRecording(st.rec.label, r ? r.elapsedSec : (Date.now() - st.rec.startedAt) / 1000, st.rec.recId, true);
  }
  if (appRecs.length) {   // started from the menu-bar menu (the app saves it) or from the CLI
    const r = appRecs[0];
    return showRecording(r.window, r.elapsedSec, r.recId, !!r.saving);
  }
  if (st.app && st.app.appRunning && st.app.permission === false) {
    problem("macOS не разрешает приложению AI Browser Bridge записывать экран. Системные настройки → Конфиденциальность и безопасность → Запись экрана и системного аудио → включите AI Browser Bridge, потом откройте панель снова.");
    return;
  }
  show("idle");
  loadChromeShot();
  loadWindows();
}

for (const b of document.querySelectorAll(".tabs button")) b.onclick = () => setKind(b.dataset.kind);
for (const id of ["mic", "audio", "pageOnly"]) $(id).onchange = () => chrome.storage.local.set({ recMic: $("mic").checked, recAudio: $("audio").checked, recPageOnly: $("pageOnly").checked });

$("start").onclick = async () => {
  const req = { audio: $("audio").checked, mic: $("mic").checked };
  if (kind === "chrome") {
    if (!tab) return problem("Не вижу вкладку этого окна.");
    req.source = { type: "chrome", title: tab.title };
    // page only: everything above the page (tab strip, address bar, bookmarks) is cut off
    if ($("pageOnly").checked && win && tab.height) req.source.crop = { top: Math.max(0, win.height - tab.height) + 1, width: tab.width };
    req.label = `окно Chrome «${tab.title}»`;
    req.tabId = tab.id;
    if (meet) req.meet = meet;
  } else if (kind === "window") {
    if (!pickedWindow) return;
    req.source = { type: "window", windowId: pickedWindow.id };
    req.label = pickedWindow.label.length > 70 ? pickedWindow.label.slice(0, 69) + "…" : pickedWindow.label;
  } else {
    if (!pickedDisplay) return;
    req.source = { type: "display", displayId: pickedDisplay.id };
    req.label = pickedDisplay.label;
  }
  $("start").disabled = true;
  ask({ op: "start", req });   // the background waits for the panel to close before the first frame
  window.close();
};

$("stop").onclick = async () => {
  show("saving");
  clearInterval(ticker);
  const r = await ask({ op: "stop", recId });
  if (!r.ok) return problem(r.error || "запись не сохранилась");
  showLast({ file: r.file, durationSec: r.durationSec });
  $("titleText").textContent = "Запись сохранена";
  $("saving").innerHTML = "";
  const t = document.createElement("div");
  t.textContent = r.warning ? `Сохранено с замечанием: ${r.warning}` : `Сохранено: ${String(r.file).split("/").pop()}`;
  $("saving").appendChild(t);
  ask({ op: "reveal", file: r.file });
};

$("openFolder").onclick = () => ask({ op: "openFolder", meet: !!meet });

init();
