#!/usr/bin/env node
// register-host / bridge-mac tests.
//
// A native host can be registered for a relay with its own state directory and
// port (AI_BRIDGE_HOME / BRIDGE_PORT): the second relay for the machine's own
// Chrome, next to the Chrome in Docker. Chrome starts the host with none of our
// environment, so the wrapper it runs has to carry both — otherwise the host
// falls back to the defaults, which are the OTHER relay's directory and port.
// bin/bridge-mac is the helper for that second relay.
//
// Nothing here touches the real ~/.ai-browser-bridge*, port 8765 or port 8770:
// every run gets a fake home, and the one relay it starts listens on PORT.

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const ROOT = fs.realpathSync(path.join(__dirname, ".."));
const REGISTER = path.join(ROOT, "server", "register-native-host.js");
const CLI = path.join(ROOT, "server", "cli.js");
const BRIDGE_MAC = path.join(ROOT, "bin", "bridge-mac");
const PORT = 8794;
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ai-bridge-rh-")));

let failures = 0;
const assert = (cond, name) => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); if (!cond) failures++; };

// The caller's environment without anything that names a relay.
const baseEnv = () => {
  const e = { ...process.env };
  for (const k of ["AI_BRIDGE_HOME", "BRIDGE_PORT", "BRIDGE_MAC_HOME", "BRIDGE_MAC_PORT"]) delete e[k];
  return e;
};
const mkdir = (...parts) => { const d = path.join(TMP, ...parts); fs.mkdirSync(d, { recursive: true }); return d; };
function listening(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });
}
// Every host manifest a registration wrote under a (fake) home directory.
function manifests(home) {
  const out = [];
  (function walk(d) {
    for (const n of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) walk(p); else if (n.name === "com.ai_bridge.host.json") out.push(p);
    }
  })(home);
  return out;
}
// Start a registered host the way Chrome does — the manifest's "path", the
// caller's origin as the only argument, an environment with nothing of ours —
// and return its first frame.
function startAsChrome(exe, home) {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, ["chrome-extension://test/"], { env: { HOME: home, PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "pipe"] });
    let b = Buffer.alloc(0);
    const t = setTimeout(() => { try { p.kill(); } catch {} reject(new Error("no frame from the host within 10 s")); }, 10000);
    p.on("error", (e) => { clearTimeout(t); reject(e); });
    p.stdout.on("data", (c) => {
      b = Buffer.concat([b, c]);
      if (b.length < 4 || b.length < 4 + b.readUInt32LE(0)) return;
      clearTimeout(t);
      p.stdin.end();
      resolve(JSON.parse(b.subarray(4, 4 + b.readUInt32LE(0)).toString()));
    });
  });
}

