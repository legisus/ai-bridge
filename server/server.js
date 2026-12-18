#!/usr/bin/env node
// AI Browser Bridge — local relay server.
// One persistent "extension" client (the Chrome extension) and any number of
// transient "cli" clients. CLI requests are forwarded to the extension; its
// responses are routed back by request id.
//
// Security model: binds 127.0.0.1 only; every client must present the token
// from ~/.ai-browser-bridge/token (created on first start, chmod 600).

const { WebSocketServer } = require("ws");
const fs = require("fs");
const { TOKEN_FILE, LOG_FILE, ensureToken } = require("./token");
const { logRecordedStep, logRecordedEnd } = require("./record-events");
const { handleExtRequest } = require("./meet-record");

const PORT = Number(process.env.BRIDGE_PORT || 8765);

function log(line) {
  const entry = `${new Date().toISOString()} ${line}\n`;
  try { fs.appendFileSync(LOG_FILE, entry); } catch {}
  console.log(`[bridge] ${line}`);
}

function start() {
const { token: TOKEN, created } = ensureToken();
if (created) console.log(`[bridge] token generated at ${TOKEN_FILE} — the extension picks it up via the native host (npm run register-host), or paste it into Options`);

let extension = null;                 // the single extension socket
const pending = new Map();            // request id -> cli socket

const wss = new WebSocketServer({ host: "127.0.0.1", port: PORT, maxPayload: 64 * 1024 * 1024 });

wss.on("connection", (sock) => {
  let role = null;

  sock.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return sock.close(); }

    // First message must authenticate.
    if (!role) {
      if (msg.type !== "auth" || msg.token !== TOKEN) {
        log(`auth failed (${msg.role || "unknown"})`);
        return sock.close();
      }
      role = msg.role === "extension" ? "extension" : "cli";
      if (role === "extension") {
        if (extension) try { extension.close(); } catch {}
        extension = sock;
        log("extension connected");
      }
      sock.send(JSON.stringify({ type: "auth", ok: true }));
      return;
    }

    if (role === "cli" && msg.type === "request") {
      if (!extension || extension.readyState !== 1) {
        return sock.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: "extension not connected" }));
      }
      pending.set(msg.id, sock);
      logRecordedStep(msg);
      log(`cmd ${msg.cmd} ${JSON.stringify(msg.params || {}).slice(0, 200)}`);
      extension.send(JSON.stringify({ type: "command", id: msg.id, cmd: msg.cmd, params: msg.params }));
      return;
    }

    // The extension asks the server itself (the Meet recorder button): the reply goes back
    // to the extension's current socket — the service worker may have reconnected meanwhile.
    if (role === "extension" && msg.type === "ext-request") {
      log(`ext ${msg.cmd} ${JSON.stringify(msg.params || {}).slice(0, 200)}`);
      handleExtRequest(msg.cmd, msg.params || {})
        .then((result) => ({ ok: true, result }), (e) => ({ ok: false, error: String((e && e.message) || e), code: e && e.code }))
        .then((r) => {
          if (!r.ok) log(`ext ${msg.cmd} failed: ${r.error}`);
          const to = sock.readyState === 1 ? sock : extension;
          if (to && to.readyState === 1) to.send(JSON.stringify({ type: "ext-response", id: msg.id, ...r }));
        });
      return;
    }

    if (role === "extension" && msg.type === "response") {
      const cli = pending.get(msg.id);
      pending.delete(msg.id);
      logRecordedEnd(msg.id);
      if (cli && cli.readyState === 1) cli.send(JSON.stringify(msg));
      return;
    }
  });

  sock.on("close", () => {
    if (sock === extension) { extension = null; log("extension disconnected"); }
    for (const [id, c] of pending) if (c === sock) pending.delete(id);
  });
});

log(`listening on ws://127.0.0.1:${PORT}`);
}

if (require.main === module) start();
module.exports = { start };
