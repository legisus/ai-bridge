#!/usr/bin/env node
// Screen recorder (panel + Meet card): file naming, start params, and the extension → server request channel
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

process.env.AI_BRIDGE_MEET_DIR = path.join(DIR, "meet");
process.env.AI_BRIDGE_SCREEN_DIR = path.join(DIR, "screen");
const { meetFileName, startParams } = require("../server/meet-record");
const at = new Date(2026, 11, 10, 19, 15).getTime();
assert(meetFileName({ startedAt: at, title: "Meet - OG: Meet", code: "xyz-abcd-efg" }) === "2026-12-10 19-15 OG Meet (xyz-abcd-efg).mp4", "name: date, meeting title, code");
assert(meetFileName({ startedAt: at, title: "Meet", code: "xyz-abcd-efg" }) === "2026-12-10 19-15 Meet (xyz-abcd-efg).mp4", "name: bare Meet title");
assert(meetFileName({ startedAt: at, title: "Meet – a/b\\c", code: "../x" }) === "2026-12-10 19-15 a b c.mp4", "name: no path characters, bad code dropped");

// what the panel / the Meet card asks for → what the app is asked to record, and where it saves
const pc = startParams({ source: { type: "chrome", title: "Docs", crop: { top: 88, width: 1200 } }, mic: false });
assert(pc.window === "Docs" && pc.crop.top === 88 && pc.mic === false && pc.audio === true && pc.cursor === true && pc.saveDir === path.join(DIR, "screen") && !pc.name,
  "startParams: this Chrome window, page only, screen folder, the app names the file");
const pw = startParams({ source: { type: "window", windowId: 42 } });
assert(pw.windowId === 42 && pw.mic === true && !pw.window, "startParams: another window by id, microphone on by default");
assert(startParams({ source: { type: "display" } }).display === true, "startParams: the whole screen");
const pm = startParams({ source: { type: "chrome", title: "Meet - x" }, meet: { title: "Meet - OG: Meet", code: "xyz-abcd-efg" } });
assert(pm.saveDir === path.join(DIR, "meet") && /OG Meet \(xyz-abcd-efg\)\.mp4$/.test(pm.name) && pm.cursor === false, "startParams: a Meet call goes to Meet Recordings with the meeting's name, no cursor");
for (const [src, what] of [[{}, "no source"], [{ type: "chrome" }, "no title"], [{ type: "window", windowId: "7" }, "bad window id"]]) {
  let code = ""; try { startParams({ source: src }); } catch (e) { code = e.code; }
  assert(code === "bad_request", `startParams refuses: ${what}`);
}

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

  const st = await ask("a", "recStatus", {});
  assert(st.ok === true && Array.isArray(st.result.recordings), "recStatus answers on the extension socket");
  const rv = await ask("b", "recReveal", { file: "/etc/passwd" });
  assert(rv.ok === false && /not a recording of ours/.test(rv.error), "recReveal refuses a file outside the recordings folders");
  const un = await ask("c", "nope", {});
  assert(un.ok === false && /unknown/.test(un.error), "unknown request is an error, not a hang");
  const bad = await ask("d", "recStart", { source: { type: "chrome" } });
  assert(bad.ok === false && bad.code === "bad_request", "recStart without a window title is refused");
  const ns = await ask("e", "recStop", {});
  assert(ns.ok === false && ns.code === "bad_request", "recStop without a recId is refused");

  ext.close(); server.kill(); fs.rmSync(DIR, { recursive: true, force: true });
  console.log(failures ? `\n${failures} FAILED` : "\nALL TESTS PASSED");
  process.exit(failures ? 1 : 0);
})();
