// Recordings of Google Meet calls → a Telegram group, sent by a bot.
//
// Rules ("this meeting → that group") live in ~/.ai-browser-bridge/telegram.json and are edited
// from the extension's options page. The bot token is never stored there: it is read on every
// call from the environment, TELEGRAM_BOT_TOKEN, or from ~/.ai-browser-bridge/.env
// (TELEGRAM_BOT_TOKEN=123:abc), so adding or changing it needs no restart.
//
// A bot may upload at most 50 MB per file. A recording that fits goes as is; a longer one is
// re-encoded small (720p, 15 fps, H.264 at ~350 kbit/s — enough for faces and a shared screen)
// and cut into parts of ~12 minutes, each well under the limit, sent in order as "часть i/n".
const os = require("os");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { DIR } = require("./token");

const CONFIG_FILE = path.join(DIR, "telegram.json");
const ENV_FILE = path.join(DIR, ".env");
const TMP_DIR = path.join(DIR, "telegram-parts");
const API = process.env.AI_BRIDGE_TG_API || "https://api.telegram.org";
const MAX_BYTES = Number(process.env.AI_BRIDGE_TG_MAX_BYTES) || 49 * 1024 * 1024;
// the small encode. A call goes as ONE video while it fits the bot's 50 MB at a watchable bitrate
// (720p, 10 fps — a shared screen reads fine at ~150 kbit/s); only a longer one (≈ 48 min+) is cut,
// into equal parts, each again at the best bitrate that fits.
const ENC = { height: 720, fps: 10, vMinKbps: 100, vMaxKbps: 450, aKbps: 32, fill: 0.92 };
const PART_SEC = Number(process.env.AI_BRIDGE_TG_PART_SEC) || 0;   // tests: force a part length

// durationSec → { parts, partSec, vKbps }: the fewest equal parts that keep vKbps ≥ vMinKbps
function encodePlan(durationSec, maxBytes = MAX_BYTES) {
  const d = Math.max(1, Number(durationSec) || 1);
  const bits = maxBytes * ENC.fill * 8;
  const fitV = (sec) => Math.floor(bits / sec / 1000) - ENC.aKbps;
  let parts = PART_SEC ? Math.ceil(d / PART_SEC) : 1;
  if (!PART_SEC) while (fitV(Math.ceil(d / parts)) < ENC.vMinKbps && parts < 50) parts++;
  const partSec = PART_SEC || Math.ceil(d / parts);
  return { parts, partSec, vKbps: Math.max(30, Math.min(ENC.vMaxKbps, fitV(partSec))) };
}

function err(code, message) { const e = new Error(message); e.code = code; return e; }

