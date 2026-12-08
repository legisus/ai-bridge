#!/usr/bin/env node
// Register (or remove) the native messaging host manifest so Chrome can launch
// server/native-host.js for the AI Browser Bridge extension. Run once per machine:
//
//   npm run register-host                    # Chrome, Chromium, Brave, Edge if present
//   npm run register-host -- --extension-id <id>   # add another extension id (e.g. the store build)
//   npm run register-host -- --unregister
//
// The default extension id comes from extension/EXTENSION_ID, which is derived
// from the fixed "key" in extension/manifest.json, so it is the same on every
// machine that loads the unpacked extension.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const { isSea } = require("./runtime");

const HOST_NAME = "com.ai_bridge.host";
// The single-executable build embeds the id at build time (__EXTENSION_ID__,
// see scripts/build-sea.js); from source it is read from the repo.
const DEFAULT_ID = typeof __EXTENSION_ID__ !== "undefined" ? __EXTENSION_ID__
  : fs.readFileSync(path.join(__dirname, "..", "extension", "EXTENSION_ID"), "utf8").trim();
const STATE_DIR = process.env.AI_BRIDGE_HOME || path.join(os.homedir(), ".ai-browser-bridge");

let ids, unregister, printOnly;
function parse(argv) {
  ids = [DEFAULT_ID]; unregister = false; printOnly = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--extension-id") ids.push(argv[++i]);
    else if (argv[i] === "--unregister") unregister = true;
    else if (argv[i] === "--print") printOnly = true;
    else { console.error(`unknown flag ${argv[i]}`); process.exit(2); }
  }
}

