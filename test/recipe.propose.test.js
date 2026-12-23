#!/usr/bin/env node
// `bridge recipe propose <job>` refuses a job whose journal holds a payment stop or a
// marked payment click. The command is run as a child with its own temp home; it
// ends before any model call in both cases tried here.

const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

let failures = 0;
const assert = (cond, name) => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); if (!cond) failures++; };

function propose(records, job) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ai-bridge-propose-"));
  fs.writeFileSync(path.join(home, "journal.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const cli = path.join(__dirname, "..", "server", "recipe-cli.js");
  const res = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(cli)}).main(["propose", ${JSON.stringify(job)}])`],
    { env: { ...process.env, AI_BRIDGE_HOME: home }, encoding: "utf8", timeout: 20000 });
  fs.rmSync(home, { recursive: true, force: true });
  return res;
}

const now = new Date().toISOString();
const pass = (runId, extra = {}) => ({ runId, job: "permit", task: "renew the permit", verdict: "pass", mode: "regular", startedAt: now, endedAt: now, ...extra });

// control: passing runs, no payment in the journal → the command goes on to look for traces (there are none here)
let r = propose([pass("ok000000001"), pass("ok000000002")], "permit");
assert(r.status === 1 && /traces are missing/.test(r.stderr) && !/no recipe is made/.test(r.stderr), "propose control: a clean job gets past the payment check");

// one run of the job stopped before a payment → refused, whatever else passed
r = propose([pass("stop0000001", { payStop: true, task: "settle the permit fee" }), pass("ok000000001"), pass("ok000000002")], "permit");
assert(r.status === 1 && /no recipe is made/.test(r.stderr) && !/traces are missing/.test(r.stderr), "propose: a job with a payment stop in its journal is refused");

// a marked payment click, in a failed run → refused too
r = propose([pass("mark0000001", { verdict: "fail", ruleBroken: true, task: "settle the permit fee" }), pass("ok000000001")], "permit");
assert(r.status === 1 && /no recipe is made/.test(r.stderr), "propose: a job with a marked payment click is refused");

// another job's payment stop does not count when its task is another one…
r = propose([pass("ok000000001"), { ...pass("stop0000002", { payStop: true }), job: "other", task: "settle the water bill" }], "permit");
assert(r.status === 1 && /traces are missing/.test(r.stderr) && !/no recipe is made/.test(r.stderr), "propose: another job's payment stop does not count");

// …but the same task text under another name, or under none, does (numbers aside)
r = propose([pass("ok000000001", { task: "renew the permit 4411" }), { ...pass("stop0000003", { payStop: true, task: "Renew the permit 9" }), job: "other" }], "permit");
assert(r.status === 1 && /no recipe is made/.test(r.stderr), "propose: the same task text under another job name counts");
r = propose([pass("ok000000001"), { ...pass("stop0000004", { payStop: true }), job: undefined }], "permit");
assert(r.status === 1 && /no recipe is made/.test(r.stderr), "propose: the same task text of an untagged run counts");

console.log(failures === 0 ? "\nAll recipe-propose tests passed." : `\n${failures} test(s) FAILED.`);
process.exit(failures ? 1 : 0);
