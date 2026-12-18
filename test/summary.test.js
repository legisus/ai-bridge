// server/summary.js + the summary job in server/telegram.js: transcript formatting, Telegram HTML
// and splitting, and the whole job with stand-in whisper-cli / claude (no model, no network).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "aib-sum-"));
process.env.AI_BRIDGE_HOME = HOME;
let passed = 0;
const ok = (name) => { passed++; console.log("ok -", name); };

(async () => {
  // stand-ins: whisper-cli prints a transcript with a stuck repeat; claude echoes what it was given
  const bin = path.join(HOME, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "whisper-cli"), `#!/bin/sh
echo "[00:00:11.390 --> 00:00:22.910]   Давай сделаем лендинг до пятницы."
echo "[00:00:22.910 --> 00:00:30.000]   Давай сделаем лендинг до пятницы."
echo "[00:01:02.000 --> 00:01:05.000]   Данил берёт, я пишу тексты, потом созвон в понедельник по эпику маркетолога."
echo "[01:02:03.000 --> 01:02:05.000]   Всё, пока."
echo "[01:02:05.000 --> 01:02:06.000]   "
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh
cat > "${HOME}/claude-stdin.txt"
printf '%s' "$@" > "${HOME}/claude-args.txt"
printf '## Кратко\\nЛендинг до пятницы <b>&</b> тексты.\\n\\n## Задачи\\n- Данил — лендинг — пятница\\n'
`, { mode: 0o755 });
  process.env.AI_BRIDGE_WHISPER = path.join(bin, "whisper-cli");
  process.env.AI_BRIDGE_CLAUDE = path.join(bin, "claude");
  fs.mkdirSync(path.join(HOME, "models"));
  fs.writeFileSync(path.join(HOME, "models", "ggml-large-v3-turbo-q5_0.bin"), "x");

  const sm = require("../server/summary");

  assert.strictEqual(sm.formatTranscript("[00:01:52.480 --> 00:01:59.740]   Привет\n[00:01:59.740 --> 00:02:00.000]   Привет\nnoise\n[01:00:05.000 --> 01:00:06.000]   Пока"),
    "[01:52] Привет\n[1:00:05] Пока");
  ok("formatTranscript: timestamps, repeats and junk dropped");

  assert.strictEqual(sm.toTelegramHtml("## Кратко\n- a <b> & **жирно**\n* b"), "<b>Кратко</b>\n• a &lt;b&gt; &amp; <b>жирно</b>\n• b");
  ok("toTelegramHtml");

  const long = Array.from({ length: 6 }, (_, i) => `<b>Раздел ${i}</b>\n` + "строка текста\n".repeat(60)).join("\n");
  const parts = sm.splitMessage(long, 1000);
  assert.ok(parts.length > 4 && parts.every((p) => p.length <= 1000));
  assert.strictEqual(parts.join("\n").replace(/\s+/g, ""), long.replace(/\s+/g, ""));
  ok(`splitMessage: ${parts.length} parts ≤ 1000, nothing lost`);

  // the job: a real (tiny) mp4 → transcript + summary next to it → message + document to a fake Bot API
  const ff = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => fs.existsSync(p));
  if (!ff) { console.log("skip - no ffmpeg"); console.log(`ALL ${passed} PASS`); return; }
  const calls = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => { calls.push({ method: req.url.split("/").pop(), body }); res.setHeader("content-type", "application/json"); res.end('{"ok":true,"result":{}}'); });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  process.env.AI_BRIDGE_TG_API = `http://127.0.0.1:${srv.address().port}`;
  fs.writeFileSync(path.join(HOME, ".env"), "TELEGRAM_BOT_TOKEN=123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n");
  const tg = require("../server/telegram");

  const rec = path.join(HOME, "2026-12-18 14-05 Планёрка (thf-zfks-atc).mp4");
  execFileSync(ff, ["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=300", "-f", "lavfi", "-i", "color=size=320x240", "-t", "2", "-shortest", rec]);
  const meet = { code: "thf-zfks-atc", title: "Планёрка - Google Meet", startedAt: new Date(2026, 11, 18, 14, 5).getTime() };
  const rule = { meet: "thf-zfks-atc", chatId: "-1003738156954", chatTitle: "Second brain", threadId: 1552 };
  const job = tg.startSummaryJob({ file: rec, meet, rule, durationSec: 3725 });
  for (let i = 0; i < 100 && !["done", "failed"].includes(tg.getJobs([job.id])[0].state); i++) await new Promise((r) => setTimeout(r, 100));
  const j = tg.getJobs([job.id])[0];
  assert.strictEqual(j.state, "done", j.error);
  assert.strictEqual(j.kind, "summary");
  const base = rec.replace(/\.mp4$/, "");
  assert.strictEqual(fs.readFileSync(base + ".transcript.txt", "utf8"),
    "[00:11] Давай сделаем лендинг до пятницы.\n[01:02] Данил берёт, я пишу тексты, потом созвон в понедельник по эпику маркетолога.\n[1:02:03] Всё, пока.\n");
  const md = fs.readFileSync(base + ".summary.md", "utf8");
  assert.ok(md.startsWith("# Звонок Google Meet «Планёрка» (thf-zfks-atc) · 2026-12-18 14:05 · 62 мин\n"));
  assert.ok(md.includes("## Задачи"));
  assert.strictEqual(j.file, base + ".summary.md");
  // claude got the meeting line + the transcript on stdin, ran with tools off and no session saved
  const stdin = fs.readFileSync(path.join(HOME, "claude-stdin.txt"), "utf8");
  assert.ok(stdin.startsWith("Встреча: Планёрка - Google Meet (thf-zfks-atc), 2026-12-18 14:05 · 62 мин."));
  assert.ok(stdin.includes("[01:02] Данил берёт"));
  const args = fs.readFileSync(path.join(HOME, "claude-args.txt"), "utf8");
  assert.ok(args.includes("--no-session-persistence") && args.includes("--tools"));
  // Telegram: the summary as HTML into the topic, then the transcript as a file
  assert.deepStrictEqual(calls.map((c) => c.method), ["sendMessage", "sendDocument"]);
  const msg = JSON.parse(calls[0].body);
  assert.strictEqual(msg.message_thread_id, 1552);
  assert.strictEqual(msg.parse_mode, "HTML");
  assert.ok(msg.text.startsWith("<b>Сводка звонка</b> · «Планёрка» (thf-zfks-atc)"));
  assert.ok(msg.text.includes("<b>Кратко</b>\nЛендинг до пятницы &lt;b&gt;&amp;&lt;/b&gt; тексты.") && msg.text.includes("• Данил — лендинг — пятница"));
  assert.ok(calls[1].body.includes('name="message_thread_id"') && calls[1].body.includes(".transcript.txt"));
  ok("startSummaryJob: transcript + summary filed, posted to the topic");

  // nothing said → no Claude call, a one-line summary, no transcript file sent
  fs.writeFileSync(path.join(bin, "whisper-cli"), "#!/bin/sh\necho '[00:00:01.000 --> 00:00:02.000]   Угу.'\n", { mode: 0o755 });
  fs.rmSync(path.join(HOME, "claude-stdin.txt"));
  calls.length = 0;
  const j2 = tg.startSummaryJob({ file: rec, meet, rule, durationSec: 60 });
  for (let i = 0; i < 100 && !["done", "failed"].includes(tg.getJobs([j2.id])[0].state); i++) await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(tg.getJobs([j2.id])[0].state, "done");
  assert.ok(!fs.existsSync(path.join(HOME, "claude-stdin.txt")));
  assert.deepStrictEqual(calls.map((c) => c.method), ["sendMessage"]);
  assert.ok(JSON.parse(calls[0].body).text.includes("почти нет речи"));
  ok("silent call: no Claude, a short note");

  // a missing piece is named
  process.env.AI_BRIDGE_WHISPER = path.join(bin, "nope");
  const j3 = tg.startSummaryJob({ file: rec, meet, rule: null });
  for (let i = 0; i < 50 && !["done", "failed"].includes(tg.getJobs([j3.id])[0].state); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(tg.getJobs([j3.id])[0].error, /whisper\.cpp/);
  ok("missing whisper is named");

  srv.close();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`ALL ${passed} PASS`);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
