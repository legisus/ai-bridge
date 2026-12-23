#!/usr/bin/env node
// Unit tests for the run journal: signatures, summary/candidate flag, and the
// trace + journal files under a temp AI_BRIDGE_HOME.
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.AI_BRIDGE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ai-bridge-journal-"));
const J = require("../server/journal.js");

let failures = 0;
const assert = (cond, name) => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); if (!cond) failures++; };

// signatures
assert(J.signatureOf({ job: "toll-invoices", task: "x" }) === "job:toll-invoices", "signature: --job wins");
assert(J.signatureOf({ task: "Invoice trip 54220427 for $12.50", domains: ["turo.com", "thetollroads.com"] }) ===
  "auto:turo.com,thetollroads.com|invoice trip # for $#.#", "signature: auto = domains + digit-normalized task");
assert(J.safeRunId("../etc") === null && J.safeRunId("abc12345") === "abc12345", "safeRunId rejects path tricks");

// traces
const rid = "run0001abcd";
assert(J.appendTrace("../x", { cmd: "ping" }) === false, "appendTrace: bad run id ignored");
J.appendTrace(rid, { ts: "t1", cmd: "newTab", params: { url: "https://www.thetollroads.com/x" }, ok: true, ms: 5, result: { id: 1 } });
J.appendTrace(rid, { ts: "t2", cmd: "screenshot", params: { tabId: 1 }, ok: true, ms: 9, result: { base64: "AAAA" } });
J.appendTrace(rid, { ts: "t3", cmd: "eval", params: { tabId: 1, code: "1" }, ok: true, ms: 1, result: "x".repeat(5000) });
J.appendTrace(rid, { ts: "t4", cmd: "navigate", params: { tabId: 1, url: "https://turo.com/t" }, ok: false, error: "boom", ms: 2 });
const t = J.readTrace(rid);
assert(t.length === 4, "readTrace: 4 entries");
assert(t[1].result.base64.includes("omitted"), "trace: screenshot pixels omitted");
assert(t[2].result._length === 5002 && t[2].result._preview.length === 4000, "trace: long result previewed");
assert(JSON.stringify(J.domainsFromTrace(t)) === JSON.stringify(["thetollroads.com", "turo.com"]), "domainsFromTrace strips www, sorts");

// journal + summary
const now = Date.now();
const iso = (d) => new Date(now - d * 86400e3).toISOString();
const rec = (over) => ({ runId: "r", job: null, signature: "job:a", task: "t", startedAt: iso(1), endedAt: iso(1),
  mode: "regular", verdict: "pass", costUsd: 0.1, inputTokens: 1000, outputTokens: 100, ...over });
J.appendJournal(rec({ job: "a" }));
J.appendJournal(rec({ job: "a", costUsd: 0.3 }));
J.appendJournal(rec({ job: "a", verdict: "fail", costUsd: 0.2 }));
J.appendJournal(rec({ job: "a", startedAt: iso(0.5), endedAt: iso(0.5) }));
J.appendJournal(rec({ job: "b", signature: "job:b", costUsd: 5 }));
J.appendJournal(rec({ job: "old", signature: "job:old", startedAt: iso(40), endedAt: iso(40) }));
fs.appendFileSync(J.JOURNAL_FILE, "not json\n");

const all = J.readJournal({});
assert(all.length === 6, "readJournal: skips garbage line, keeps 6");
const recent = J.readJournal({ days: 30 });
assert(recent.length === 5, "readJournal: --days window drops the 40-day-old run");
const rows = J.summarize(recent);
assert(rows[0].signature === "job:a" && rows[0].candidate === true && rows[0].runs === 4 && rows[0].passes === 3,
  "summarize: job a is a candidate (3 passes of 4), sorted first");
