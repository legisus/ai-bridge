// Screen recorder for the extension — the server half of its "Запись экрана" panel and of
// the Google Meet "record this call?" card. The extension (popup.js, meet.js, background.js)
// asks over its own socket with {type:"ext-request", cmd, params}; this module drives the
// recorder in the macOS app (the same app.sock the CLI's recordStart/recordStop use).
//
// The app files the finished mp4 itself (saveDir/name are given at start, so whoever stops
// it — the panel, the menu-bar menu, leaving the call — saves it the same way) and mixes
// the microphone into the sound. Meet calls go to ~/Documents/Meet Recordings/
// (AI_BRIDGE_MEET_DIR overrides it), everything else to ~/Documents/Screen Recordings/
// (AI_BRIDGE_SCREEN_DIR).
const os = require("os");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { appCall, appCallStarting } = require("./record");
const tg = require("./telegram");

const MEET_DIR = process.env.AI_BRIDGE_MEET_DIR || path.join(os.homedir(), "Documents", "Meet Recordings");
const SCREEN_DIR = process.env.AI_BRIDGE_SCREEN_DIR || path.join(os.homedir(), "Documents", "Screen Recordings");

function err(code, message) { const e = new Error(message); e.code = code; return e; }

const meetOf = new Map();   // recId -> {code, title, startedAt}: which call a recording is, for its Telegram rule