const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;
// "https://meet.google.com/thf-zfks-atc?authuser=0", "meet.google.com/thf-zfks-atc", "thf-zfks-atc" → "thf-zfks-atc"
function meetCode(input) {
  const s = String(input || "").trim().toLowerCase();
  const m = s.match(/(?:meet\.google\.com\/)?([a-z]{3}-[a-z]{4}-[a-z]{3})(?:$|[/?#\s])/);
  return m && MEET_CODE.test(m[1]) ? m[1] : null;
}

// A link to a group or to a topic in it, as Telegram's "Copy link" gives it:
//   https://t.me/c/3738156954/1552        → {chatId:"-1003738156954", threadId:1552}  (a topic)
//   https://t.me/c/3738156954/1552/1600   → the same topic (a message in it)
//   https://t.me/c/3738156954             → {chatId:"-1003738156954"}
// null when it is not such a link.
function tgLink(input) {
  const m = String(input || "").trim().match(/^(?:https?:\/\/)?t\.me\/c\/(\d{5,})(?:\/(\d+))?(?:\/(\d+))?\/?(?:[?#].*)?$/i);
  if (!m) return null;
  const out = { chatId: "-100" + m[1] };
  if (m[2]) out.threadId = Number(m[2]);
  return out;
}

// KEY=value lines; quotes stripped; an inline " # comment" dropped (a token has no spaces).
function readEnvFile(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return {}; }
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^["']/.test(v)) { const q = v[0]; const end = v.indexOf(q, 1); v = end > 0 ? v.slice(1, end) : v.slice(1); }
    else v = v.split(/\s+#/)[0].split(/\s+/)[0];
    out[m[1]] = v;
  }
  return out;
}

function botToken() {
  const t = (process.env.TELEGRAM_BOT_TOKEN || readEnvFile(ENV_FILE).TELEGRAM_BOT_TOKEN || "").trim();
  return /^\d+:[A-Za-z0-9_-]{20,}$/.test(t) ? t : "";
}

// ---------- rules ----------
function loadConfig() {
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return { rules: Array.isArray(c.rules) ? c.rules : [] };
  } catch { return { rules: [] }; }
}

function cleanRules(rules) {
  if (!Array.isArray(rules)) throw err("bad_request", "rules must be a list");
  const out = [], seen = new Set();
  for (const r of rules) {
    const code = meetCode(r && r.meet);
    if (!code) throw err("bad_request", `не похоже на ссылку Google Meet: ${String(r && r.meet || "").slice(0, 80)}`);
    const chatId = String(r.chatId || "").trim();
    if (!/^-?\d{5,}$/.test(chatId) && !/^@[A-Za-z0-9_]{5,}$/.test(chatId)) throw err("bad_request", `не похоже на id группы: ${chatId.slice(0, 40)}`);
    if (seen.has(code)) throw err("bad_request", `встреча ${code} указана дважды`);
    seen.add(code);
    const rule = { meet: code, chatId, chatTitle: String(r.chatTitle || "").slice(0, 120) };
    if (r.summary === false) rule.summary = false;   // default: a summary after the call
    if (r.video === false) rule.video = false;       // default: the video itself too
    if (r.threadId != null && r.threadId !== "") {
      const t = Number(r.threadId);
      if (!Number.isInteger(t) || t < 1) throw err("bad_request", `не похоже на номер топика: ${String(r.threadId).slice(0, 40)}`);
      rule.threadId = t;
      if (r.threadTitle) rule.threadTitle = String(r.threadTitle).slice(0, 120);
    }
    out.push(rule);
  }
  return out;
}

function saveRules(rules) {
  const clean = cleanRules(rules);
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const tmp = CONFIG_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({ rules: clean }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
  return clean;
}

const ruleFor = (code) => loadConfig().rules.find((r) => r.meet === code) || null;

// ---------- Bot API ----------
async function api(method, body) {
  const token = botToken();
  if (!token) throw err("no_token", `нет токена бота: добавьте TELEGRAM_BOT_TOKEN=… в ${ENV_FILE}`);
  let res;
  try {
    res = await fetch(`${API}/bot${token}/${method}`, body instanceof FormData
      ? { method: "POST", body }
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  } catch (e) {
    throw err("network", `Telegram недоступен (${e.cause && e.cause.code || e.message})`);
  }
  let j = null;
  try { j = await res.json(); } catch {}
  if (!j || !j.ok) {
    const d = (j && j.description) || `HTTP ${res.status}`;
    const e = err(res.status === 401 ? "bad_token" : "telegram", res.status === 401 ? "Telegram не принял токен бота (401)" : `Telegram: ${d}`);
    e.status = res.status;
    throw e;
  }
  return j.result;
}

async function status() {
  const out = { envFile: ENV_FILE, token: !!botToken(), rules: loadConfig().rules };
  if (out.token) {
    try { const me = await api("getMe"); out.bot = { username: me.username, name: me.first_name }; }
    catch (e) { out.botError = e.message; }
  }
  return out;
}

// Groups the bot has been added to or seen messages in — what getUpdates still holds (24 h).
async function knownChats() {
  let updates;
  try { updates = await api("getUpdates", { allowed_updates: ["message", "my_chat_member", "channel_post"], limit: 100 }); }
  catch (e) {
    if (e.status === 409) throw err("webhook", "у этого бота включён webhook, список групп недоступен — укажите id группы вручную");
    throw e;
  }
  const chats = new Map();
  for (const u of updates) {
    const c = (u.my_chat_member || u.message || u.channel_post || {}).chat;
    if (c && c.type !== "private") chats.set(String(c.id), { id: String(c.id), title: c.title || c.username || String(c.id), type: c.type });
  }
  return [...chats.values()];
}

const thread = (threadId) => threadId ? { message_thread_id: Number(threadId) } : {};
const testMessage = (chatId, threadId) => api("sendMessage", { chat_id: chatId, ...thread(threadId), text: "AI Browser Bridge: сюда будут приходить записи звонков Google Meet." });

// ---------- preparing parts ----------
function run(bin, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    let tail = "";
    p.stderr.on("data", (d) => { tail = (tail + d).slice(-2000); });
    p.on("error", reject);
    p.on("close", (code) => code === 0 ? resolve() : reject(err("ffmpeg", `ffmpeg завершился с кодом ${code}: ${tail.trim().split("\n").pop()}`)));
  });
}

function findFfmpeg() {
  for (const p of [process.env.AI_BRIDGE_FFMPEG, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// The ffmpeg args that re-encode src small and cut it into plan.partSec pieces dir/part-000.mp4, …
function encodeArgs(src, dir, plan) {
  const v = plan.vKbps;
  return ["-hide_banner", "-loglevel", "error", "-y", "-i", src,
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `scale=-2:'min(${ENC.height},ih)',fps=${ENC.fps}`,
    "-c:v", "libx264", "-preset", "veryfast", "-b:v", `${v}k`, "-maxrate", `${Math.round(v * 1.3)}k`, "-bufsize", `${v * 2}k`,
    "-pix_fmt", "yuv420p", "-force_key_frames", `expr:gte(t,n_forced*${plan.partSec})`,
    "-c:a", "aac", "-b:a", `${ENC.aKbps}k`, "-ac", "1",
    "-f", "segment", "-segment_time", String(plan.partSec), "-reset_timestamps", "1",
    "-segment_format_options", "movflags=+faststart",
    path.join(dir, "part-%03d.mp4")];
}

// the length of a media file in seconds, from ffprobe next to ffmpeg (0 when it cannot tell)
function probeDuration(ff, file) {
  return new Promise((resolve) => {
    const probe = path.join(path.dirname(ff), "ffprobe");
    if (!fs.existsSync(probe)) return resolve(0);
    const p = spawn(probe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.on("error", () => resolve(0));   // noreport: no duration → the caller falls back to the size estimate
    p.on("close", () => resolve(Number(out.trim()) || 0));
  });
}

async function prepareParts(file, jobId, durationSec) {
  if (fs.statSync(file).size <= MAX_BYTES) return { parts: [file], dir: null };
  const ff = findFfmpeg();
  if (!ff) throw err("ffmpeg", "запись больше 50 МБ, а ffmpeg, чтобы её сжать, не найден");
  // the recorder's own ~4 Mbit/s is the fallback guess when ffprobe is missing
  const dur = (await probeDuration(ff, file)) || durationSec || fs.statSync(file).size * 8 / 4e6;
  const dir = path.join(TMP_DIR, jobId);
  fs.mkdirSync(dir, { recursive: true });
  let plan = encodePlan(dur);
  for (let attempt = 1; ; attempt++) {
    for (const f of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, f));
    await run(ff, encodeArgs(file, dir, plan));
    const parts = fs.readdirSync(dir).filter((f) => /^part-\d+\.mp4$/.test(f)).sort().map((f) => path.join(dir, f));
    if (!parts.length) throw err("ffmpeg", "ffmpeg не выдал ни одной части");
    const big = parts.find((p) => fs.statSync(p).size > MAX_BYTES);
    if (!big) return { parts, dir };
    // a busy screen can overshoot the average: once more, a third lower
    if (attempt >= 2) throw err("too_big", `часть ${path.basename(big)} всё равно больше 50 МБ`);
    plan = { ...plan, vKbps: Math.max(30, Math.round(plan.vKbps * 0.66)) };
  }
}

async function sendVideo(chatId, file, caption, threadId) {
  const fd = new FormData();
  fd.append("chat_id", chatId);
  if (threadId) fd.append("message_thread_id", String(threadId));
  fd.append("caption", caption);
  fd.append("supports_streaming", "true");
  fd.append("video", await fs.openAsBlob(file, { type: "video/mp4" }), path.basename(file));
  return api("sendVideo", fd);
}

async function sendHtml(chatId, threadId, html) {
  return api("sendMessage", { chat_id: chatId, ...thread(threadId), text: html, parse_mode: "HTML", link_preview_options: { is_disabled: true } });
}

async function sendDocument(chatId, threadId, file, caption) {
  const fd = new FormData();
  fd.append("chat_id", chatId);
  if (threadId) fd.append("message_thread_id", String(threadId));
  if (caption) fd.append("caption", caption);
  fd.append("document", await fs.openAsBlob(file, { type: "text/plain" }), path.basename(file));
  return api("sendDocument", fd);
}

// ---------- jobs ----------
const jobs = new Map();   // id -> job (the last 30, in memory: a server restart forgets them)

function captionFor({ code, title, startedAt, durationSec }) {
  const d = new Date(startedAt || Date.now());
  const p = (n) => String(n).padStart(2, "0");
  const when = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  const len = durationSec ? ` · ${Math.max(1, Math.round(durationSec / 60))} мин` : "";
  const name = String(title || "").replace(/\s*[-–—]\s*Google Meet\s*$/i, "").replace(/^Meet\s*[-–—:]\s*/i, "").trim();
  return `Звонок Google Meet${name && name !== code ? ` «${name.slice(0, 80)}»` : ""} (${code}) · ${when}${len}`;
}

function startJob({ file, chatId, chatTitle, threadId, caption, durationSec }) {
  const id = "tg-" + crypto.randomBytes(4).toString("hex");
  const job = { id, file, chatId, threadId: threadId || null, chatTitle: chatTitle || chatId, state: "preparing", part: 0, parts: 0, error: "", at: Date.now() };
  jobs.set(id, job);
  while (jobs.size > 30) jobs.delete(jobs.keys().next().value);
  (async () => {
    let dir = null;
    try {
      const prep = await prepareParts(file, id, durationSec);
      dir = prep.dir;
      job.parts = prep.parts.length;
      job.state = "sending";
      for (let i = 0; i < prep.parts.length; i++) {
        job.part = i + 1;
        const cap = prep.parts.length > 1 ? `${caption} · часть ${i + 1}/${prep.parts.length}` : caption;
        let last;
        for (let attempt = 1; attempt <= 3; attempt++) {   // a dropped upload of a 45 MB part is worth retrying
          try { await sendVideo(chatId, prep.parts[i], cap, threadId); last = null; break; }
          catch (e) {
            // noreport: retried; the job's error carries the final failure to the user
            last = e;
            if (e.code === "bad_token" || (e.status >= 400 && e.status < 500 && e.status !== 429)) break;
            await new Promise((r) => setTimeout(r, 3000 * attempt));
          }
        }
        if (last) throw last;
      }
      job.state = "done";
      console.log(`[telegram] ${id} sent ${job.parts} part(s) to ${chatId}`);
    } catch (e) {
      job.state = "failed";
      job.error = String(e && e.message || e);
      console.log(`[telegram] ${id} failed: ${job.error}`);
    } finally {
      job.doneAt = Date.now();
      if (dir) fs.rm(dir, { recursive: true, force: true }, () => {});
    }
  })();
  return job;
}

// The call's summary: transcribe → summarize → file both next to the recording → post to the rule's
// group/topic (the summary as a message, the transcript as a file). rule may be null: then only filed.
function startSummaryJob({ file, meet, rule, durationSec }) {
  const sm = require("./summary");
  const id = "sum-" + crypto.randomBytes(4).toString("hex");
  const job = { id, kind: "summary", file, chatTitle: rule ? rule.chatTitle || rule.chatId : "", state: "transcribing", error: "", at: Date.now() };
  jobs.set(id, job);
  while (jobs.size > 30) jobs.delete(jobs.keys().next().value);
  (async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aib-sum-"));
    try {
      const lack = sm.missing();
      if (lack.length) throw err("missing", `для сводки не хватает: ${lack.join(", ")}`);
      const base = file.replace(/\.mp4$/i, "");
      const transcript = await sm.transcribe(file, { lang: (rule && rule.lang) || "ru", tmp });
      const tFile = base + ".transcript.txt";
      fs.writeFileSync(tFile, transcript + "\n");
      job.transcript = tFile;
      job.state = "summarizing";
      const when = captionFor({ ...meet, durationSec }).split(" · ").slice(1).join(" · ");
      const words = transcript.split(/\s+/).filter(Boolean).length;
      const summary = words < 15
        ? "## Кратко\nВ записи почти нет речи — сводку делать не из чего."
        : await sm.summarize(transcript, { title: meet.title, code: meet.code, when, tmp });
      const sFile = base + ".summary.md";
      fs.writeFileSync(sFile, `# ${captionFor({ ...meet, durationSec })}\n\n${summary}\n`);
      job.summary = sFile;
      if (rule) {
        job.state = "sending";
        const head = `<b>Сводка звонка</b> · ${sm.toTelegramHtml(captionFor({ ...meet, durationSec }).replace(/^Звонок Google Meet\s*/, ""))}`;
        const parts = sm.splitMessage(`${head}\n\n${sm.toTelegramHtml(summary)}`);
        for (const part of parts) await sendHtml(rule.chatId, rule.threadId, part);
        if (words >= 15) await sendDocument(rule.chatId, rule.threadId, tFile, "Расшифровка звонка (автоматическая)");
      }
      job.state = "done";
      console.log(`[summary] ${id} done: ${words} words${rule ? ` → ${rule.chatId}` : ""}`);
    } catch (e) {
      job.state = "failed";
      job.error = String(e && e.message || e);
      console.log(`[summary] ${id} failed: ${job.error}`);
    } finally {
      job.doneAt = Date.now();
      fs.rm(tmp, { recursive: true, force: true }, () => {});
    }
  })();
  return job;
}

const jobView = (j) => j && { id: j.id, kind: j.kind || "video", state: j.state, part: j.part, parts: j.parts, chatTitle: j.chatTitle,
  error: j.error, file: j.summary || j.file };
const getJobs = (ids) => (Array.isArray(ids) ? ids : [...jobs.keys()]).map((id) => jobView(jobs.get(id)) || { id, state: "lost" });

module.exports = {
  meetCode, tgLink, readEnvFile, botToken, loadConfig, saveRules, cleanRules, ruleFor,
  status, knownChats, testMessage, startJob, startSummaryJob, getJobs, captionFor, encodeArgs, encodePlan, prepareParts,
  CONFIG_FILE, ENV_FILE, PART_SEC,
};
