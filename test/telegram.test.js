// server/telegram.js: rules, the env token, captions, the small encode in parts, and the
// upload job against a fake Bot API (no network, no real bot).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "aib-tg-"));
process.env.AI_BRIDGE_HOME = HOME;
delete process.env.TELEGRAM_BOT_TOKEN;

let passed = 0;
const ok = (name) => { passed++; console.log("ok -", name); };

(async () => {
  // a fake Bot API: records every call, answers like Telegram
  const calls = [];
  const srv = http.createServer((req, res) => {
    let size = 0;
    req.on("data", (d) => { size += d.length; });
    req.on("end", () => {
      const m = req.url.match(/^\/bot([^/]+)\/(\w+)$/);
      calls.push({ token: m[1], method: m[2], size, type: req.headers["content-type"] || "" });
      res.setHeader("content-type", "application/json");
      if (m[1] !== "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA") { res.statusCode = 401; return res.end('{"ok":false,"description":"Unauthorized"}'); }
      if (m[2] === "getMe") return res.end('{"ok":true,"result":{"username":"second_brain_bot","first_name":"SB"}}');
      if (m[2] === "getUpdates") return res.end(JSON.stringify({ ok: true, result: [
        { update_id: 1, my_chat_member: { chat: { id: -1001234567890, title: "Second brain", type: "supergroup" } } },
        { update_id: 2, message: { chat: { id: 42, type: "private", first_name: "A" } } },
      ] }));
      return res.end('{"ok":true,"result":{"message_id":1}}');
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  process.env.AI_BRIDGE_TG_API = `http://127.0.0.1:${srv.address().port}`;
  process.env.AI_BRIDGE_TG_MAX_BYTES = "20000";   // anything bigger is "over the limit" → encoded in parts
  process.env.AI_BRIDGE_TG_PART_SEC = "2";
  const tg = require("../server/telegram");

  // the encode plan: one video while it fits, then the fewest equal parts
  {
    const saved = process.env.AI_BRIDGE_TG_PART_SEC;
    delete process.env.AI_BRIDGE_TG_PART_SEC;
    delete require.cache[require.resolve("../server/telegram")];
    const plain = require("../server/telegram");
    const MB49 = 49 * 1024 * 1024;
    const p33 = plain.encodePlan(33 * 60, MB49);
    assert.strictEqual(p33.parts, 1, "a 33-minute call is one video");
    assert.ok(p33.vKbps >= 150 && p33.vKbps <= 170, `33 min: ${p33.vKbps}k`);
    assert.strictEqual(plain.encodePlan(5 * 60, MB49).vKbps, 450, "a short call keeps the ceiling");
    const p60 = plain.encodePlan(60 * 60, MB49);
    assert.strictEqual(p60.parts, 2);
    assert.strictEqual(p60.partSec, 1800);
    assert.ok(plain.encodePlan(180 * 60, MB49).vKbps >= 100, "parts never go under the floor");
    process.env.AI_BRIDGE_TG_PART_SEC = saved;
    delete require.cache[require.resolve("../server/telegram")];
  }
  ok("encodePlan");

  // meeting links
  assert.strictEqual(tg.meetCode("https://meet.google.com/thf-zfks-atc"), "thf-zfks-atc");
  assert.strictEqual(tg.meetCode("https://meet.google.com/thf-zfks-atc?authuser=1"), "thf-zfks-atc");
  assert.strictEqual(tg.meetCode("  THF-ZFKS-ATC "), "thf-zfks-atc");
  assert.strictEqual(tg.meetCode("https://meet.google.com/landing"), null);
  assert.strictEqual(tg.meetCode("thf-zfks-atcx"), null);
  ok("meetCode");

  // topic links (Telegram's "Copy link")
  assert.deepStrictEqual(tg.tgLink("https://t.me/c/3738156954/1552"), { chatId: "-1003738156954", threadId: 1552 });
  assert.deepStrictEqual(tg.tgLink("t.me/c/3738156954/1552/1600"), { chatId: "-1003738156954", threadId: 1552 });
  assert.deepStrictEqual(tg.tgLink("https://t.me/c/3738156954"), { chatId: "-1003738156954" });
  assert.strictEqual(tg.tgLink("https://t.me/omnigems"), null);
  ok("tgLink");

  // the token: from the env file, a quoted value, an inline comment, junk refused
  const env = path.join(HOME, ".env");
  assert.strictEqual(tg.botToken(), "");
  fs.writeFileSync(env, "OTHER=1\nTELEGRAM_BOT_TOKEN=123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA # second brain bot\n");
  assert.strictEqual(tg.botToken(), "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  fs.writeFileSync(env, 'export TELEGRAM_BOT_TOKEN="123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"\n');
  assert.strictEqual(tg.botToken(), "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  fs.writeFileSync(env, "TELEGRAM_BOT_TOKEN=changeme\n");
  assert.strictEqual(tg.botToken(), "");
  ok("botToken from ~/.ai-browser-bridge/.env");

  // no token → a clear refusal that names the file
  await assert.rejects(tg.knownChats(), (e) => e.code === "no_token" && e.message.includes(".env"));
  const st0 = await tg.status();
  assert.strictEqual(st0.token, false);
  ok("no token");

  // rules: saved cleaned, refused when malformed or duplicated
  const saved = tg.saveRules([{ meet: "https://meet.google.com/thf-zfks-atc", chatId: "-1001234567890", chatTitle: "Second brain" }]);
  assert.deepStrictEqual(saved, [{ meet: "thf-zfks-atc", chatId: "-1001234567890", chatTitle: "Second brain" }]);
  assert.strictEqual(tg.ruleFor("thf-zfks-atc").chatTitle, "Second brain");
  assert.strictEqual(tg.ruleFor("abc-defg-hij"), null);
  assert.deepStrictEqual(tg.saveRules([{ meet: "thf-zfks-atc", chatId: "-1003738156954", threadId: "1552" }])[0].threadId, 1552);
  assert.throws(() => tg.saveRules([{ meet: "thf-zfks-atc", chatId: "-1003738156954", threadId: "general" }]), /топика/);
  tg.saveRules([{ meet: "https://meet.google.com/thf-zfks-atc", chatId: "-1001234567890", chatTitle: "Second brain" }]);
  assert.throws(() => tg.saveRules([{ meet: "zoom.us/j/1", chatId: "-100123" }]), /Google Meet/);
  assert.throws(() => tg.saveRules([{ meet: "thf-zfks-atc", chatId: "second brain" }]), /id группы/);
  assert.throws(() => tg.saveRules([{ meet: "thf-zfks-atc", chatId: "-1001" + "23456" }, { meet: "THF-ZFKS-ATC", chatId: "-100999999" }]), /дважды/);
  assert.strictEqual((fs.statSync(tg.CONFIG_FILE).mode & 0o777), 0o600);
  ok("rules");

  // with a token: getMe, the groups the bot saw (private chats left out), a test message
  fs.writeFileSync(env, "TELEGRAM_BOT_TOKEN=123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n");
  const st = await tg.status();
  assert.strictEqual(st.bot.username, "second_brain_bot");
  assert.deepStrictEqual(await tg.knownChats(), [{ id: "-1001234567890", title: "Second brain", type: "supergroup" }]);
  await tg.testMessage("-1001234567890");
  assert.strictEqual(calls.at(-1).method, "sendMessage");
  ok("status, knownChats, testMessage");

  // a wrong token: 401 becomes a plain message, the token never appears in it
  fs.writeFileSync(env, "TELEGRAM_BOT_TOKEN=999999:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB\n");
  await assert.rejects(tg.knownChats(), (e) => e.code === "bad_token" && !e.message.includes("BBBB"));
  fs.writeFileSync(env, "TELEGRAM_BOT_TOKEN=123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n");
  ok("bad token");

  // caption
  const cap = tg.captionFor({ code: "thf-zfks-atc", title: "Meet – thf-zfks-atc", startedAt: new Date(2026, 11, 18, 14, 5).getTime(), durationSec: 3540 });
  assert.strictEqual(cap, "Звонок Google Meet (thf-zfks-atc) · 2026-12-18 14:05 · 59 мин");
  assert.ok(tg.captionFor({ code: "abc-defg-hij", title: "Планёрка - Google Meet" }).includes("«Планёрка»"));
  ok("captionFor");

  // a real 7 s video, bigger than the (test) limit → encoded small and sent as parts in order
  const ff = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => fs.existsSync(p));
  if (!ff) console.log("skip - no ffmpeg: the parts test");
  else {
    const src = path.join(HOME, "call.mp4");
    execFileSync(ff, ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30", "-f", "lavfi", "-i", "sine=frequency=440",
      "-t", "7", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", src]);
    assert.ok(fs.statSync(src).size > 20000);
    calls.length = 0;
    const job = tg.startJob({ file: src, chatId: "-1001234567890", chatTitle: "Second brain", caption: "Звонок" });
    for (let i = 0; i < 200 && !["done", "failed"].includes(tg.getJobs([job.id])[0].state); i++) await new Promise((r) => setTimeout(r, 100));
    const j = tg.getJobs([job.id])[0];
    assert.strictEqual(j.state, "done", j.error);
    assert.ok(j.parts >= 3 && j.parts <= 5, `parts: ${j.parts}`);
    const vids = calls.filter((c) => c.method === "sendVideo");
    assert.strictEqual(vids.length, j.parts);
    assert.ok(vids.every((c) => c.type.startsWith("multipart/form-data") && c.size > 1000));
    assert.ok(fs.existsSync(src), "the original stays");
    assert.ok(!fs.existsSync(path.join(HOME, "telegram-parts", job.id)), "the parts are cleaned up");
    assert.deepStrictEqual(tg.getJobs(["tg-nope"]), [{ id: "tg-nope", state: "lost" }]);
    ok(`startJob: ${j.parts} parts sent, temp cleaned`);

    // under the limit → the file itself, one message
    process.env.AI_BRIDGE_TG_MAX_BYTES = String(50 * 1024 * 1024);
    delete require.cache[require.resolve("../server/telegram")];
    const tg2 = require("../server/telegram");
    calls.length = 0;
    const j2 = tg2.startJob({ file: src, chatId: "-1001234567890", caption: "Звонок" });
    for (let i = 0; i < 100 && !["done", "failed"].includes(tg2.getJobs([j2.id])[0].state); i++) await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(tg2.getJobs([j2.id])[0].state, "done");
    assert.strictEqual(calls.filter((c) => c.method === "sendVideo").length, 1);
    ok("startJob: a small file goes as is");
  }

  srv.close();
  fs.rmSync(HOME, { recursive: true, force: true });
  console.log(`ALL ${passed} PASS`);
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
