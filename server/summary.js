// After a Google Meet call: what was it about. The recording's sound is transcribed on this Mac
// (whisper.cpp, Metal, large-v3-turbo, a VAD that skips silence: an hour takes a couple of
// minutes), then Claude (the `claude` CLI next to this node, the user's own subscription) writes
// the summary: what was discussed, what was agreed, the tasks, the epics and ideas that came up.
// Both are filed next to the recording (<name>.transcript.txt, <name>.summary.md) and, when the
// call has a Telegram rule, posted to its group/topic: the summary as a message, the transcript as
// a file.
//
// Models: ~/.ai-browser-bridge/models/ggml-large-v3-turbo-q5_0.bin and ggml-silero-v5.1.2.bin
// (AI_BRIDGE_WHISPER_MODEL / AI_BRIDGE_VAD_MODEL override them).
const os = require("os");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { DIR } = require("./token");

const MODELS = path.join(DIR, "models");
const WHISPER_MODEL = process.env.AI_BRIDGE_WHISPER_MODEL || path.join(MODELS, "ggml-large-v3-turbo-q5_0.bin");
const VAD_MODEL = process.env.AI_BRIDGE_VAD_MODEL || path.join(MODELS, "ggml-silero-v5.1.2.bin");

function err(code, message) { const e = new Error(message); e.code = code; return e; }

function which(names, extraDirs = []) {
  const dirs = [...extraDirs, "/opt/homebrew/bin", "/usr/local/bin", ...(process.env.PATH || "").split(":")];
  for (const n of names) {
    if (n.includes("/")) { if (fs.existsSync(n)) return n; continue; }
    for (const d of dirs) { const p = path.join(d, n); if (d && fs.existsSync(p)) return p; }
  }
  return null;
}
const ffmpeg = () => which([process.env.AI_BRIDGE_FFMPEG || "ffmpeg"].filter(Boolean));
const whisperCli = () => which([process.env.AI_BRIDGE_WHISPER || "whisper-cli"]);
const claudeCli = () => which([process.env.AI_BRIDGE_CLAUDE || "claude"], [path.dirname(process.execPath)]);

// What is missing for a summary — [] when everything is in place.
function missing() {
  const out = [];
  if (!ffmpeg()) out.push("ffmpeg");
  if (!whisperCli()) out.push("whisper.cpp (brew install whisper-cpp)");
  if (!fs.existsSync(WHISPER_MODEL)) out.push(`модель ${path.basename(WHISPER_MODEL)} в ${MODELS}`);
  if (!claudeCli()) out.push("claude (Claude Code CLI)");
  return out;
}

function run(bin, args, { input, cwd, env, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, env: env || process.env, stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"] });
    let out = "", errTail = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { errTail = (errTail + d).slice(-2000); });
    const timer = timeoutMs ? setTimeout(() => p.kill("SIGTERM"), timeoutMs) : null;
    p.on("error", (e) => { clearTimeout(timer); reject(e); });
    p.on("close", (code, sig) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      const last = errTail.trim().split("\n").filter(Boolean).pop() || out.trim().split("\n").pop() || "";
      reject(err("exit", `${path.basename(bin)} ${sig ? `остановлен (${sig})` : `завершился с кодом ${code}`}: ${last.slice(0, 300)}`));
    });
    if (input != null) { p.stdin.on("error", () => {}); p.stdin.end(input); }
  });
}

// whisper-cli prints "[00:01:52.480 --> 00:01:59.740]   text" → "[01:52] text" (hours only when there are any)
function formatTranscript(stdout) {
  const lines = [];
  for (const l of String(stdout).split("\n")) {
    const m = l.match(/^\[(\d\d):(\d\d):(\d\d)\.\d+\s+-->\s+[^\]]+\]\s*(.*)$/);
    if (!m || !m[4].trim()) continue;
    const t = m[1] === "00" ? `${m[2]}:${m[3]}` : `${Number(m[1])}:${m[2]}:${m[3]}`;
    const text = m[4].trim();
    if (lines.length && lines[lines.length - 1].endsWith("] " + text)) continue;   // a stuck repeat
    lines.push(`[${t}] ${text}`);
  }
  return lines.join("\n");
}