// Where each Chromium-based browser looks for user-level host manifests.
function manifestDirs() {
  const h = os.homedir();
  if (process.platform === "darwin") {
    const as = path.join(h, "Library", "Application Support");
    return [
      ["Google Chrome", path.join(as, "Google", "Chrome", "NativeMessagingHosts")],
      ["Chrome Beta", path.join(as, "Google", "Chrome Beta", "NativeMessagingHosts")],
      ["Chrome Canary", path.join(as, "Google", "Chrome Canary", "NativeMessagingHosts")],
      ["Chromium", path.join(as, "Chromium", "NativeMessagingHosts")],
      ["Brave", path.join(as, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts")],
      ["Microsoft Edge", path.join(as, "Microsoft Edge", "NativeMessagingHosts")],
      ["Arc", path.join(as, "Arc", "User Data", "NativeMessagingHosts")],
    ];
  }
  if (process.platform === "linux") {
    const c = path.join(h, ".config");
    return [
      ["Google Chrome", path.join(c, "google-chrome", "NativeMessagingHosts")],
      ["Chromium", path.join(c, "chromium", "NativeMessagingHosts")],
      ["Brave", path.join(c, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts")],
      ["Microsoft Edge", path.join(c, "microsoft-edge", "NativeMessagingHosts")],
    ];
  }
  return []; // windows: registry, see below
}

// Prefer a stable node path (Homebrew/system symlink) over the versioned
// Cellar path process.execPath resolves to, so `brew upgrade node` does not
// break the host.
function nodePath() {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const target = real(process.execPath);
  for (const c of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
    if (real(c) === target) return c;
  }
  return process.execPath;
}

// What a registration pins into the wrapper. A host registered for a relay
// with its own state directory and/or port (AI_BRIDGE_HOME / BRIDGE_PORT set
// when register-host runs: the second relay next to the Chrome in Docker,
// docs/DOCKER-CHROME.md) must come up with exactly those. Chrome starts the
// host with none of our environment, so the wrapper carries them; without that
// the host falls back to the defaults, which are the OTHER relay's directory
// and port. A default registration pins nothing.
function pinnedEnv(env = process.env) {
  const pins = [];
  if (env.AI_BRIDGE_HOME) pins.push(["AI_BRIDGE_HOME", path.resolve(env.AI_BRIDGE_HOME)]);
  if (env.BRIDGE_PORT) {
    const n = Number(env.BRIDGE_PORT);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`BRIDGE_PORT must be a port number (1-65535), got "${env.BRIDGE_PORT}"`);
    pins.push(["BRIDGE_PORT", String(n)]);
  }
  return pins;
}

// The wrapper's text: set what is pinned, then start `command` (node + the host
// script, or the single executable) with the arguments Chrome passes.
function wrapperScript(platform, command, pins = []) {
  const quoted = command.map((c) => `"${c}"`).join(" ");
  if (platform === "win32") return ["@echo off", ...pins.map(([k, v]) => `set "${k}=${v}"`), `${quoted} %*`, ""].join("\r\n");
  const sq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  return ["#!/bin/sh", ...pins.map(([k, v]) => `export ${k}=${sq(v)}`), `exec ${quoted} "$@"`, ""].join("\n");
}

// The manifest's "path" must be an executable that Chrome can run with no
// arguments of ours (it passes only the caller's origin). The single-executable
// build IS that executable — it enters host mode when argv[2] is a
// chrome-extension:// origin — so it needs a wrapper only when something is
// pinned. From source, wrap node + the host script so Chrome's minimal
// environment (no PATH lookups) still finds the right node.
const needsWrapper = (pins) => !isSea || pins.length > 0;
function hostExecutablePath() {
  return path.join(STATE_DIR, process.platform === "win32" ? "native-host.cmd" : "native-host.sh");
}
function writeWrapper(pins = []) {
  if (!needsWrapper(pins)) return process.execPath;
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const command = isSea ? [process.execPath] : [nodePath(), path.join(__dirname, "native-host.js")];
  const p = hostExecutablePath();
  fs.writeFileSync(p, wrapperScript(process.platform, command, pins), { mode: 0o755 });
  return p;
}

function manifestJson(wrapper) {
  return JSON.stringify({
    name: HOST_NAME,
    description: "AI Browser Bridge — starts the local relay server and hands the extension its token",
    path: wrapper,
    type: "stdio",
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  }, null, 2) + "\n";
}

function main(argv) {
  parse(argv || []);
  let pins = [];
  if (!unregister) {
    try { pins = pinnedEnv(); } catch (e) { console.error(`register-host: ${e.message}`); process.exit(2); }
  }
  if (printOnly) { console.log(manifestJson(needsWrapper(pins) ? hostExecutablePath() : process.execPath)); return; }
  const wrapper = unregister ? null : writeWrapper(pins);
  const json = unregister ? null : manifestJson(wrapper);

  if (process.platform === "win32") {
    const file = path.join(STATE_DIR, `${HOST_NAME}.json`);
    const keys = [
      `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
      `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
    ];
    if (unregister) {
      for (const k of keys) { try { execFileSync("reg", ["delete", k, "/f"], { stdio: "ignore" }); console.log(`removed ${k}`); } catch {} }
      try { fs.unlinkSync(file); } catch {}
      return;
    }
    fs.writeFileSync(file, json);
    for (const k of keys) {
      try { execFileSync("reg", ["add", k, "/ve", "/t", "REG_SZ", "/d", file, "/f"], { stdio: "ignore" }); console.log(`registered ${k}`); } catch {}
    }
    console.log(`manifest: ${file}`);
    return;
  }

  let done = 0;
  for (const [name, dir] of manifestDirs()) {
    const file = path.join(dir, `${HOST_NAME}.json`);
    const browserPresent = fs.existsSync(path.dirname(dir));
    if (unregister) {
      if (fs.existsSync(file)) { fs.unlinkSync(file); console.log(`removed  ${name}: ${file}`); done++; }
      continue;
    }
    if (!browserPresent && name !== "Google Chrome") continue; // always register for Chrome
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, json);
    console.log(`registered ${name}: ${file}`);
    done++;
  }
  if (!unregister) {
    console.log(`host executable: ${wrapper}${!isSea ? "" : wrapper === process.execPath ? "  (this binary — keep it at this path, or re-run register-host after moving it)" : `  (it starts ${process.execPath} — re-run register-host after moving that binary)`}`);
    if (pins.length) console.log(`pinned in it: ${pins.map(([k, v]) => `${k}=${v}`).join(", ")}`);
    console.log(`allowed extension ids: ${ids.join(", ")}`);
    console.log("Now (re)load the extension at chrome://extensions — it will fetch the token by itself.");
  } else if (!done) console.log("nothing to remove");
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main, pinnedEnv, wrapperScript };