assert(Math.abs(rows[0].costUsd - 0.7) < 1e-9 && rows[0].avgTokens === 1100, "summarize: totals + avg tokens");
assert(rows[1].signature === "job:b" && rows[1].candidate === false, "summarize: single run is not a candidate");
assert(rows[0].lastVerdict === "pass" && Date.parse(rows[0].lastRun) > Date.parse(iso(0.9)), "summarize: lastRun is the newest");
const withSessions = recent.concat([{ runId: "s1", task: "turn", mode: "session", session: "turo", verdict: "reply", costUsd: 5, startedAt: iso(0.5), endedAt: iso(0.5), stages: [] }]);
assert(J.summarize(withSessions).length === rows.length && J.summarize(withSessions).every((r) => !r.modes.session) && Math.abs(J.summarize(withSessions)[0].costUsd - 0.7) < 1e-9, "summarize: session records are ignored");
const report = J.formatReport(rows, { days: 30 });
assert(report.includes("* = economy-mode candidate") && /\*\s+4\s+75%/.test(report), "formatReport: marks candidate row");
assert(J.formatReport([], { days: 7 }).includes("no agent runs"), "formatReport: empty");
const leaky = J.summarize([rec({ job: "a", tabsRetained: 1 }), rec({ job: "a", tabsRetained: 0 }), rec({ job: "b", signature: "job:b" })]);
assert(leaky.find((r) => r.signature === "job:a").tabsRetained === 1 && leaky.find((r) => r.signature === "job:b").tabsRetained === 0, "summarize: tabsRetained summed per job");
const leakReport = J.formatReport(leaky, { days: 30 });
assert(/tabs left/.test(leakReport) && /job:a/.test(leakReport.split("\n").find((l) => /\b1\s+job:a$/.test(l)) || ""), "formatReport: tabs left column shows retained tabs per job");

// patchRun: the server updates a run's record in place (late tab closures)
J.appendJournal(rec({ runId: "patchme", job: "p" }));
assert(J.patchRun("patchme", { tabsClosed: 2, late: true }) === true, "patchRun returns true");
const got = J.readJournal().find((r) => r.runId === "patchme");
assert(got.tabsClosed === 2 && got.late === true && got.job === "p", "patchRun merges into the record in place");
assert(J.patchRun("nope", { x: 1 }) === false, "patchRun unknown run → false");
assert(J.readJournal().filter((r) => r.runId === "patchme").length === 1, "patchRun does not duplicate the record");
// every journal writer takes the same lock: with the lock held, appendJournal waits and gives up instead of writing
fs.writeFileSync(J.JOURNAL_FILE + ".lock", String(process.pid));
let appendBlocked = false;
try { J.appendJournal(rec({ runId: "locked" })); } catch (e) { appendBlocked = /busy/.test(e.message); }
fs.unlinkSync(J.JOURNAL_FILE + ".lock");
assert(appendBlocked && !J.readJournal().some((r) => r.runId === "locked"), "appendJournal takes the journal lock");

// a task that met a payment is no learning candidate, and paymentMet finds it three ways
{
  const mk = (extra) => ({ task: "renew the permit 12", signature: "auto:a.example|renew the permit #", verdict: "pass", mode: "regular", ...extra });
  const rowsClean = J.summarize([mk(), mk(), mk()]);
  const rowsMet = J.summarize([mk(), mk(), mk(), mk({ verdict: "fail", ruleBroken: true })]);
  assert(rowsClean[0].candidate === true && rowsMet[0].candidate === false && rowsMet[0].passes === 3, "summary: a task that met a payment is not starred as a candidate");
  const recs = [mk({ job: "permit", payStop: true }), mk({ task: "other", signature: "auto:b.example|other" })];
  assert(J.paymentMet(recs, { job: "permit" }) && !J.paymentMet(recs, { job: "other" }), "paymentMet: by job name");
  assert(J.paymentMet(recs, { signature: "auto:a.example|renew the permit #" }) && !J.paymentMet(recs, { signature: "auto:b.example|other" }), "paymentMet: by signature");
  assert(J.paymentMet(recs, { task: "Renew the  permit 7" }) && !J.paymentMet(recs, { task: "other" }) && !J.paymentMet(recs, {}) && !J.paymentMet(null, { job: "permit" }), "paymentMet: by task text, numbers and spacing aside; nothing asked, nothing found");
  assert(J.metPayment({ payStop: true }) && J.metPayment({ ruleBroken: true }) && !J.metPayment({ payStop: 1 }) && !J.metPayment(undefined), "metPayment: only the value true");
  // the list shows a window of the journal; a stop outside the window still counts
  const stopElsewhere = [mk({ job: "permit", signature: "job:permit", payStop: true })];
  assert(J.summarize([mk(), mk(), mk()], { all: [mk(), mk(), mk(), ...stopElsewhere] })[0].candidate === false && J.summarize([mk(), mk(), mk()], { all: [mk(), mk(), mk()] })[0].candidate === true, "summary: a stop outside the window, under a job name, still takes the star away");
  // The text is compared as learning compares it: by its first 160 characters, numbers aside.
  // Two long tasks with one beginning are one task for learning, so a stop of one holds the other back too.
  const preamble = "x".repeat(170);
  assert(J.normalizeTask(`${preamble} read the meter`) === J.normalizeTask(`${preamble} settle the bill`) && J.paymentMet([mk({ task: `${preamble} settle the bill`, payStop: true })], { task: `${preamble} read the meter` })
    && J.paymentMet([mk({ task: `${preamble} settle the bill 5`, payStop: true })], { task: `${preamble}  SETTLE the bill 77` }) && !J.paymentMet([mk({ task: "settle the bill", payStop: true })], { task: "read the meter" }), "paymentMet: the text is compared as learning compares it (first 160 characters, numbers aside)");
  // the signature the passes are counted under counts as well, whatever the text
  assert(J.paymentMet([mk({ task: "something else", signature: "auto:a.example|one", payStop: true })], { task: "read the meter", signature: "auto:a.example|one" }) && !J.paymentMet([mk({ task: "something else", signature: "auto:a.example|one", payStop: true })], { task: "read the meter", signature: "auto:a.example|two" }), "paymentMet: a stop under the same signature counts");
}

