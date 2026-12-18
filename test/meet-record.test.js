#!/usr/bin/env node
// Meet recorder: file naming, and the extension → server request channel
// ({type:"ext-request"} answered by {type:"ext-response"} on the extension's socket).
const { spawn } = require("child_process");
const WebSocket = require("ws");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = 8797;
const TOKEN_FILE = path.join(os.homedir(), ".ai-browser-bridge", "token");
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "meet-rec-"));
let failures = 0;
const assert = (cond, name) => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); if (!cond) failures++; };

process.env.AI_BRIDGE_MEET_DIR = DIR;
const { meetFileName, mixTracks, findFfmpeg } = require("../server/meet-record");
const { spawnSync } = require("child_process");
const at = new Date(2026, 11, 10, 19, 15).getTime();
assert(meetFileName({ startedAt: at, title: "Meet - OG: Meet", code: "uky-rswz-acq" }) === "2026-12-10 19-15 OG Meet (uky-rswz-acq).mp4", "name: date, meeting title, code");
assert(meetFileName({ startedAt: at, title: "Meet", code: "uky-rswz-acq" }) === "2026-12-10 19-15 Meet (uky-rswz-acq).mp4", "name: bare Meet title");
assert(meetFileName({ startedAt: at, title: "Meet – a/b\\c", code: "../x" }) === "2026-12-10 19-15 a b c.mp4", "name: no path characters, bad code dropped");

(async () => {
  const server = spawn("node", [path.join(__dirname, "..", "server", "server.js")], { env: { ...process.env, BRIDGE_PORT: String(PORT) }, stdio: "pipe" });
  await new Promise((r) => setTimeout(r, 700));
  const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
  const ext = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const replies = new Map();
  await new Promise((resolve) => {
    ext.on("open", () => ext.send(JSON.stringify({ type: "auth", role: "extension", token })));
    ext.on("message", (d) => {
      const m = JSON.parse(d);
      if (m.type === "auth") resolve();
      if (m.type === "ext-response") replies.get(m.id)(m);
    });
  });
  const ask = (id, cmd, params) => new Promise((resolve) => {
    replies.set(id, resolve);
    ext.send(JSON.stringify({ type: "ext-request", id, cmd, params }));
    setTimeout(() => resolve({ timeout: true }), 5000);
  });

  const st = await ask("a", "meetRecordStatus", {});
  assert(st.ok === true && Array.isArray(st.result.recordings), "meetRecordStatus answers on the extension socket");
  const rv = await ask("b", "meetReveal", { file: "/etc/passwd" });
  assert(rv.ok === false && /not a Meet recording/.test(rv.error), "meetReveal refuses a file outside the recordings folder");
  const un = await ask("c", "nope", {});
  assert(un.ok === false && /unknown/.test(un.error), "unknown request is an error, not a hang");
  const bad = await ask("d", "meetRecordStart", {});
  assert(bad.ok === false && bad.code === "bad_request", "meetRecordStart without a window title is refused");

  // two audio tracks (call sound + microphone) → one mixed track, video copied
  const ff = findFfmpeg();
  if (!ff) console.log("SKIP  mixTracks (no ffmpeg)");
  else {
    const src = path.join(DIR, "two.mp4"), dst = path.join(DIR, "one.mp4");
    spawnSync(ff, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=1", "-f", "lavfi", "-i", "sine=f=440:d=1",
      "-f", "lavfi", "-i", "sine=f=660:d=1", "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-c:a", "aac", "-shortest", src]);
    await mixTracks(src, dst, ff);
    const probe = spawnSync(ff.replace(/ffmpeg$/, "ffprobe"), ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", dst], { encoding: "utf8" }).stdout.trim().split("\n");
    assert(probe.filter((t) => t === "audio").length === 1 && probe.includes("video"), "mixTracks: one audio track, video kept");
    let threw = false;
    try { await mixTracks(path.join(DIR, "missing.mp4"), dst, ff); } catch { threw = true; }
    assert(threw, "mixTracks: a failed mix rejects (the caller keeps the two-track file)");
  }

  ext.close(); server.kill(); fs.rmSync(DIR, { recursive: true, force: true });
  console.log(failures ? `\n${failures} FAILED` : "\nALL TESTS PASSED");
  process.exit(failures ? 1 : 0);
})();
