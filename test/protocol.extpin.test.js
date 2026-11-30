#!/usr/bin/env node
// BRIDGE_EXT_LOOPBACK_ONLY: the relay next to Chrome in Docker accepts an
// extension only from its own host. Live case 2026-11-29: the bridge extension
// was switched back on in the Mac's Chrome, reached the published port and
// superseded the container's extension once a second, so the co-host bot's
// commands landed in either browser.
const fs = require("fs");
const os = require("os");
const path = require("path");
process.env.AI_BRIDGE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-extpin-"));
const WebSocket = require("ws");
const { start, isLoopbackPeer } = require("../server/server");
const { TOKEN_FILE } = require("../server/token");

let failures = 0;
const assert = (cond, name) => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); if (!cond) failures++; };

// Connect, authenticate with a role, resolve with { ok, closed }.
function connect(port, role, peer) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: peer ? { "x-test-peer": peer } : {} });
    const out = { ws, ok: null, closed: false };
    ws.on("open", () => ws.send(JSON.stringify({ type: "auth", role, token: fs.readFileSync(TOKEN_FILE, "utf8").trim() })));
    ws.on("message", (d) => { const m = JSON.parse(d); if (m.type === "auth") { out.ok = m.ok; if (m.ok) resolve(out); } });
    ws.on("close", () => { out.closed = true; resolve(out); });
    setTimeout(() => resolve(out), 2000);
  });
}
const ping = (port) => new Promise((resolve) => {
  connect(port, "cli", "172.18.0.1").then(({ ws }) => {
    ws.on("message", (d) => { const m = JSON.parse(d); if (m.type === "response" || m.id === "p1") { resolve(m); ws.close(); } });
    ws.send(JSON.stringify({ type: "request", id: "p1", cmd: "ping", params: {} }));
    setTimeout(() => resolve(null), 2000);
  });
});

(async () => {
  assert(isLoopbackPeer("127.0.0.1") && isLoopbackPeer("::1") && isLoopbackPeer("::ffff:127.0.0.1"), "loopback addresses are recognised");
  assert(!isLoopbackPeer("172.18.0.1") && !isLoopbackPeer("::ffff:172.18.0.1") && !isLoopbackPeer(undefined), "gateway and unknown addresses are not loopback");

  const peerAddress = (req) => req.headers["x-test-peer"] || req.socket.remoteAddress;
  const wss = start({ port: 0, bind: "127.0.0.1", extLoopbackOnly: true, peerAddress });
  await new Promise((r) => wss.on("listening", r));
  const port = wss.address().port;

  const own = await connect(port, "extension");
  assert(own.ok === true && !own.closed, "the host's own extension is accepted");
  own.ws.on("message", (d) => { const m = JSON.parse(d); if (m.cmd === "ping") own.ws.send(JSON.stringify({ type: "response", id: m.id, ok: true, result: { pong: true, version: "own" } })); });

  const outside = await connect(port, "extension", "172.18.0.1");
  assert(outside.ok === false && outside.closed, "an extension arriving through the published port is refused");
  await new Promise((r) => setTimeout(r, 100));
  assert(own.ws.readyState === 1, "the refused extension does not supersede the accepted one");

  const cliConn = await connect(port, "cli", "172.18.0.1");
  assert(cliConn.ok === true, "a CLI through the published port is still accepted");
  cliConn.ws.close();

  const log = fs.readFileSync(path.join(process.env.AI_BRIDGE_HOME, "bridge.log"), "utf8");
  await connect(port, "extension", "172.18.0.1");
  const log2 = fs.readFileSync(path.join(process.env.AI_BRIDGE_HOME, "bridge.log"), "utf8");
  assert((log.match(/extension refused/g) || []).length === 1 && (log2.match(/extension refused/g) || []).length === 1, "repeated refusals are logged once, not every second");

  own.ws.close();
  wss.close();

  // Default (flag off): behaviour unchanged, a second extension supersedes.
  const wss2 = start({ port: 0, bind: "127.0.0.1", extLoopbackOnly: false, peerAddress });
  await new Promise((r) => wss2.on("listening", r));
  const a = await connect(wss2.address().port, "extension");
  const b = await connect(wss2.address().port, "extension", "172.18.0.1");
  await new Promise((r) => setTimeout(r, 100));
  assert(b.ok === true && a.ws.readyState !== 1, "without the flag a newer extension supersedes as before");
  b.ws.close(); wss2.close();

  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})();