function safePart(s) {
  return String(s || "").replace(/[\/\\:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80).trim();
}

// "2026-12-10 19-15 OG Meet (xyz-abcd-efg).mp4" — local time of the start, the meeting's
// name from the tab title ("Meet - OG: Meet" → "OG Meet"), the meeting code.
function meetFileName({ startedAt, title, code }) {
  const d = new Date(startedAt || Date.now());
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}`;
  let name = safePart(String(title || "").replace(/^\s*(google\s+)?meet\s*[-–—:]\s*/i, ""));
  if (!name || /^(google\s+)?meet$/i.test(name)) name = "Meet";
  const c = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(code || "") ? ` (${code})` : "";
  return `${stamp} ${name}${c}.mp4`;
}

async function app(cmd, params, starting, timeoutMs) {
  const r = await (starting ? appCallStarting(cmd, params) : appCall(cmd, params, timeoutMs));
  if (!r.ok) throw err(r.code || "recorder", r.error || "recorder failed");
  return r;
}

const validCrop = (c) => c && c.top >= 0 && c.width > 0 ? { top: c.top, width: c.width } : undefined;

// What the panel or the Meet card asked to record → the app's recordStart params.
//   source: {type:"chrome", title, crop?}   the Chrome window showing that tab (crop = page only)
//           {type:"window", windowId}       any on-screen window (id from recWindows)
//           {type:"display"}                the main display
//   meet:   {title, code} when it is a Google Meet call (its own folder and file name)
function startParams(p) {
  const s = p.source || {};
  const out = { fps: 30, audio: p.audio !== false, mic: p.mic !== false, cursor: !p.meet };
  if (s.type === "chrome") {
    if (!s.title) throw err("bad_request", "no window title");
    out.window = s.title;
    const crop = validCrop(s.crop);
    if (crop) out.crop = crop;
  } else if (s.type === "window") {
    if (!Number.isInteger(s.windowId)) throw err("bad_request", "no window id");
    out.windowId = s.windowId;
  } else if (s.type === "display") {
    if (Number.isInteger(s.displayId)) out.displayId = s.displayId;
    else out.display = true;
  } else {
    throw err("bad_request", "unknown source");
  }
  if (p.meet) {
    out.saveDir = MEET_DIR;
    out.name = meetFileName({ startedAt: Date.now(), title: p.meet.title, code: p.meet.code });
  } else {
    out.saveDir = SCREEN_DIR;
  }
  return out;
}

function insideRecordings(file) {
  const f = path.resolve(String(file || ""));
  return [MEET_DIR, SCREEN_DIR].some((d) => f.startsWith(d + path.sep)) && fs.existsSync(f) ? f : null;
}

async function handleExtRequest(cmd, p = {}) {
  switch (cmd) {
    case "recStart": {
      const params = startParams(p);
      const r = await app("recordStart", params, true);
      if (p.meet && p.meet.code) meetOf.set(r.recId, { code: p.meet.code, title: p.meet.title || "", startedAt: Date.now() });
      return { recId: r.recId, size: r.size, window: r.window, area: r.area, mic: r.mic, micNote: r.micNote, dir: params.saveDir };
    }
    case "recStop": {
      if (!p.recId) throw err("bad_request", "no recId");
      // the app mixes the microphone in before it answers: an hour-long call takes a while
      const r = await app("recordStop", { recId: p.recId }, false, 15 * 60 * 1000);
      if (!r.file || !insideRecordings(r.file)) throw err("not_ours", "эту запись начала другая программа — она её и сохранит");
      const res = { file: r.file, durationSec: r.durationSec, frames: r.frames, mixed: !!r.mixed };
      if (r.warning) res.warning = r.warning;
      const meet = meetOf.get(p.recId);
      meetOf.delete(p.recId);
      const rule = meet && tg.ruleFor(meet.code);
      if (rule) {   // this call has a group: send it there, in the background
        if (!tg.botToken()) res.telegram = { chatTitle: rule.chatTitle || rule.chatId, error: `нет токена бота: добавьте TELEGRAM_BOT_TOKEN=… в ${tg.ENV_FILE}` };
        else {
          res.telegram = { chatTitle: rule.chatTitle || rule.chatId, jobIds: [] };
          if (rule.video !== false) {
            const job = tg.startJob({ file: r.file, chatId: rule.chatId, chatTitle: rule.chatTitle, threadId: rule.threadId,
              caption: tg.captionFor({ ...meet, durationSec: r.durationSec }), durationSec: r.durationSec });
            res.telegram.jobId = job.id;
            res.telegram.jobIds.push(job.id);
          }
          if (rule.summary !== false) res.telegram.jobIds.push(tg.startSummaryJob({ file: r.file, meet, rule, durationSec: r.durationSec }).id);
        }
      }
      return res;
    }
    case "recStatus": {
      let r;
      try { r = await appCall("recordStatus", {}); }
      catch { return { appRunning: false, recordings: [] }; }   // app not running → nothing is recording
      return { appRunning: true, permission: r.permission, recordings: r.recordings || [] };
    }
    case "recWindows": {
      const r = await app("recordWindows", { thumbs: !!p.thumbs }, true);
      return { windows: r.windows || [], displays: r.displays || [] };
    }
    case "recReveal": {
      const f = insideRecordings(p.file);
      if (!f) throw err("bad_request", "not a recording of ours");
      spawn("open", ["-R", f], { stdio: "ignore", detached: true }).unref();
      return {};
    }
    case "recOpenFolder": {
      const d = p.meet ? MEET_DIR : SCREEN_DIR;
      fs.mkdirSync(d, { recursive: true });
      spawn("open", [d], { stdio: "ignore", detached: true }).unref();
      return { dir: d };
    }
    // the options page: Telegram rules ("this meeting → that group"); the token stays in the env
    case "tgStatus": return tg.status();
    case "tgChats": return { chats: await tg.knownChats() };
    case "tgParseLink": return { link: tg.tgLink(p.link) };
    case "tgSaveRules": return { rules: tg.saveRules(p.rules) };
    case "tgTest": {
      if (!p.chatId) throw err("bad_request", "no chatId");
      await tg.testMessage(String(p.chatId), p.threadId);
      return {};
    }
    case "tgTarget": {   // the panel on a Meet call: where this call's recording will go
      const code = tg.meetCode(p.code);
      const rule = code && tg.ruleFor(code);
      return { rule: rule || null, token: tg.botToken() ? true : false };
    }
    case "tgJobs": return { jobs: tg.getJobs(p.ids) };
    default:
      throw err("unknown", `unknown extension request: ${cmd}`);
  }
}

module.exports = { handleExtRequest, meetFileName, startParams, MEET_DIR, SCREEN_DIR };