// the command itself: its list shows the last days, and a stop from before that window still takes the star away
{
  const at = (daysAgo) => new Date(Date.now() - daysAgo * 86400e3).toISOString();
  const rec = (runId, daysAgo, extra = {}) => ({ runId, task: "fetch the tide table 7", signature: "auto:tide.example|fetch the tide table #", verdict: "pass", mode: "regular", startedAt: at(daysAgo), endedAt: at(daysAgo), ...extra });
  for (const r of [rec("tide0000001", 1), rec("tide0000002", 2), rec("tide0000003", 3), rec("tide0000000", 100, { payStop: true }),
    rec("moon0000001", 1, { task: "fetch the moon table", signature: "auto:moon.example|fetch the moon table" }), rec("moon0000002", 2, { task: "fetch the moon table", signature: "auto:moon.example|fetch the moon table" }), rec("moon0000003", 3, { task: "fetch the moon table", signature: "auto:moon.example|fetch the moon table" })]) J.appendJournal(r);
  let out = ""; const realWrite = process.stdout.write; process.stdout.write = (chunk) => { out += chunk; return true; };
  try { J.main(["--json", "--days", "30"]); } finally { process.stdout.write = realWrite; }
  const listed = JSON.parse(out);
  const tide = listed.find((g) => g.signature === "auto:tide.example|fetch the tide table #"), moon = listed.find((g) => g.signature === "auto:moon.example|fetch the moon table");
  assert(tide && tide.passes === 3 && tide.candidate === false && moon && moon.candidate === true, "bridge journal: a task with a payment stop older than the window is not starred; a clean one is");
}
// the star follows what is learned: the same text under another list of hosts, and a job's name, count too
{
  const mk = (extra) => ({ task: "renew the permit 12", signature: "auto:a.example|renew the permit #", verdict: "pass", mode: "regular", ...extra });
  const p3 = (extra) => [mk(extra), mk(extra), mk(extra)];
  const hostsA = { task: "read the fee table 4", signature: "auto:a.example|read the fee table #" }, hostsB = { task: "read the fee table 9", signature: "auto:b.example|read the fee table #", payStop: true };
  assert(J.summarize(p3(hostsA), { all: [...p3(hostsA), mk(hostsB)] })[0].candidate === false, "summary: a stop of the same text under another list of hosts takes the star away");
  // one row of the list is one signature: a stop under it takes the row's star away, even where the whole texts differ
  const long = "y".repeat(170), sameSig = { signature: `auto:d.example|${J.normalizeTask(`${long} read the meter`)}` };
  assert(J.summarize(p3({ ...sameSig, task: `${long} read the meter` }), { all: [...p3({ ...sameSig, task: `${long} read the meter` }), mk({ ...sameSig, task: `${long} settle the bill`, payStop: true })] })[0].candidate === false, "summary: a stop under the row's own signature takes the star away");
  const jobPass = { job: "fees", task: "read the fee table", signature: "job:fees" }, jobStop = { job: "fees", task: "settle the fee", signature: "auto:c.example|settle the fee", ruleBroken: true };
  assert(J.summarize(p3(jobPass), { all: [...p3(jobPass), mk(jobStop)] })[0].candidate === false && J.summarize(p3(jobPass), { all: [...p3(jobPass), mk({ ...jobStop, job: "other" })] })[0].candidate === true, "summary: a marked run under the job's name takes the star away; another job's does not");
}

console.log(failures === 0 ? "\nAll journal tests passed." : `\n${failures} test(s) FAILED.`);
process.exit(failures ? 1 : 0);