async function transcribe(file, { lang = "ru", tmp } = {}) {
  const wav = path.join(tmp, "audio.wav");
  await run(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav]);
  const args = ["-m", WHISPER_MODEL, "-f", wav, "-l", lang || "ru", "-mc", "0", "-np"];
  if (fs.existsSync(VAD_MODEL)) args.push("--vad", "-vm", VAD_MODEL);
  const out = await run(whisperCli(), args, { timeoutMs: 60 * 60 * 1000 });
  fs.rm(wav, { force: true }, () => {});
  return formatTranscript(out);
}

const PROMPT = `Ниже — автоматическая расшифровка рабочего звонка в Google Meet (whisper, без разметки, кто говорит; в ней бывают ошибки распознавания — исправляй очевидные по смыслу, но не выдумывай). Время в квадратных скобках — от начала записи.

Напиши короткую сводку для рабочего чата: её читают за минуту, чтобы понять, что решили и кто что делает. Не пересказывай ход разговора — только то, что меняет работу. Мелкое объединяй или опускай: полная расшифровка приложена отдельным файлом.

Строго в таком виде, обычным текстом, без Markdown-таблиц, заголовки — строки, начинающиеся с «## »:

## Кратко
1–2 предложения: зачем созвонились и чем закончилось.

## Решения
• что решили — одной строкой (не больше 5 пунктов)

## Задачи
• Кто — что сделать — срок, если назван (исполнитель не назван — пункт сразу с дела, без «кто: не назван»; не больше 7 пунктов)

## Идеи и эпики
• крупное направление или идея — одной строкой, с тем, почему это важно (не больше 4 пунктов)

## Открытые вопросы
• что осталось нерешённым (не больше 3 пунктов)

Каждый пункт — одна строка, до 20 слов, без вводных слов и без времени. Вся сводка — не больше 250 слов. Пустой раздел — одна строка «— нет». Не добавляй вступлений и заключений от себя. Если расшифровка почти пустая или неразборчивая, так и напиши в «Кратко» и не заполняй остальное догадками.`;

async function summarize(transcript, { title, code, when, tmp }) {
  const head = `Встреча: ${title || code} (${code}), ${when}.\n\nРасшифровка:\n`;
  const env = { ...process.env, PATH: [path.dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", process.env.PATH || ""].join(":") };
  const out = await run(claudeCli(), ["-p", PROMPT, "--output-format", "text", "--tools", "", "--no-session-persistence"],
    { input: head + transcript, cwd: tmp, env, timeoutMs: 15 * 60 * 1000 });
  const text = out.trim();
  if (!text) throw err("empty", "Claude вернул пустую сводку");
  return text;
}

// "## Кратко" → <b>Кратко</b>; the rest HTML-escaped: Telegram's parse_mode HTML
function toTelegramHtml(text) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return text.split("\n").map((l) => {
    const h = l.match(/^#{1,3}\s+(.*)$/);
    return h ? `<b>${esc(h[1].trim())}</b>` : esc(l.replace(/^\s*[-*]\s+/, "• ")).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  }).join("\n");
}

// Telegram takes ≤4096 characters a message: split on blank lines (then on lines), never inside a tag.
function splitMessage(html, max = 3900) {
  const parts = [];
  let cur = "";
  const push = () => { if (cur.trim()) parts.push(cur.trim()); cur = ""; };
  for (const block of html.split(/\n(?=<b>)/)) {
    if ((cur + "\n" + block).length <= max) { cur = cur ? cur + "\n" + block : block; continue; }
    push();
    if (block.length <= max) { cur = block; continue; }
    for (const line of block.split("\n")) {
      if ((cur + "\n" + line).length > max) push();
      cur = cur ? cur + "\n" + line : line.slice(0, max);
    }
  }
  push();
  return parts;
}

module.exports = { missing, transcribe, summarize, formatTranscript, toTelegramHtml, splitMessage, PROMPT, WHISPER_MODEL, VAD_MODEL };
