// Meet recorder — the server half of the extension's “record this Google Meet call”.
// The extension (extension/meet.js + background.js) asks over its own socket with
// {type:"ext-request", cmd, params}; this module drives the recorder in the macOS app
// (the same app.sock the CLI's recordStart/recordStop use) and files the finished mp4
// under ~/Documents/Meet Recordings/ (AI_BRIDGE_MEET_DIR overrides it).
// The recorder writes the call's sound and the microphone as two audio tracks; on stop
// ffmpeg mixes them into one (video copied as is), so every player hears both voices.
// No ffmpeg, or the mix fails → the two-track file is kept and the result says so.
const os = require("os");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { appCall, appCallStarting, moveFile } = require("./record");

const OUT_DIR = process.env.AI_BRIDGE_MEET_DIR || path.join(os.homedir(), "Documents", "Meet Recordings");

function err(code, message) { const e = new Error(message); e.code = code; return e; }

function safePart(s) {
  return String(s || "").replace(/[\/\\:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80).trim();
}

// "2026-12-10 19-15 OG Meet (uky-rswz-acq).mp4" — local time of the start, the meeting's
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

const FFMPEG_CANDIDATES = [process.env.AI_BRIDGE_FFMPEG, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"];
function findFfmpeg() {
  for (const f of FFMPEG_CANDIDATES) if (f && fs.existsSync(f)) return f;
  for (const d of String(process.env.PATH || "").split(path.delimiter)) {
    const f = path.join(d, "ffmpeg");
    if (d && fs.existsSync(f)) return f;
  }
  return null;
}

// src has track 0:a:0 (call sound) and 0:a:1 (microphone) → dst with one mixed track.
function mixTracks(src, dst, ffmpeg = findFfmpeg()) {
  return new Promise((resolve, reject) => {
    if (!ffmpeg) return reject(err("no_ffmpeg", "ffmpeg not found"));
    const args = ["-hide_banner", "-loglevel", "error", "-y", "-i", src,
      "-filter_complex", "[0:a:0][0:a:1]amix=inputs=2:duration=longest:normalize=0[a]",
      "-map", "0:v:0", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", dst];
    const p = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    p.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    p.on("error", reject);
    p.on("close", (code) => code === 0 ? resolve() : reject(err("mix", `ffmpeg exited ${code}: ${stderr.trim().split("\n").pop() || ""}`)));
  });
}

function uniquePath(file) {
  if (!fs.existsSync(file)) return file;
  const ext = path.extname(file), base = file.slice(0, -ext.length);
  for (let i = 2; ; i++) { const f = `${base} ${i}${ext}`; if (!fs.existsSync(f)) return f; }
}

async function app(cmd, params, starting) {
  const r = await (starting ? appCallStarting : appCall)(cmd, params);
  if (!r.ok) throw err(r.code || "recorder", r.error || "recorder failed");
  return r;
}

async function handleExtRequest(cmd, p = {}) {
  switch (cmd) {
    case "meetRecordStart": {
      if (!p.window) throw err("bad_request", "no window title");
      const crop = p.crop && p.crop.top >= 0 && p.crop.width > 0 ? { top: p.crop.top, width: p.crop.width } : undefined;
      const r = await app("recordStart", { window: p.window, crop, fps: 30, audio: true, mic: true, cursor: false }, true);
      return { recId: r.recId, size: r.size, window: r.window, area: r.area, mic: r.mic, micNote: r.micNote, dir: OUT_DIR };
    }
    case "meetRecordStop": {
      if (!p.recId) throw err("bad_request", "no recId");
      const r = await app("recordStop", { recId: p.recId }, true);
      const file = uniquePath(path.join(OUT_DIR, meetFileName(p)));
      const warnings = [];
      if (r.warning) warnings.push(r.warning);
      if (r.micNote) warnings.push(r.micNote);
      let mixed = false;
      if (r.mic && r.micBuffers > 0) {
        fs.mkdirSync(OUT_DIR, { recursive: true });
        const tmp = file.replace(/\.mp4$/, ".mixing.mp4");
        try {
          await mixTracks(r.file, tmp);
          moveFile(tmp, file);
          fs.rmSync(r.file, { force: true });
          mixed = true;
        } catch (e) {
          fs.rmSync(tmp, { force: true });
          warnings.push(`голос и звонок остались двумя дорожками (${e.message})`);
        }
      } else if (r.mic) {
        warnings.push("с микрофона не пришло ни звука");
      }
      if (!mixed) moveFile(r.file, file);
      const res = { file, durationSec: r.durationSec, frames: r.frames, audioBuffers: r.audioBuffers, micBuffers: r.micBuffers || 0, mixed };
      if (warnings.length) res.warning = warnings.join("; ");
      return res;
    }
    case "meetRecordStatus": {
      let r;
      try { r = await appCall("recordStatus", {}); }
      catch { return { appRunning: false, recordings: [] }; }   // app not running → nothing is recording
      return { appRunning: true, permission: r.permission, recordings: r.recordings || [] };
    }
    case "meetReveal": {
      const f = path.resolve(String(p.file || ""));
      if (!f.startsWith(OUT_DIR + path.sep) || !fs.existsSync(f)) throw err("bad_request", "not a Meet recording");
      spawn("open", ["-R", f], { stdio: "ignore", detached: true }).unref();
      return {};
    }
    default:
      throw err("unknown", `unknown extension request: ${cmd}`);
  }
}

module.exports = { handleExtRequest, meetFileName, mixTracks, findFfmpeg, OUT_DIR };
