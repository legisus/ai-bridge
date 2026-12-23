#!/usr/bin/env node
// Run leases: a run may ask at its END to keep its tabs (a run that stopped on a page
// the user has to finish). Unit test of server/runs.js with stand-ins: no relay, no
// extension, no network.

const { createRunManager } = require("../server/runs.js");

let failures = 0;
const assert = (cond, name) => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); if (!cond) failures++; };

function setup() {
  const rows = [];                       // { runId, tabId }
  const sent = [], logs = [];
  const registry = {
    pendingForRun: () => 0,
    rowsForRun: (runId) => rows.filter((r) => r.runId === runId),
    remove: (ids) => { for (const id of ids) { const i = rows.findIndex((r) => r.tabId === id); if (i !== -1) rows.splice(i, 1); } },
    markRetainedTab: () => {},
    markLate: () => {},
  };
  const rm = createRunManager({
    registry, log: (m) => logs.push(m), patchJournal: () => true, accessState: () => "granted", drainMs: 10,
    sendCommand: async (cmd, params) => { sent.push({ cmd, params }); return { ok: true, result: { closed: params.tabIds } }; },
  });
  const open = (runId, keepTabs, tabIds) => { rm.register({ runId, client: "bridge agent", keepTabs, sock: {} }); for (const tabId of tabIds) { rows.push({ runId, tabId }); rm.noteOpened(runId); } };
  return { rm, rows, sent, logs, open };
}

(async () => {
  // asked at the end → nothing is closed, the tabs are counted as kept
  let t = setup();
  t.open("runEndKeep01", false, [11, 12]);
  let counts = await t.rm.end("runEndKeep01", { reason: "runEnd", keepTabs: true });
  assert(t.sent.length === 0 && counts.kept === 2 && counts.closed === 0 && t.rows.length === 2, "keep asked at run end: no closeTabs, both tabs kept");
  assert(t.rm.get("runEndKeep01").keepTabs === true && t.logs.some((l) => /runEndKeep01 keeps its tabs \(asked at run end\)/.test(l)), "keep asked at run end: recorded on the run and logged");

  // not asked → closed as before
  t = setup();
  t.open("runEndClose1", false, [21, 22]);
  counts = await t.rm.end("runEndClose1", { reason: "runEnd" });
  assert(t.sent.length === 1 && t.sent[0].cmd === "closeTabs" && counts.closed === 2 && counts.kept === 0 && t.rows.length === 0, "no keep asked: the run's tabs are closed as before");

  // only the value true keeps (a wire message must say it plainly)
  for (const v of ["true", 1, {}, null, undefined]) {
    t = setup();
    t.open("runEndOdd001", false, [31]);
    counts = await t.rm.end("runEndOdd001", { reason: "runEnd", keepTabs: v });
    assert(t.sent.length === 1 && counts.closed === 1 && counts.kept === 0, `keepTabs ${JSON.stringify(v)} at run end does not keep`);
  }

  // a run that started with keepTabs is never turned back
  t = setup();
  t.open("runStartKeep", true, [41]);
  counts = await t.rm.end("runStartKeep", { reason: "runEnd", keepTabs: false });
  assert(t.sent.length === 0 && counts.kept === 1, "a run registered with keepTabs keeps its tabs whatever the end says");

  // the lease socket closing (the supervisor died) cannot keep anything
  t = setup();
  const sock = {};
  t.rm.register({ runId: "runDied00001", client: "bridge agent", keepTabs: false, sock });
  t.rows.push({ runId: "runDied00001", tabId: 51 }); t.rm.noteOpened("runDied00001");
  t.rm.onSocketClose(sock);
  counts = await t.rm.end("runDied00001");
  assert(t.sent.length === 1 && counts.closed === 1, "a lost lease still closes the run's tabs");

  // a second end cannot change the first one's decision
  t = setup();
  t.open("runTwice0001", false, [61]);
  const first = t.rm.end("runTwice0001", { reason: "runEnd" });
  const second = t.rm.end("runTwice0001", { reason: "runEnd", keepTabs: true });
  counts = await first; await second;
  assert(first === second && counts.closed === 1 && counts.kept === 0, "the first end decides; a later keep request changes nothing");

  console.log(failures === 0 ? "\nAll run-keep tests passed." : `\n${failures} test(s) FAILED.`);
  process.exit(failures ? 1 : 0);
})();