(async () => {
  let relayPid = null;
  try {
    // ---- the wrapper text, for the two cases this machine cannot run ----
    const { wrapperScript, pinnedEnv } = require(REGISTER);
    let pinned = null; try { pinned = pinnedEnv({ AI_BRIDGE_HOME: "rel/state", BRIDGE_PORT: "08770" }); } catch {}
    assert(JSON.stringify(pinned) === JSON.stringify([["AI_BRIDGE_HOME", path.resolve("rel/state")], ["BRIDGE_PORT", "8770"]]), "what a registration pins: the directory as an absolute path, the port as a plain number");
    let none = null; try { none = pinnedEnv({}); } catch {}
    assert(Array.isArray(none) && none.length === 0, "a default registration pins nothing");
    const pins = [["AI_BRIDGE_HOME", "C:\\Users\\me\\mac relay"], ["BRIDGE_PORT", "8770"]];
    const cmd = typeof wrapperScript === "function" ? wrapperScript("win32", ["C:\\node\\node.exe", "C:\\ab\\server\\native-host.js"], pins) : null;
    assert(cmd === '@echo off\r\nset "AI_BRIDGE_HOME=C:\\Users\\me\\mac relay"\r\nset "BRIDGE_PORT=8770"\r\n"C:\\node\\node.exe" "C:\\ab\\server\\native-host.js" %*\r\n',
      "Windows wrapper: sets the directory and the port, then starts the host");
    const sea = typeof wrapperScript === "function" ? wrapperScript("darwin", ["/Applications/AI Bridge.app/Contents/MacOS/ai-bridge"], [["AI_BRIDGE_HOME", "/Users/me/it's here"], ["BRIDGE_PORT", "8770"]]) : null;
    assert(sea === "#!/bin/sh\nexport AI_BRIDGE_HOME='/Users/me/it'\\''s here'\nexport BRIDGE_PORT='8770'\nexec \"/Applications/AI Bridge.app/Contents/MacOS/ai-bridge\" \"$@\"\n",
      "sh wrapper around a single executable: exports both (a quote in the path is escaped), then execs it");

    if (process.platform === "win32") { console.log("the remaining checks run a sh wrapper: skipped on Windows"); return; }
    assert(!(await listening(PORT)), "precondition: test port free");

    // ---- a registration with its own directory and port ----
    const home1 = mkdir("home1");
    const state1 = path.join(TMP, "state it's here");            // a space and a quote must survive the wrapper
    const r1 = spawnSync("node", [REGISTER], { env: { ...baseEnv(), HOME: home1, AI_BRIDGE_HOME: state1, BRIDGE_PORT: String(PORT) }, encoding: "utf8" });
    assert(r1.status === 0, `register-host with its own directory and port succeeds (${(r1.stderr || "").trim().slice(0, 120) || "ok"})`);
    const m1 = manifests(home1);
    const manifest = m1.length ? JSON.parse(fs.readFileSync(m1[0], "utf8")) : {};
    assert(m1.length === 1 && manifest.path === path.join(state1, "native-host.sh"), "its manifest points at the wrapper in that directory");
    try {
      const hello = await startAsChrome(manifest.path, home1);
      relayPid = hello.serverPid || null;
      assert(hello.type === "hello" && hello.port === PORT, `started by Chrome, the host uses the registered port (got ${hello.type === "hello" ? hello.port : hello.error})`);
      let token = null; try { token = fs.readFileSync(path.join(state1, "token"), "utf8").trim(); } catch {}
      assert(!!token && hello.token === token, "…and hands out the token of the registered directory");
      assert(await listening(PORT), "…and its relay listens on the registered port");
    } catch (e) { assert(false, `registered host started by Chrome: ${e.message}`); }

    // ---- a default registration is what it always was ----
    const home2 = mkdir("home2");
    const r2 = spawnSync("node", [REGISTER], { env: { ...baseEnv(), HOME: home2 }, encoding: "utf8" });
    const w2 = path.join(home2, ".ai-browser-bridge", "native-host.sh");
    const text2 = fs.existsSync(w2) ? fs.readFileSync(w2, "utf8") : "";
    assert(r2.status === 0 && /^#!\/bin\/sh\nexec "[^"\n]+" "[^"\n]+native-host\.js" "\$@"\n$/.test(text2), "a default registration writes the two-line wrapper it always wrote (nothing pinned)");

    // ---- a port that is not a port ----
    for (const bad of ["abc", "0", "70000", "87.5"]) {
      const home = mkdir("home-bad-" + bad.replace(/\W/g, "_"));
      const r = spawnSync("node", [REGISTER], { env: { ...baseEnv(), HOME: home, AI_BRIDGE_HOME: path.join(home, "state"), BRIDGE_PORT: bad }, encoding: "utf8" });
      assert(r.status === 2 && /BRIDGE_PORT/.test(r.stderr || "") && manifests(home).length === 0, `BRIDGE_PORT=${bad} is refused and nothing is registered`);
    }

    // ---- bin/bridge-mac: the CLI for that second relay ----
    // Against the relay started above: only its own token and port get an
    // "extension not connected" out of it (no browser is attached in this test).
    const r4 = spawnSync(BRIDGE_MAC, ["ping", "--timeout", "4000"], {
      env: { ...baseEnv(), HOME: home1, BRIDGE_MAC_HOME: state1, BRIDGE_MAC_PORT: String(PORT), AI_BRIDGE_HOME: path.join(TMP, "elsewhere"), BRIDGE_PORT: "1" }, encoding: "utf8" });
    assert(/extension not connected/.test((r4.stdout || "") + (r4.stderr || "")), `bridge-mac talks to its own relay whatever the caller's environment names (${r4.error ? r4.error.code : "status " + r4.status})`);

    // Defaults and argument passing, seen by a stand-in `node` (the real
    // defaults are a live relay on a developer's machine: never contact them).
    const bin = mkdir("bin");
    fs.writeFileSync(path.join(bin, "node"), '#!/bin/sh\nprintf "%s\\n" "$AI_BRIDGE_HOME" "$BRIDGE_PORT" "$@"\n', { mode: 0o755 });
    const standIn = { ...baseEnv(), HOME: home2, PATH: bin + ":/usr/bin:/bin" };
    const lines = (r) => (r.stdout || "").split("\n");
    const macHome = path.join(home2, ".ai-browser-bridge-mac");
    const l5 = lines(spawnSync(BRIDGE_MAC, ["newTab", '{"url":"https://example.com"}'], { env: standIn, encoding: "utf8" }));
    assert(l5[0] === macHome && l5[1] === "8770", "bridge-mac defaults: ~/.ai-browser-bridge-mac and port 8770");
    assert(l5[2] === CLI && l5[3] === "newTab" && l5[4] === '{"url":"https://example.com"}', "bridge-mac hands its arguments to the CLI unchanged");
    const l6 = lines(spawnSync(BRIDGE_MAC, ["register-host", "--unregister"], { env: standIn, encoding: "utf8" }));
    assert(l6[0] === macHome && l6[1] === "8770" && l6[2] === REGISTER && l6[3] === "--unregister", "bridge-mac register-host runs the registration for the same directory and port");
    const link = path.join(mkdir("bin2"), "bridge-mac");
    try { fs.symlinkSync(BRIDGE_MAC, link); } catch {}
    const l7 = lines(spawnSync(link, ["ping"], { env: standIn, encoding: "utf8" }));
    assert(l7[2] === CLI && l7[3] === "ping", "bridge-mac finds the repository through a symlink (~/bin/bridge-mac)");
  } catch (e) {
    assert(false, `register-host tests: ${e.stack || e.message}`);
  } finally {
    if (relayPid) { try { process.kill(relayPid); } catch {} }
    fs.rmSync(TMP, { recursive: true, force: true });
    console.log(failures ? `\n${failures} register-host test(s) FAILED` : "\nAll register-host tests passed.");
    process.exit(failures ? 1 : 0);
  }
})();
