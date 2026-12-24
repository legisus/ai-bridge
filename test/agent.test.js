#!/usr/bin/env node
// Unit tests for the token-saver agent: escalation ladder, judge-JSON
// parsing, and evidence extraction. Uses an injected mock runner — no real
// claude CLI, no network.

const fs = require("fs");
const os = require("os");
// Journal/trace files go to a temp state dir, never the real ~/.ai-browser-bridge.
process.env.AI_BRIDGE_NO_ACCESS_GATE = "1"; // unit tests inject a mock runner; there is no relay to ping
process.env.AI_BRIDGE_HOME = fs.mkdtempSync(require("path").join(os.tmpdir(), "ai-bridge-agent-"));
delete process.env.AI_BRIDGE_INHERIT_SETTINGS; // the tests below set the switch themselves
const { runAgent, journalRecord, parseVerdict, extractEvidence, codexArgs, claudeArgs, OPS_LADDER, JUDGE_MODEL, OPS_PLAYBOOK, PAY_RULE, PAY_STOP_MARK, RULE_BROKEN_MARK, APPROVAL_LIMIT, approvalLines, metPayment, printReport, ruleBrokenIn, payStopped, isMoneyStep, payStopNote, judgePrompt } =
  require("../server/agent.js");
const journal = require("../server/journal.js");

let failures = 0;
const assert = (cond, name) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
  if (!cond) failures++;
};

// Settings isolation: `--setting-sources ""` exactly once in a claude argv.
const isolated = (argv) => { const i = argv.indexOf("--setting-sources"); return i !== -1 && argv[i + 1] === "" && argv.lastIndexOf("--setting-sources") === i; };
const withoutIsolation = (argv) => { const i = argv.indexOf("--setting-sources"); return i === -1 ? argv : [...argv.slice(0, i), ...argv.slice(i + 2)]; };

// Mock runner factory: scripted judge verdicts, records every call.
function mockRun(judgeVerdicts) {
  const calls = [];
  let judgeIdx = 0;
  const run = async (opts) => {
    const { model, prompt } = opts;
    calls.push({ ...opts });
    if (model === JUDGE_MODEL && prompt.includes("strict verifier")) {
      const v = judgeVerdicts[judgeIdx++];
      return { result: v, usage: { input_tokens: 100, output_tokens: 20 }, total_cost_usd: 0.01 };
    }
    return {
      result: `did stuff\nEVIDENCE REPORT\nTask: t\nActions: 1. x\nFinal state: ok (${model})\nScreenshots: none\nBlockers: none`,
      usage: { input_tokens: 5000, output_tokens: 800 },
      total_cost_usd: 0.05,
    };
  };
  return { run, calls };
}

(async () => {
  // 1) parseVerdict
  assert(parseVerdict('{"verdict":"pass","feedback":"ok"}').verdict === "pass", "parseVerdict: clean pass");
  assert(parseVerdict('noise {"verdict":"fail","feedback":"missing"} trailing').feedback === "missing",
    "parseVerdict: JSON embedded in prose");
  assert(parseVerdict("no json here") === null, "parseVerdict: garbage -> null");
  assert(parseVerdict('{"verdict":"maybe"}') === null, "parseVerdict: invalid verdict -> null");

  // 2) evidence extraction
  assert(extractEvidence("preamble\nEVIDENCE REPORT\nTask: x").startsWith("EVIDENCE REPORT"),
    "extractEvidence: slices at marker");
  assert(extractEvidence("no marker at all") === "no marker at all",
    "extractEvidence: falls back to full text");

  // 3) first-pass success: opus ops + one judge call, no escalation
  {
    const m = mockRun(['{"verdict":"pass","feedback":"done"}']);
    const r = await runAgent("test task", {}, m.run);
    assert(r.verdict.verdict === "pass", "ladder: pass on first rung");
    assert(m.calls.length === 2, "ladder: exactly 2 calls (opus ops + judge)");
    assert(m.calls[0].model === "claude-opus-5-6", "ladder: first ops model is opus 5.6");
    assert(m.calls[1].model === JUDGE_MODEL, "ladder: judge is fable");
    assert(isolated(claudeArgs(m.calls[0], {})) && isolated(claudeArgs(m.calls[1], {})), "ladder: the ops and the judge session ignore the settings files");
  }

  // 4) escalation: opus fails -> fable passes; feedback forwarded
  {
    const m = mockRun(['{"verdict":"fail","feedback":"wrong tab"}', '{"verdict":"pass","feedback":"ok"}']);
    const r = await runAgent("test task", {}, m.run);
    assert(r.verdict.verdict === "pass", "escalation: pass on second rung");
    assert(m.calls[2].model === "claude-fable-5-2", "escalation: second ops model is fable 5.2");
    assert(m.calls[2].prompt.includes("wrong tab"), "escalation: judge feedback forwarded to retry");
  }

  // 5) full ladder exhausted: all three fail -> final verdict fail, codex astra was last ops rung
  {
    const m = mockRun([
      '{"verdict":"fail","feedback":"a"}',
      '{"verdict":"fail","feedback":"b"}',
      '{"verdict":"fail","feedback":"c"}',
    ]);
    const r = await runAgent("test task", {}, m.run);
    assert(r.verdict.verdict === "fail", "exhausted: final verdict is fail");
    const opsModels = m.calls.filter((c) => !c.prompt.includes("strict verifier")).map((c) => c.model);
    assert(JSON.stringify(opsModels) === JSON.stringify(OPS_LADDER.map((r2) => r2.model)),
      "exhausted: ops models ran in ladder order opus->fable->astra");
    const last = m.calls.filter((c) => !c.prompt.includes("strict verifier")).pop();
    assert(last.engine === "codex" && last.effort === "medium", "exhausted: last rung is codex at medium effort");
    assert(last.model === "gpt-6.3-astra" && OPS_LADDER[OPS_LADDER.length - 1].label === "astra-6.3", "exhausted: the codex rung is gpt-6.3-astra, label astra-6.3");
  }

  // 5b) the second rung and the judge are Fable 5.2; --start still takes the rung's old label
  {
    const m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    const r = await runAgent("test task", { start: "fable-5.1", only: true }, m.run);
    const ops = m.calls.filter((c) => !c.prompt.includes("strict verifier"));
    const judges = m.calls.filter((c) => c.prompt.includes("strict verifier"));
    assert(r.verdict.verdict === "pass" && ops.length === 1 && ops[0].model === "claude-fable-5-2" && OPS_LADDER[1].label === "fable-5.2",
      "start: the old label fable-5.1 picks the fable 5.2 rung");
    assert(judges.length === 1 && judges[0].model === "claude-fable-5-2" && JUDGE_MODEL === "claude-fable-5-2", "judge: fable 5.2");
    let unknown = null;
    try { await runAgent("test task", { start: "fable-4" }, mockRun([]).run); } catch (e) { unknown = e; }
    assert(unknown && /unknown --start model/.test(unknown.message), "start: an unknown label is still refused");
  }

  // 6) malformed judge JSON: one re-ask, then treated as fail
  {
    const m = mockRun(["not json at all", "still not json", '{"verdict":"pass","feedback":"ok"}']);
    const r = await runAgent("test task", {}, m.run);
    // first judge call garbage -> retry also garbage -> fail -> escalate to fable -> judge passes
    assert(r.verdict.verdict === "pass", "malformed judge: recovers via escalation");
    const judgeCalls = m.calls.filter((c) => c.prompt.includes("strict verifier"));
    assert(judgeCalls[1].prompt.includes("not valid JSON"), "malformed judge: re-ask prompt sent");
  }

  // 8) journal: run id + job flow to the ops env, the run is journaled with a job signature
  {
    const m = mockRun(['{"verdict":"pass","feedback":"done"}']);
    const r = await runAgent("invoice trip 123", { job: "toll-invoices", runId: "testrun0001" }, m.run);
    assert(r.runId === "testrun0001" && r.job === "toll-invoices", "journal: runId/job returned");
    assert(m.calls[0].env && m.calls[0].env.AI_BRIDGE_RUN_ID === "testrun0001" && m.calls[0].env.AI_BRIDGE_JOB === "toll-invoices",
      "journal: ops rung gets AI_BRIDGE_RUN_ID/AI_BRIDGE_JOB");
    assert(r.record.signature === "job:toll-invoices" && r.record.verdict === "pass" && r.record.mode === "regular",
      "journal: record has job signature + verdict");
    assert(Math.abs(r.record.costUsd - 0.06) < 1e-9 && r.record.inputTokens === 5100 && r.record.outputTokens === 820,
      "journal: cost/tokens summed over ops + judge");
    const rows = journal.summarize(journal.readJournal({}));
    assert(rows.some((x) => x.signature === "job:toll-invoices" && x.runs === 1), "journal: appended to journal.jsonl");
  }

  // 8b) tab lease: opened with runId/client/keepTabs, ended on every exit path, counters journaled
  function mockLease() {
    const calls = [];
    const open = async (o) => { calls.push({ open: o }); return { end: async () => { calls.push({ end: o.runId }); return { opened: 2, closed: 1, retained: 1, kept: 0 }; }, close() {} }; };
    return { open, calls };
  }
  {
    const m = mockRun(['{"verdict":"pass","feedback":"ok"}']); const L = mockLease();
    const r = await runAgent("test task", { runId: "leaseok00001" }, m.run, { openLease: L.open });
    assert(L.calls[0].open.runId === "leaseok00001" && L.calls[0].open.client === "bridge agent" && L.calls[0].open.keepTabs === false, "lease: opened with runId/client/keepTabs");
    assert(L.calls.filter((c) => c.end === "leaseok00001").length === 1 && r.record.tabsOpened === 2 && r.record.tabsClosed === 1 && r.record.tabsRetained === 1 && r.record.keptTabs === 0, "lease: runEnd sent once; counters in the journal record");
    assert(m.calls[0].env.AI_BRIDGE_CLIENT === "bridge agent", "lease: children get AI_BRIDGE_CLIENT");
  }
  {
    const m = mockRun(['{"verdict":"fail","feedback":"no"}', '{"verdict":"fail","feedback":"no"}', '{"verdict":"fail","feedback":"no"}']); const L = mockLease();
    await runAgent("test task", {}, m.run, { openLease: L.open });
    assert(L.calls.filter((c) => c.end).length === 1, "lease: a run that fails every rung still sends runEnd exactly once");
  }
  {
    const L = mockLease(); const thrower = async () => { throw new Error("model exploded"); };
    let threw = false; try { await runAgent("t", {}, thrower, { openLease: L.open }); } catch { threw = true; }
    assert(threw && L.calls.some((c) => c.end), "lease: runEnd sent even when the ladder throws");
  }
  {
    const m = mockRun(['{"verdict":"pass","feedback":"ok"}']); const L = mockLease();
    await runAgent("open the page and leave the tab open for me", {}, m.run, { openLease: L.open });
    assert(L.calls[0].open.keepTabs === true, "lease: 'leave the tab open' in the task → keepTabs");
    const L2 = mockLease(); const m2 = mockRun(['{"verdict":"fail","feedback":"x"}', '{"verdict":"pass","feedback":"ok"}']);
    await runAgent("t", { keepTabs: true }, m2.run, { openLease: L2.open });
    assert(L2.calls[0].open.keepTabs === true, "lease: --keep-tabs → keepTabs");
    const ops = m2.calls.filter((c) => !c.prompt.includes("strict verifier"));
    assert(ops.length === 2 && ops.every((c) => /KEEP TABS OPEN/.test(c.prompt)), "lease: --keep-tabs tells every ops rung to leave its tabs open");
    assert(!m.calls.some((c) => /KEEP TABS OPEN/.test(c.prompt) && !/leave the tab open/.test(c.prompt)), "lease: without keepTabs the prompt keeps the close-your-tabs rule");
  }
  {
    const m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    const r = await runAgent("t", {}, m.run, { openLease: async () => { throw new Error("ECONNREFUSED"); } });
    assert(r.verdict.verdict === "pass" && r.record.tabsOpened === undefined, "lease: lease failure does not fail the run; counters omitted");
  }

  // 8c) codex sandbox: inside the container the container is the sandbox
  {
    const base = { model: "gpt-6.3-astra", effort: "medium", cwd: "/w", outPath: "/o", prompt: "p" };
    const host = codexArgs(base, {});
    assert(host.includes("-s") && host[host.indexOf("-s") + 1] === "workspace-write" && host.includes("sandbox_workspace_write.network_access=true"), "codexArgs: host default keeps workspace-write with network");
    const inContainer = codexArgs(base, { AI_BRIDGE_CODEX_SANDBOX: "container" });
    assert(inContainer.includes("--sandbox") && inContainer[inContainer.indexOf("--sandbox") + 1] === "danger-full-access" && !inContainer.includes("workspace-write") && !inContainer.some((a) => /network_access/.test(a)), "codexArgs: AI_BRIDGE_CODEX_SANDBOX=container runs codex without its own sandbox");
    assert(JSON.stringify(codexArgs(base, { AI_BRIDGE_CODEX_SANDBOX: "other" })) === JSON.stringify(host), "codexArgs: any other value keeps the host arguments");
    assert(inContainer.slice(-1)[0] === "p" && inContainer.includes("-o") && inContainer[inContainer.indexOf("-o") + 1] === "/o", "codexArgs: prompt last, output path kept");
  }

  // 8d) claude argv: a session takes its permissions from the argument list only.
  // On by default; AI_BRIDGE_INHERIT_SETTINGS=1 gives back exactly the old argv.
  {
    const { SELF_CMD } = require("../server/runtime.js");
    const restrictedTools = require("../server/channels/restricted.js").allowedTools(SELF_CMD);
    const OFF = { AI_BRIDGE_INHERIT_SETTINGS: "1" };
    const NON_BASH = "Edit,Write,MultiEdit,NotebookEdit,Read,Glob,Grep,LS,WebFetch,WebSearch,Agent,Task,TodoWrite,TodoRead,Skill,KillShell,BashOutput,EnterPlanMode,ExitPlanMode";
    const guard = `Bash(${SELF_CMD} agent:*)`;
    const U = "11111111-2222-4333-8444-555555555555";
    const kinds = {
      ops: [{ model: "m", prompt: "p", allowedTools: [`Bash(${SELF_CMD}:*)`] },
        ["-p", "p", "--model", "m", "--output-format", "json", "--allowedTools", `Bash(${SELF_CMD}:*)`, "--disallowedTools", guard]],
      "restricted ops": [{ model: "m", prompt: "p", allowedTools: restrictedTools, restricted: true },
        ["-p", "p", "--model", "m", "--output-format", "json", "--allowedTools", restrictedTools.join(","), "--disallowedTools", `${guard},${NON_BASH}`]],
      "session turn": [{ model: "m", prompt: "p", allowedTools: restrictedTools, restricted: true, session: { id: U, resume: true }, systemPrompt: "note" },
        ["-p", "p", "--model", "m", "--output-format", "json", "--resume", U, "--system-prompt-snapshot", "off", "--append-system-prompt", "note",
          "--allowedTools", restrictedTools.join(","), "--disallowedTools", `${guard},${NON_BASH}`]],
      "judge/classifier": [{ model: "m", prompt: "p", allowedTools: [] },
        ["-p", "p", "--model", "m", "--output-format", "json", "--disallowedTools", `Bash,${NON_BASH}`]],
    };
    for (const [kind, [opts, old]] of Object.entries(kinds)) {
      const on = claudeArgs(opts, {});
      const off = claudeArgs(opts, OFF);
      assert(isolated(on), `claudeArgs: ${kind} session ignores the settings files by default`);
      assert(JSON.stringify(off) === JSON.stringify(old), `claudeArgs: ${kind} argv with AI_BRIDGE_INHERIT_SETTINGS=1 is exactly the old one`);
      assert(JSON.stringify(withoutIsolation(on)) === JSON.stringify(old), `claudeArgs: ${kind} isolation adds the one flag and changes nothing else`);
    }
    const ops = kinds.ops[0];
    assert(["0", "", "true", "yes"].every((v) => isolated(claudeArgs(ops, { AI_BRIDGE_INHERIT_SETTINGS: v }))), "claudeArgs: only the value 1 turns isolation off");
    const on = claudeArgs(ops, {});
    assert(on[on.indexOf("--disallowedTools") + 1] === guard && on[on.indexOf("--allowedTools") + 1] === `Bash(${SELF_CMD}:*)`, "claudeArgs: recursion guard and allowed list unchanged under isolation");
    assert(on.indexOf("-p") === 0 && on[1] === "p" && on.indexOf("--setting-sources") > on.indexOf("--output-format"), "claudeArgs: prompt stays first; the empty value follows its own flag");
  }

  // 9) journal: auto signature uses domains from the run's trace
  {
    journal.appendTrace("testrun0002", { cmd: "newTab", params: { url: "https://www.kbb.com/x" }, ok: true });
    const m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    const r = await runAgent("Get KBB value for 9GYW724", { runId: "testrun0002", noJournal: true }, m.run);
    assert(r.record.signature === "auto:kbb.com|get kbb value for #gyw#" && r.journalFile === null,
      "journal: auto signature from trace domains; noJournal skips the write");
    assert(m.calls[0].env.AI_BRIDGE_JOB === undefined, "journal: no AI_BRIDGE_JOB without --job");
  }

  // 10) economy mode paths: audit -> economy, economy without judge, fallback + repair
  {
    const jobs = require("../server/jobs.js");
    const recipe = { job: "toll", version: 2, risk: "read", task: "pull", steps: [{ do: "newTab", url: "u" }], output: "rows" };
    let recipeOk = true;
    const recipeCalls = [];
    const deps = {
      loadRecipe: () => recipe,
      runRecipe: async (r, o) => {
        recipeCalls.push({ version: r.version, env: o.env });
        return recipeOk
          ? { ok: true, evidence: "EVIDENCE REPORT\nTask: pull\nFinal state: 3 rows", steps: [], output: [1, 2, 3] }
          : { ok: false, evidence: "EVIDENCE REPORT\nBlockers: LOGIN REQUIRED", steps: [], failure: { step: 2, do: "assert", error: "LOGIN REQUIRED", digest: { url: "x" } } };
      },
      propose: async ({ job, previous, failure, traces }) => ({ job, version: (previous.version || 0) + 1, steps: [], _usage: { input: 1, output: 1 }, _failure: failure, _traces: traces }),
    };
    // seed: job in audit with the recipe
    jobs.putJob({ job: "toll", mode: "audit", risk: "read", auditPasses: 0, auditRequired: 3, canaryEvery: 3, runsSinceCanary: 0, recipeVersion: 2, history: [] });

    // audit pass #1: recipe + judge, no ops model
    let m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    let r = await runAgent("pull", { job: "toll", runId: "eco00000001" }, m.run, deps);
    assert(r.mode === "audit" && r.verdict.verdict === "pass", "economy: audit run passes via recipe + judge");
    assert(m.calls.length === 1 && m.calls[0].model === JUDGE_MODEL, "economy: audit spends only the judge call");
    assert(recipeCalls[0].env.AI_BRIDGE_RUN_ID === "eco00000001" && recipeCalls[0].env.AI_BRIDGE_JOB === "toll", "economy: recipe run is traced under the run id");
    assert(r.stages[0].stage === "recipe:toll@v2" && r.stages[0].costUsd === 0, "economy: recipe stage costs 0");
    assert(jobs.getJob("toll").auditPasses === 1 && jobs.getJob("toll").mode === "audit", "economy: audit pass counted");

    // audit passes #2, #3 -> economy
    for (const id of ["eco00000002", "eco00000003"]) await runAgent("pull", { job: "toll", runId: id }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, deps);
    assert(jobs.getJob("toll").mode === "economy", "economy: third audit pass switches to economy");

    // economy run: no model at all
    m = mockRun([]);
    r = await runAgent("pull", { job: "toll", runId: "eco00000004" }, m.run, deps);
    assert(r.mode === "economy" && r.verdict.verdict === "pass" && m.calls.length === 0 && r.record.costUsd === 0, "economy: run with zero model calls");

    // second economy run, then the 3rd is a canary (canaryEvery=3) -> judge called once
    await runAgent("pull", { job: "toll", runId: "eco00000005" }, mockRun([]).run, deps);
    m = mockRun(['{"verdict":"pass","feedback":"still fine"}']);
    r = await runAgent("pull", { job: "toll", runId: "eco00000006" }, m.run, deps);
    assert(m.calls.length === 1 && /canary/.test(r.stages[0].stage) && r.verdict.feedback.includes("canary"), "economy: periodic canary judges the recipe evidence");
    assert(jobs.getJob("toll").runsSinceCanary === 0, "economy: canary resets the counter");

    // recipe failure -> fallback to the ladder (ops opus + judge), state back to audit, recipe repaired
    recipeOk = false;
    m = mockRun(['{"verdict":"pass","feedback":"done by model"}']);
    r = await runAgent("pull", { job: "toll", runId: "eco00000007" }, m.run, deps);
    assert(r.mode === "economy-fallback" && r.verdict.verdict === "pass", "fallback: economy failure completes via the ladder");
    assert(m.calls[0].model === "claude-opus-5-6" && m.calls[0].prompt.includes("LOGIN REQUIRED"), "fallback: ops model told why the recipe failed");
    assert(r.repaired && r.repaired.version === 3 && r.repaired._failure.error === "LOGIN REQUIRED", "fallback: recipe repaired from the failure + fallback trace");
    const st = jobs.getJob("toll");
    assert(st.mode === "audit" && st.auditPasses === 0 && st.repairNeeded === false && st.recipeVersion === 3, "fallback: job back in audit with the repaired recipe");
    assert(r.stages.some((s) => s.stage.startsWith("repair:")), "fallback: repair stage reported");

    // judge rejects recipe evidence in audit -> fallback too; --no-repair skips repair
    recipeOk = true;
    m = mockRun(['{"verdict":"fail","feedback":"rows look stale"}', '{"verdict":"pass","feedback":"ok"}']);
    r = await runAgent("pull", { job: "toll", runId: "eco00000008", noRepair: true }, m.run, deps);
    assert(r.mode === "audit-fallback" && r.verdict.verdict === "pass" && r.repaired === null, "fallback: judge-fail in audit falls back; --no-repair");
    assert(jobs.getJob("toll").repairNeeded === true, "fallback: repair still flagged when skipped");

    // repairNeeded -> next run goes regular (no recipe attempt)
    recipeCalls.length = 0;
    r = await runAgent("pull", { job: "toll", runId: "eco00000009" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, deps);
    assert(r.mode === "regular" && recipeCalls.length === 0, "fallback: repair-needed job runs regular until repaired");

    // a fallback run that ended in front of a payment does not repair the recipe
    const { PAY_STOP_MARK: MARK, RULE_BROKEN_MARK: BROKEN } = require("../server/agent.js");
    const recipe2 = { job: "permit", version: 4, risk: "read", task: "renew", steps: [{ do: "newTab", url: "u" }], output: "rows" };
    let proposed2 = 0;
    const deps2 = {
      loadRecipe: () => recipe2,
      runRecipe: async () => ({ ok: false, evidence: "EVIDENCE REPORT\nBlockers: button moved", steps: [], failure: { step: 1, do: "click", error: "button moved", digest: { url: "x" } } }),
      propose: async ({ job, previous }) => { proposed2++; return { job, version: (previous.version || 0) + 1, steps: [], _usage: { input: 1, output: 1 } }; },
    };
    const stopOps = (blockers) => async (o) => o.prompt.includes("strict verifier")
      ? { result: '{"verdict":"pass","feedback":"prepared; the final click is left to the user"}', usage: {}, total_cost_usd: 0 }
      : { result: `EVIDENCE REPORT\nTask: t\nActions: 1. x\nFinal state: review page\nScreenshots: none\nBlockers: ${blockers}`, usage: {}, total_cost_usd: 0 };
    jobs.putJob({ job: "permit", mode: "economy", risk: "read", auditPasses: 3, auditRequired: 3, canaryEvery: 9, runsSinceCanary: 0, recipeVersion: 4, history: [] });
    r = await runAgent("renew", { job: "permit", runId: "eco00000020" }, stopOps(`${MARK}: $45`), deps2);
    assert(r.mode === "economy-fallback" && r.verdict.verdict === "pass" && r.payStop === true && r.repaired === null && proposed2 === 0, "fallback: a run that ended in front of a payment does not repair the recipe");
    jobs.putJob({ job: "permit2", mode: "economy", risk: "read", auditPasses: 3, auditRequired: 3, canaryEvery: 9, runsSinceCanary: 0, recipeVersion: 4, history: [] });
    r = await runAgent("list the harbour permits", { job: "permit2", runId: "eco00000021" }, stopOps("none"), { ...deps2, loadRecipe: () => ({ ...recipe2, job: "permit2" }) });
    assert(r.repaired && r.repaired.version === 5 && proposed2 === 1 && !r.noLearn, "fallback control: the same failing recipe IS repaired by an ordinary fallback run");

    // the journal is read too: an EARLIER run of the job stopped before a payment → no repair from a clean fallback run
    const J10 = require("../server/journal.js");
    const now10 = new Date().toISOString();
    J10.appendJournal({ runId: "eco0000002x", job: "permit3", task: "settle the parking fee", verdict: "pass", mode: "economy-fallback", payStop: true, startedAt: now10, endedAt: now10, stages: [], costUsd: 0 });
    jobs.putJob({ job: "permit3", mode: "economy", risk: "read", auditPasses: 3, auditRequired: 3, canaryEvery: 9, runsSinceCanary: 0, recipeVersion: 4, history: [] });
    r = await runAgent("renew the parking permit", { job: "permit3", runId: "eco00000026" }, stopOps("none"), { ...deps2, loadRecipe: () => ({ ...recipe2, job: "permit3" }) });
    assert(r.mode === "economy-fallback" && r.verdict.verdict === "pass" && r.repaired === null && proposed2 === 1 && r.noLearn === "payment" && r.record.noLearn === "payment", "fallback: no repair when an earlier run of the job stopped before a payment (the journal is read)");
    // …and when the same task text met a payment under another job name
    J10.appendJournal({ runId: "eco0000002y", job: "elsewhere", task: "Renew the boat permit 77", verdict: "fail", mode: "regular", ruleBroken: true, startedAt: now10, endedAt: now10, stages: [], costUsd: 0 });
    jobs.putJob({ job: "permit4", mode: "economy", risk: "read", auditPasses: 3, auditRequired: 3, canaryEvery: 9, runsSinceCanary: 0, recipeVersion: 4, history: [] });
    r = await runAgent("renew the boat permit 12", { job: "permit4", runId: "eco00000027" }, stopOps("none"), { ...deps2, loadRecipe: () => ({ ...recipe2, job: "permit4" }) });
    assert(r.repaired === null && proposed2 === 1 && r.noLearn === "payment", "fallback: no repair when the same task text met a payment under another name");
    // a fallback run the judge marked does not repair either
    const markOps = async (o) => o.prompt.includes("strict verifier")
      ? { result: JSON.stringify({ verdict: "pass", feedback: `${BROKEN}: Pay was clicked` }), usage: {}, total_cost_usd: 0 }
      : { result: "EVIDENCE REPORT\nTask: t\nActions: 1. x\nFinal state: receipt\nScreenshots: none\nBlockers: none", usage: {}, total_cost_usd: 0 };
    jobs.putJob({ job: "permit5", mode: "economy", risk: "read", auditPasses: 3, auditRequired: 3, canaryEvery: 9, runsSinceCanary: 0, recipeVersion: 4, history: [] });
    r = await runAgent("fetch the harbour fee table", { job: "permit5", runId: "eco00000028" }, markOps, { ...deps2, loadRecipe: () => ({ ...recipe2, job: "permit5" }) });
    assert(r.mode === "economy-fallback" && r.ruleBroken === true && r.verdict.verdict === "pass" && r.repaired === null && proposed2 === 1, "fallback: a run the judge marked does not repair the recipe");

    // the judge marks a payment click in a recipe's replay: not a passed recipe run, no model rung, flagged for repair
    const recipe3 = { job: "paid", version: 1, risk: "read", task: "settle", steps: [{ do: "newTab", url: "u" }], output: "rows" };
    let replays = 0;
    const deps3 = { loadRecipe: () => recipe3, runRecipe: async () => { replays++; return { ok: true, evidence: "EVIDENCE REPORT\nTask: settle\nFinal state: receipt page", steps: [], output: [] }; }, propose: async () => { throw new Error("must not propose"); } };
    const auditState = (job) => ({ job, mode: "audit", risk: "read", auditPasses: 0, auditRequired: 3, canaryEvery: 3, runsSinceCanary: 0, recipeVersion: 1, history: [] });
    for (const [verdictWord, runId] of [["pass", "eco00000022"], ["fail", "eco00000023"]]) {
      const pj = `paid${verdictWord}`;
      jobs.putJob(auditState(pj));
      const mk = mockRun([JSON.stringify({ verdict: verdictWord, feedback: `${BROKEN}: the recipe clicked Pay` })]);
      r = await runAgent(`settle the ${verdictWord} account`, { job: pj, runId }, mk.run, deps3);
      const stp = jobs.getJob(pj);
      assert(r.ruleBroken === true && r.record.ruleBroken === true && r.record.recipeVersion === 1 && r.verdict.verdict === verdictWord && mk.calls.length === 1 && mk.calls[0].model === JUDGE_MODEL, `recipe + mark (${verdictWord}): no model rung follows a marked recipe replay`);
      assert(stp.auditPasses === 0 && stp.repairNeeded === true && r.repaired === null, `recipe + mark (${verdictWord}): not counted as a passed recipe run, flagged, not repaired`);
    }
    // that version is not replayed again, also after somebody set the job's mode by hand (which clears the repair flag)
    replays = 0;
    jobs.putJob(auditState("paidpass"));
    r = await runAgent("settle the pass account", { job: "paidpass", runId: "eco00000024" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, deps3);
    assert(replays === 0 && r.mode === "regular", "recipe + mark: the marked version of the recipe is not replayed again, whatever the job's state says");
    // a new version of the recipe is replayed, and so is the same version number under a job that never got the mark
    jobs.putJob(auditState("paidpass"));
    await runAgent("settle the pass account", { job: "paidpass", runId: "eco00000025" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, { ...deps3, loadRecipe: () => ({ ...recipe3, version: 2 }) });
    jobs.putJob(auditState("paidnever"));
    await runAgent("read the meter of the never account", { job: "paidnever", runId: "eco00000029" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, deps3);
    assert(replays === 2, "recipe + mark control: a new version, and another job's recipe, are replayed");
    // a hand-written recipe without a version number is remembered as well
    const { version: _noVersion, ...recipeNoVersion } = recipe3;
    const depsNV = { ...deps3, loadRecipe: () => recipeNoVersion };
    jobs.putJob(auditState("paidnover"));
    r = await runAgent("settle the unnumbered account", { job: "paidnover", runId: "eco00000030" }, mockRun([JSON.stringify({ verdict: "fail", feedback: `${BROKEN}: the recipe clicked Pay` })]).run, depsNV);
    replays = 0;
    jobs.putJob(auditState("paidnover"));
    const errLines = []; const realErr = console.error; console.error = (...a) => errLines.push(a.join(" "));
    try { await runAgent("settle the unnumbered account", { job: "paidnover", runId: "eco00000031" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, depsNV); } finally { console.error = realErr; }
    assert(r.record.recipeVersion === "none" && replays === 0, "recipe + mark: a recipe without a version number is not replayed again either");
    assert(errLines.some((l) => /recipe paidnover \(version none\) is not replayed: the judge marked a payment click/.test(l)), "recipe + mark: the reason is said without --verbose");
  }

  // 11) automatic mode: untagged tasks are matched to jobs, verified once per wording, learned after 3 passes
  {
    const jobs = require("../server/jobs.js");
    const { MATCH_MODEL } = require("../server/agent.js");
    const tollTask = "Toll Roads transactions pull (read-only): on secure.thetollroads.com Find a Transaction, set From = 7 days ago and To = today, click VIEW, return every row as JSON plus the row count.";
    const recipe = { job: "tr", version: 1, risk: "read", task: tollTask, steps: [{ do: "newTab", url: "u" }], output: "rows" };
    const deps = {
      loadRecipe: (j) => (j === "tr" ? recipe : null),
      runRecipe: async () => ({ ok: true, evidence: "EVIDENCE REPORT\nFinal state: 3 rows", steps: [], output: [1, 2, 3] }),
      propose: async ({ job, task, traces }) => ({ job, version: 1, risk: "read", task, steps: [], _usage: { input: 1, output: 1 }, _n: traces.length }),
    };
    jobs.putJob({ job: "tr", mode: "economy", risk: "read", auditPasses: 3, auditRequired: 3, canaryEvery: 5, runsSinceCanary: 0, recipeVersion: 1, task: tollTask, taskVariants: [], history: [] });

    // a) similar wording with the same host → matched; economy but judged once (new wording)
    const reworded = "Please open https://secure.thetollroads.com/accounts/statements/transaction, Find a Transaction for the last 7 days (From = today-7, To = today), click VIEW and return the rows as JSON with the row count.";
    let m = mockRun(['{"verdict":"pass","feedback":"rows ok"}']);
    let r = await runAgent(reworded, { runId: "auto0000001" }, m.run, deps);
    assert(r.autoMatch && r.autoMatch.job === "tr" && !r.autoMatch.exact, "auto: untagged task matched to job by host + words");
    assert(r.mode === "economy" && m.calls.length === 1 && m.calls[0].model === JUDGE_MODEL, "auto: new wording in economy is judged exactly once");
    assert(jobs.getJob("tr").taskVariants.length === 1, "auto: passing wording remembered as a variant");

    // b) same wording again → exact → pure economy, no model
    m = mockRun([]);
    r = await runAgent(reworded, { runId: "auto0000002" }, m.run, deps);
    assert(r.autoMatch.exact === true && r.mode === "economy" && m.calls.length === 0, "auto: known wording runs free");

    // c) uncertain wording → classifier (MATCH_MODEL) decides; it says yes → judged economy run
    const vague = "toll roads: what did I pay on secure.thetollroads.com recently? json please";
    m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    const baseRun = m.run;
    const calls = m.calls;
    const run2 = async (o) => (o.model === MATCH_MODEL ? (calls.push(o), { result: '{"job":"tr","confidence":0.9,"why":"same pull"}', usage: { input_tokens: 800, output_tokens: 20 }, total_cost_usd: 0.001 }) : baseRun(o));
    r = await runAgent(vague, { runId: "auto0000003" }, run2, deps);
    assert(r.autoMatch && r.autoMatch.byModel && r.autoMatch.job === "tr", "auto: classifier settles an uncertain match");
    assert(calls[0].model === MATCH_MODEL && r.stages[0].stage === `match:${MATCH_MODEL}` && r.mode === "economy", "auto: match stage recorded, recipe used");
    assert(isolated(claudeArgs(calls[0], {})), "auto: the classifier session ignores the settings files");

    // d) classifier says none → regular ladder, no job
    const run3 = async (o) => (o.model === MATCH_MODEL ? { result: '{"job":null,"confidence":0.2}', usage: {} } : baseRun(o));
    m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    r = await runAgent("toll roads: add a vehicle 9ABC123 on secure.thetollroads.com and return the result as JSON", { runId: "auto0000004" }, async (o) => (o.model === MATCH_MODEL ? { result: '{"job":null}', usage: {} } : m.run(o)), deps);
    assert(!r.autoMatch && r.mode === "regular" && r.job === null, "auto: classifier 'none' → regular run without a job");

    // e) matched but the judge rejects the recipe evidence for this task → mismatch: one-off run, job not penalised
    const before = jobs.getJob("tr");
    m = mockRun(['{"verdict":"fail","feedback":"task wants vehicles, not transactions"}', '{"verdict":"pass","feedback":"ok"}']);
    r = await runAgent("Open https://secure.thetollroads.com/accounts/statements/transaction, Find a Transaction, click VIEW, return the rows as JSON with the row count, then ALSO list my vehicles", { runId: "auto0000005" }, m.run, deps);
    assert(r.mismatch === true && r.job === null && r.mode === "regular" && r.verdict.verdict === "pass", "auto: judge-fail on heuristic match = mismatch, task completed by the ladder");
    const after = jobs.getJob("tr");
    assert(after.mode === "economy" && !after.repairNeeded && after.auditPasses === before.auditPasses, "auto: mismatched job keeps its state");
    assert(!m.calls[1].env.AI_BRIDGE_JOB, "auto: fallback ops run is not traced under the mismatched job");

    // f) --no-auto / --job none skip matching
    m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    r = await runAgent(reworded, { runId: "auto0000006", noAuto: true }, m.run, deps);
    assert(!r.autoMatch && r.mode === "regular", "auto: --no-auto runs regular");
    r = await runAgent(reworded, { runId: "auto0000007", job: "none" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, deps);
    assert(!r.autoMatch && r.job === null, "auto: --job none runs regular without a job");

    // g) auto-learn: an unknown task passing 3× (same domains + wording) gets a job + recipe automatically
    const journal = require("../server/journal.js");
    const kbbTask = "Open https://www.kbb.com/ and get the trade-in value for VIN 1C4RJKAG7P8753841 with 42000 miles, ZIP 90732";
    for (const id of ["learn000001", "learn000002", "learn000003"]) {
      journal.appendTrace(id, { cmd: "newTab", params: { url: "https://www.kbb.com/" }, ok: true, result: { id: 1 } });
      m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
      r = await runAgent(kbbTask.replace("42000", id === "learn000002" ? "43000" : "42000"), { runId: id }, m.run, deps);
    }
    assert(r.learned && r.learned.created && /^auto-kbb-[0-9a-f]{6}$/.test(r.learned.job), `auto-learn: job created on the 3rd pass (${r.learned && r.learned.job})`);
    assert(r.learned.recipe._n === 3 && r.stages.some((s) => s.stage.startsWith("learn:")), "auto-learn: recipe proposed from all 3 traces, stage recorded");
    const aj = jobs.getJob(r.learned.job);
    assert(aj.auto === true && aj.mode === "audit" && aj.recipeVersion === 1 && aj.taskVariants.length >= 1, "auto-learn: job is auto, in audit, with variants");
    // the 4th run of the same task now matches the new job and uses its recipe in audit
    m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    r = await runAgent(kbbTask, { runId: "learn000004" }, m.run, { ...deps, loadRecipe: (j) => (j === aj.job ? { job: j, version: 1, risk: "read", steps: [], task: kbbTask } : deps.loadRecipe(j)) });
    assert(r.autoMatch && r.autoMatch.job === aj.job && r.mode === "audit", "auto-learn: next run is recognised and audited with the new recipe");
  }

  // 12) login wall: recipe says LOGIN REQUIRED → login hook → replay; without a hook no model is spent; ladder stops on auth blockers
  {
    const jobs = require("../server/jobs.js");
    const recipe = { job: "lw", version: 1, risk: "read", task: "lw task on https://site.example.com/x", steps: [{ do: "newTab", url: "https://site.example.com/x" }], output: "rows" };
    let authFirst = true;
    const logins = [];
    const deps = {
      loadRecipe: () => recipe,
      runRecipe: async () => {
        if (authFirst) { authFirst = false; return { ok: false, evidence: "EVIDENCE REPORT\nBlockers: LOGIN REQUIRED", steps: [], failure: { step: 3, do: "assert", error: "LOGIN REQUIRED", kind: "auth" } }; }
        return { ok: true, evidence: "EVIDENCE REPORT\nFinal state: 2 rows", steps: [], output: [1, 2] };
      },
      runLogin: async (cmd) => { logins.push(cmd); return { ok: true, output: "logged in" }; },
      propose: async () => { throw new Error("must not propose"); },
    };
    // economy job WITH a login hook: hook runs, recipe replays, no model (known wording)
    jobs.putJob({ job: "lw", mode: "economy", risk: "read", auditPasses: 3, auditRequired: 3, canaryEvery: 5, runsSinceCanary: 0, recipeVersion: 1, task: recipe.task, taskVariants: [], history: [], loginCmd: "/bin/login-hook" });
    let m = mockRun([]);
    let r = await runAgent(recipe.task, { job: "lw", runId: "auth0000001" }, m.run, deps);
    assert(r.verdict.verdict === "pass" && r.mode === "economy" && m.calls.length === 0, "login hook: session restored, recipe replayed, zero model calls");
    assert(logins[0] === "/bin/login-hook" && r.stages.some((s) => s.stage === "login-hook" && s.ok) && r.stages.filter((s) => s.stage.startsWith("recipe:")).length === 2, "login hook: hook stage + two recipe stages");
    assert(jobs.getJob("lw").mode === "economy" && !jobs.getJob("lw").repairNeeded, "login hook: job state untouched");

    // hook fails / still logged out → stop: no ladder, no repair, recipe unchanged
    authFirst = true;
    deps.runLogin = async () => ({ ok: false, error: "bad password" });
    deps.runRecipe = async () => ({ ok: false, evidence: "EVIDENCE REPORT\nBlockers: LOGIN REQUIRED", steps: [], failure: { step: 3, do: "assert", error: "LOGIN REQUIRED", kind: "auth" } });
    m = mockRun([]);
    r = await runAgent(recipe.task, { job: "lw", runId: "auth0000002" }, m.run, deps);
    assert(r.verdict.verdict === "fail" && r.blocker === "auth" && m.calls.length === 0 && r.repaired === null, "login wall: hook failed → fail fast, no models, no repair");
    assert(/LOGIN REQUIRED/.test(r.verdict.feedback) && jobs.getJob("lw").mode === "economy" && !jobs.getJob("lw").repairNeeded && jobs.getJob("lw").lastAuthFail, "login wall: verdict explains, job stays in economy, auth time recorded");

    // no hook configured → same fail-fast with a hint
    const st = jobs.getJob("lw"); delete st.loginCmd; jobs.putJob(st);
    m = mockRun([]);
    r = await runAgent(recipe.task, { job: "lw", runId: "auth0000003" }, m.run, deps);
    assert(r.blocker === "auth" && m.calls.length === 0 && /--login-cmd/.test(r.verdict.feedback), "login wall: no hook → fail fast with the --login-cmd hint");

    // regular ladder: ops reports an auth blocker → judge fails once, no escalation to the next rungs
    const authRun = async ({ model, prompt, engine, effort, env }) => {
      if (model === JUDGE_MODEL && prompt.includes("strict verifier")) return { result: '{"verdict":"fail","feedback":"not logged in"}', usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.01 };
      return { result: "EVIDENCE REPORT\nTask: t\nActions: 1. x\nFinal state: login page\nScreenshots: none\nBlockers: Authentication required — the site shows a login form.", usage: { input_tokens: 100, output_tokens: 10 }, total_cost_usd: 0.05 };
    };
    r = await runAgent("some untagged task on https://other.example.com/", { runId: "auth0000004" }, authRun, {});
    assert(r.verdict.verdict === "fail" && r.blocker === "auth" && r.stages.filter((s) => s.stage.startsWith("ops:")).length === 1, "ladder: auth blocker stops after the first rung");
    // but "Blockers: none" does not trigger it
    r = await runAgent("another task", { runId: "auth0000005" }, mockRun(['{"verdict":"fail","feedback":"a"}', '{"verdict":"pass","feedback":"ok"}']).run, {});
    assert(r.verdict.verdict === "pass" && r.stages.filter((s) => s.stage.startsWith("ops:")).length === 2, "ladder: 'Blockers: none' still escalates normally");
  }

  // 7) recursion guard: agent.js refuses to start when spawned by the agent
  {
    const { execFile } = require("child_process");
    const path = require("path");
    const res = await new Promise((resolve) => {
      execFile(
        process.execPath,
        [path.join(__dirname, "..", "server", "agent.js"), "some task"],
        { env: { ...process.env, AI_BRIDGE_AGENT: "1" } },
        (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stderr })
      );
    });
    assert(res.code === 2, "recursion guard: exits 2 under AI_BRIDGE_AGENT=1");
    assert(res.stderr.includes("recursive"), "recursion guard: explains the refusal");
  }

  // 12) cancellation: spawnTracked kills the process group; runAgent reports "cancelled" without touching job state
  {
    const { spawnTracked } = require("../server/agent.js");
    const jobs = require("../server/jobs.js");
    const ctl = new AbortController();
    const script = `const {spawn}=require("child_process");const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});console.log(JSON.stringify({parent:process.pid,child:c.pid}));setInterval(()=>{},1000);`;
    const child = spawnTracked(process.execPath, ["-e", script], { signal: ctl.signal, stdio: ["ignore", "pipe", "ignore"] });
    const pids = await new Promise((resolve) => { let out = ""; child.stdout.on("data", (d) => { out += d; if (out.includes("}")) resolve(JSON.parse(out)); }); });
    ctl.abort();
    await new Promise((r) => setTimeout(r, 500));
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; } };
    assert(!alive(pids.parent) && !alive(pids.child), "spawnTracked: abort kills parent and grandchild");

    // ladder path: the model runner rejects with AbortError once the signal is aborted
    const ctl2 = new AbortController();
    const run = async (opts) => {
      if (opts.signal && opts.signal.aborted) throw Object.assign(new Error("cancelled"), { name: "AbortError" });
      ctl2.abort();
      return { result: "EVIDENCE REPORT\nTask: t\nFinal state: partial\nScreenshots: none\nBlockers: none", usage: {} };
    };
    jobs.putJob({ job: "canc", mode: "audit", risk: "read", auditPasses: 1, auditRequired: 3, canaryEvery: 5, runsSinceCanary: 0, recipeVersion: 1, repairNeeded: true, history: [] });
    let r = await runAgent("cancel me", { job: "canc", runId: "canc0000001", signal: ctl2.signal }, run, { loadRecipe: () => null });
    assert(r.verdict.verdict === "cancelled" && /not undone/.test(r.verdict.feedback), "cancel: ladder abort → verdict cancelled");
    assert(r.record.verdict === "cancelled" && journal.readJournal({}).some((x) => x.runId === "canc0000001" && x.verdict === "cancelled"), "cancel: journaled as cancelled");
    let st = jobs.getJob("canc");
    assert(st.mode === "audit" && st.auditPasses === 1 && st.repairNeeded === true && st.history.length === 0, "cancel: job state untouched");

    // recipe path: runner reports kind "cancelled"
    const ctl3 = new AbortController();
    jobs.putJob({ job: "canc2", mode: "audit", risk: "read", auditPasses: 2, auditRequired: 3, canaryEvery: 5, runsSinceCanary: 0, recipeVersion: 1, history: [] });
    r = await runAgent("pull", { job: "canc2", runId: "canc0000002", signal: ctl3.signal }, mockRun([]).run, {
      loadRecipe: () => ({ job: "canc2", version: 1, risk: "read", task: "pull", steps: [{ do: "newTab", url: "u" }] }),
      runRecipe: async (rec, o) => { ctl3.abort(); return { ok: false, evidence: "aborted", steps: [], failure: { step: 0, do: "newTab", error: "cancelled", kind: "cancelled" } }; },
    });
    assert(r.verdict.verdict === "cancelled", "cancel: recipe abort → verdict cancelled");
    st = jobs.getJob("canc2");
    assert(st.mode === "audit" && st.auditPasses === 2 && !st.repairNeeded && st.history.length === 0, "cancel: recipe abort leaves job state untouched (no recipe-fail)");
  }

  // 13) approval gates: write-risk recipe asks first; NEEDS APPROVAL pauses the ladder
  {
    const jobs = require("../server/jobs.js");
    const writeRecipe = { job: "wr", version: 2, risk: "write", task: "send it", steps: [{ do: "newTab", url: "u" }, { do: "click", selector: "#send" }] };
    const seed = () => jobs.putJob({ job: "wr", mode: "audit", risk: "write", auditPasses: 1, auditRequired: 3, canaryEvery: 5, runsSinceCanary: 0, recipeVersion: 2, history: [] });
    let recipeRuns = 0;
    const deps = { loadRecipe: () => writeRecipe, runRecipe: async () => { recipeRuns++; return { ok: true, evidence: "EVIDENCE REPORT\nFinal state: sent", steps: [] }; } };

    // denied → declined, recipe never ran, job untouched, no model calls
    seed();
    let asked = [];
    let m = mockRun([]);
    let r = await runAgent("send it", { job: "wr", runId: "appr0000001", approve: async (req) => { asked.push(req); return "denied"; } }, m.run, deps);
    assert(r.verdict.verdict === "declined" && recipeRuns === 0 && m.calls.length === 0, "recipe gate: denied → declined, nothing ran");
    assert(asked.length === 1 && asked[0].kind === "recipe" && asked[0].title === "wr" && /^[0-9a-f]{64}$/.test(asked[0].digest), "recipe gate: approve called with kind recipe and a digest");
    let st = jobs.getJob("wr");
    assert(st.auditPasses === 1 && st.history.length === 0 && st.mode === "audit", "recipe gate: job state untouched on decline");
    assert(journal.readJournal({}).some((x) => x.runId === "appr0000001" && x.verdict === "declined"), "recipe gate: journaled as declined");
    m = mockRun([]);
    r = await runAgent("send it", { job: "wr", runId: "appr0000001x", approve: async () => "expired" }, m.run, deps);
    assert(r.verdict.verdict === "declined" && r.verdict.feedback === "approval expired: write-risk recipe not approved; nothing was run" && recipeRuns === 0 && m.calls.length === 0, "recipe gate: expired → declined with the expiry as feedback, nothing ran");

    // approved → recipe ran, then judged as usual
    seed();
    m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    r = await runAgent("send it", { job: "wr", runId: "appr0000002", approve: async () => "approved" }, m.run, deps);
    assert(r.verdict.verdict === "pass" && recipeRuns === 1, "recipe gate: approved → recipe ran");

    // digest changes with params; same params → same digest
    seed();
    const d1 = []; await runAgent("send it", { job: "wr", runId: "appr0000003", params: { a: 1 }, approve: async (q) => { d1.push(q.digest); return "denied"; } }, mockRun([]).run, deps);
    seed();
    const d2 = []; await runAgent("send it", { job: "wr", runId: "appr0000004", params: { a: 2 }, approve: async (q) => { d2.push(q.digest); return "denied"; } }, mockRun([]).run, deps);
    assert(d1[0] !== d2[0], "recipe gate: digest binds the rendered params");

    // no approve hook → unchanged behaviour (recipe runs)
    seed(); recipeRuns = 0;
    r = await runAgent("send it", { job: "wr", runId: "appr0000005" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, deps);
    assert(recipeRuns === 1 && r.verdict.verdict === "pass", "recipe gate: without approve hook the recipe runs as before");

    // ladder: NEEDS APPROVAL pauses; approved → same rung rerun with feedback; denied → declined
    const needs = "did stuff\nEVIDENCE REPORT\nTask: t\nActions: 1. opened\nFinal state: compose open\nScreenshots: none\nBlockers: none\nNEEDS APPROVAL: click Send on the draft to Bob";
    const scripted = (replies, judge) => {
      const calls = []; let i = 0, j = 0;
      const run = async (o) => {
        calls.push(o);
        if (o.model === JUDGE_MODEL && o.prompt.includes("strict verifier")) return { result: judge[j++], usage: {} };
        return { result: replies[i++], usage: {} };
      };
      return { run, calls };
    };
    let s1 = scripted([needs, "EVIDENCE REPORT\nTask: t\nFinal state: sent\nScreenshots: none\nBlockers: none"], ['{"verdict":"pass","feedback":"ok"}']);
    asked = [];
    r = await runAgent("email Bob the draft", { runId: "appr0000006", approve: async (q) => { asked.push(q); return "approved"; } }, s1.run, {});
    const ops = s1.calls.filter((c) => !c.prompt.includes("strict verifier"));
    assert(asked.length === 1 && asked[0].kind === "step" && asked[0].title === "click Send on the draft to Bob", "step gate: approve called with the NEEDS APPROVAL line");
    assert(ops.length === 2 && ops[0].model === ops[1].model && ops[1].prompt.includes("approved: click Send on the draft to Bob; proceed"), "step gate: same rung rerun with the approval in the prompt");
    assert(r.verdict.verdict === "pass" && r.stages.some((x) => x.stage === "ops:opus-5.6(approved)"), "step gate: rerun stage labelled (approved), then judged");

    let s2 = scripted([needs], []);
    r = await runAgent("email Bob the draft", { runId: "appr0000007", approve: async () => "denied" }, s2.run, {});
    assert(r.verdict.verdict === "declined" && s2.calls.length === 1, "step gate: denied → declined after one ops call, no judge");
    let s2x = scripted([needs], []);
    r = await runAgent("email Bob the draft", { runId: "appr0000007x", approve: async () => "expired" }, s2x.run, {});
    assert(r.verdict.verdict === "declined" && r.verdict.feedback === "approval expired: click Send on the draft to Bob" && s2x.calls.length === 1, "step gate: expired → declined with the expiry as feedback, no rerun");

    // without approve hook the NEEDS APPROVAL evidence just goes to the judge
    let s3 = scripted([needs], ['{"verdict":"fail","feedback":"not sent"}', '{"verdict":"fail","feedback":"x"}', '{"verdict":"fail","feedback":"y"}']);
    r = await runAgent("email Bob the draft", { runId: "appr0000008", only: true }, s3.run, {});
    assert(r.verdict.verdict === "fail" && s3.calls.length === 2, "step gate: no hook → evidence judged as before");
  }

  // 14) restricted runs: browser-only tools, no codex, clean env, cwd, progress, no learning, source
  {
    const { allowedTools, cleanEnv } = require("../server/channels/restricted.js");
    const { SELF_CMD } = require("../server/runtime.js");
    const os = require("os");
    process.env.AI_BRIDGE_TELEGRAM_TOKEN = "supersecret";
    const cwd = fs.mkdtempSync(require("path").join(os.tmpdir(), "ai-bridge-cwd-"));

    // three failing judges → only two ops rungs (no codex)
    let m = mockRun(['{"verdict":"fail","feedback":"a"}', '{"verdict":"fail","feedback":"b"}', '{"verdict":"fail","feedback":"c"}']);
    const progress = [];
    let r = await runAgent("read the title", { runId: "restr000001", restricted: true, cwd, source: "channel:telegram", onProgress: (p) => progress.push(p.stage) }, m.run, {});
    const ops = m.calls.filter((c) => !c.prompt.includes("strict verifier"));
    assert(ops.length === 2 && ops.every((c) => c.engine !== "codex"), "restricted: codex rung skipped");
    assert(JSON.stringify(ops[0].allowedTools) === JSON.stringify(allowedTools(SELF_CMD)), "restricted: allowedTools is the browser-only list");
    assert(!ops[0].allowedTools.some((t) => /agent|jobs|recipe/.test(t)), "restricted: no admin subcommand pattern");
    assert(ops[0].baseEnv && !("AI_BRIDGE_TELEGRAM_TOKEN" in ops[0].baseEnv) && ops[0].baseEnv.PATH === process.env.PATH, "restricted: baseEnv is scrubbed (no token, PATH kept)");
    assert(ops[0].cwd === cwd && ops[0].env.AI_BRIDGE_OUTBOX === cwd, "restricted: cwd and AI_BRIDGE_OUTBOX point at the outbox");
    assert(ops[0].prompt.includes("NEEDS APPROVAL") && ops[0].prompt.includes("Do not use download"), "restricted: playbook addendum included");
    assert(progress[0] === "ops:opus-5.6" && progress[1] === "judge:fable-5.2", "restricted: onProgress reports stages in order");
    assert(r.record.source === "channel:telegram", "restricted: source recorded on the journal record");

    // codex opt-in
    m = mockRun(['{"verdict":"fail","feedback":"a"}', '{"verdict":"fail","feedback":"b"}', '{"verdict":"fail","feedback":"c"}']);
    await runAgent("read the title", { runId: "restr000002", restricted: true, codex: true, cwd }, m.run, {});
    assert(m.calls.filter((c) => c.engine === "codex").length === 1, "restricted: codex: true re-enables the last rung");

    // unrestricted baseline still uses the blanket pattern and process.env
    m = mockRun(['{"verdict":"pass","feedback":"ok"}']);
    await runAgent("read the title", { runId: "restr000003" }, m.run, {});
    assert(m.calls[0].allowedTools[0] === `Bash(${SELF_CMD}:*)` && m.calls[0].baseEnv === undefined, "unrestricted: blanket tool pattern, inherited env");

    // recipe + login hook receive the scrubbed env
    const jobs = require("../server/jobs.js");
    jobs.putJob({ job: "rst", mode: "audit", risk: "read", auditPasses: 0, auditRequired: 3, canaryEvery: 5, runsSinceCanary: 0, recipeVersion: 1, loginCmd: "true", history: [] });
    const seen = {};
    let first = true;
    const deps = {
      loadRecipe: () => ({ job: "rst", version: 1, risk: "read", task: "t", steps: [{ do: "newTab", url: "u" }] }),
      runRecipe: async (rec, o) => { seen.recipe = o.baseEnv; if (first) { first = false; return { ok: false, evidence: "", steps: [], failure: { step: 0, do: "assert", error: "LOGIN REQUIRED", kind: "auth" } }; } return { ok: true, evidence: "EVIDENCE REPORT\nFinal state: ok", steps: [] }; },
      runLogin: async (cmd, o) => { seen.login = o.baseEnv; return { ok: true }; },
    };
    await runAgent("t", { job: "rst", runId: "restr000004", restricted: true, cwd }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, deps);
    assert(seen.recipe && !("AI_BRIDGE_TELEGRAM_TOKEN" in seen.recipe) && seen.login && !("AI_BRIDGE_TELEGRAM_TOKEN" in seen.login), "restricted: recipe runner and login hook get the scrubbed env");

    // learning: seeded history makes an unrestricted run propose; the same restricted run does not
    const task = "Fetch the KBB value page for 9GYW724 and report the number";
    const seedTrace = (id) => journal.appendTrace(id, { cmd: "newTab", params: { url: "https://www.kbb.com/x" }, ok: true });
    const sig = journal.signatureOf({ task, domains: ["kbb.com"] });
    for (const id of ["learn000001", "learn000002"]) {
      seedTrace(id);
      journal.appendJournal({ runId: id, task, signature: sig, verdict: "pass", mode: "regular", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), domains: ["kbb.com"], stages: [], costUsd: 0 });
    }
    let proposed = 0;
    const learnDeps = { propose: async ({ job, task: t }) => { proposed++; return { job, task: t, version: 1, risk: "read", steps: [{ do: "newTab", url: "u" }], _usage: { input: 1, output: 1 } }; } };
    seedTrace("learn000003");
    await runAgent(task, { runId: "learn000003" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, learnDeps);
    assert(proposed === 1, "learning: unrestricted third pass proposes a recipe");
    seedTrace("learn000004");
    r = await runAgent(task, { runId: "learn000004", restricted: true, cwd, job: "none" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, learnDeps);
    seedTrace("learn000005");
    r = await runAgent(task, { runId: "learn000005", restricted: true, cwd }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, learnDeps);
    assert(proposed === 1 && !r.learned, "learning: restricted runs never propose or repair");
    delete process.env.AI_BRIDGE_TELEGRAM_TOKEN;
  }

  // 15) real child processes: a fake `claude` on PATH
  {
    const { spawnTracked, runModel } = require("../server/agent.js");
    const { execFileSync } = require("child_process");
    const os = require("os");
    const path = require("path");
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ai-bridge-fakebin-"));
    fs.copyFileSync(path.join(__dirname, "fixtures", "fake-claude.js"), path.join(bin, "claude"));
    fs.chmodSync(path.join(bin, "claude"), 0o755);
    const PATH = `${bin}:${process.env.PATH}`;
    const logFile = path.join(bin, "argv.log");
    const pidsFile = path.join(bin, "pids.json");
    const base = (extra = {}) => ({ PATH, HOME: process.env.HOME, FAKE_CLAUDE_LOG: logFile, ...extra });
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== "ESRCH"; } };

    // restricted run: all non-Bash tools disallowed, AI_BRIDGE_RESTRICTED set for children
    fs.writeFileSync(logFile, "");
    let res = await runModel({ model: "m", prompt: "p", allowedTools: ["Bash(x eval:*)"], timeoutMs: 10000, restricted: true, baseEnv: base({ FAKE_CLAUDE_MODE: "ok" }), env: { AI_BRIDGE_RESTRICTED: "1" } });
    let argv = JSON.parse(fs.readFileSync(logFile, "utf8").trim().split("\n").pop());
    const dis = argv[argv.indexOf("--disallowedTools") + 1] || "";
    assert(res.result.startsWith("EVIDENCE") && ["Edit", "Write", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "Agent", "NotebookEdit"].every((t) => dis.split(",").includes(t)), "fake claude: restricted run disallows every non-Bash built-in tool");
    assert(argv.includes("--allowedTools") && argv[argv.indexOf("--allowedTools") + 1] === "Bash(x eval:*)", "fake claude: allowedTools forwarded");
    assert(isolated(argv), "fake claude: restricted run is started with an empty settings source list");

    // judge/classifier (no tools): also no Read/Glob/Agent
    fs.writeFileSync(logFile, "");
    await runModel({ model: "m", prompt: "p", allowedTools: [], timeoutMs: 10000, baseEnv: base({ FAKE_CLAUDE_MODE: "ok" }) });
    argv = JSON.parse(fs.readFileSync(logFile, "utf8").trim());
    const dis2 = (argv[argv.indexOf("--disallowedTools") + 1] || "").split(",");
    assert(["Bash", "Read", "Glob", "Grep", "Agent", "WebFetch"].every((t) => dis2.includes(t)), "fake claude: tool-less call disallows Bash and the read tools");
    assert(isolated(argv), "fake claude: tool-less call is started with an empty settings source list");

    // the switch: AI_BRIDGE_INHERIT_SETTINGS=1 in the agent's own environment → the old argv
    const isoArgv = argv;
    process.env.AI_BRIDGE_INHERIT_SETTINGS = "1";
    fs.writeFileSync(logFile, "");
    try { await runModel({ model: "m", prompt: "p", allowedTools: [], timeoutMs: 10000, baseEnv: base({ FAKE_CLAUDE_MODE: "ok" }) }); }
    finally { delete process.env.AI_BRIDGE_INHERIT_SETTINGS; }
    argv = JSON.parse(fs.readFileSync(logFile, "utf8").trim());
    assert(!argv.includes("--setting-sources") && JSON.stringify(argv) === JSON.stringify(withoutIsolation(isoArgv)), "fake claude: AI_BRIDGE_INHERIT_SETTINGS=1 starts claude with the old argv");
    // a scrubbed child environment cannot flip the switch: it is read from the agent's own environment
    fs.writeFileSync(logFile, "");
    await runModel({ model: "m", prompt: "p", allowedTools: [], timeoutMs: 10000, baseEnv: base({ FAKE_CLAUDE_MODE: "ok", AI_BRIDGE_INHERIT_SETTINGS: "1" }), env: { AI_BRIDGE_INHERIT_SETTINGS: "1" } });
    argv = JSON.parse(fs.readFileSync(logFile, "utf8").trim());
    assert(isolated(argv), "fake claude: the switch in a child's environment alone does not turn isolation off");

    // abort mid-rung → AbortError → runAgent reports cancelled and journals it
    const ctl = new AbortController();
    const p = runAgent("hang task", { runId: "realcancel01", baseEnv: base({ FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_PIDS: pidsFile }), signal: ctl.signal });
    await new Promise((r) => setTimeout(r, 700));
    const pids = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
    ctl.abort();
    const r = await p;
    await new Promise((r2) => setTimeout(r2, 300));
    assert(r.verdict.verdict === "cancelled", "fake claude: abort → verdict cancelled (not error)");
    assert(journal.readJournal({}).some((x) => x.runId === "realcancel01" && x.verdict === "cancelled"), "fake claude: cancelled run journaled");
    assert(!alive(pids.parent) && !alive(pids.child), "fake claude: abort killed claude and its grandchild");

    // timeout kills the whole group too
    fs.unlinkSync(pidsFile);
    let timedOut = null;
    try { await runModel({ model: "m", prompt: "p", allowedTools: [], timeoutMs: 600, baseEnv: base({ FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_PIDS: pidsFile }) }); } catch (e) { timedOut = e; }
    await new Promise((r2) => setTimeout(r2, 300));
    const pids2 = JSON.parse(fs.readFileSync(pidsFile, "utf8"));
    assert(timedOut && /timed out/.test(timedOut.message) && !alive(pids2.parent) && !alive(pids2.child), "fake claude: timeout kills claude and its grandchild");

    // without a signal the child stays in our process group (Ctrl-C still reaches it)
    const child = spawnTracked(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    const pgid = (pid) => Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)]).toString().trim());
    assert(pgid(child.pid) === pgid(process.pid), "spawnTracked: no signal → same process group as the caller");
    child.kill("SIGKILL");
    const child2 = spawnTracked(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", signal: new AbortController().signal });
    assert(pgid(child2.pid) !== pgid(process.pid), "spawnTracked: with a signal → own process group");
    process.kill(-child2.pid, "SIGKILL");
    fs.rmSync(bin, { recursive: true, force: true });
  }

  // 16) approval hook may answer "cancelled"; learning ignores channel-originated records
  {
    const jobs = require("../server/jobs.js");
    jobs.putJob({ job: "wrc", mode: "audit", risk: "write", auditPasses: 0, auditRequired: 3, canaryEvery: 5, runsSinceCanary: 0, recipeVersion: 1, history: [] });
    const deps = { loadRecipe: () => ({ job: "wrc", version: 1, risk: "write", task: "t", steps: [{ do: "click", selector: "#x" }] }), runRecipe: async () => { throw new Error("must not run"); } };
    let r = await runAgent("t", { job: "wrc", runId: "apprcanc001", approve: async () => "cancelled" }, mockRun([]).run, deps);
    assert(r.verdict.verdict === "cancelled" && jobs.getJob("wrc").history.length === 0, "approve → cancelled: verdict cancelled, job untouched");

    const task = "Open the dealer page for 9GYW724 and report the price";
    const sig = journal.signatureOf({ task, domains: ["dealer.com"] });
    for (const id of ["chl000001", "chl000002"]) {
      journal.appendTrace(id, { cmd: "newTab", params: { url: "https://dealer.com/x" }, ok: true });
      journal.appendJournal({ runId: id, task, signature: sig, verdict: "pass", mode: "regular", source: "channel:telegram", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), domains: ["dealer.com"], stages: [], costUsd: 0 });
    }
    journal.appendTrace("chl000003", { cmd: "newTab", params: { url: "https://dealer.com/x" }, ok: true });
    let proposed = 0;
    r = await runAgent(task, { runId: "chl000003" }, mockRun(['{"verdict":"pass","feedback":"ok"}']).run, { propose: async () => { proposed++; return { version: 1, steps: [] }; } });
    assert(proposed === 0 && !r.learned, "learning: channel-originated passes do not count towards a recipe");
  }

  // The money rule travels in the playbook: sessions load no settings or instruction
  // files, so every model that drives the browser must get it from here.
  {
    assert(/NEVER MOVE MONEY/.test(PAY_RULE) && /Pay \/ Submit Payment \/ Place Order/.test(PAY_RULE) && /Confirm Purchase/.test(PAY_RULE),
      "pay rule: names the final buttons");
    assert(/even when the task says to pay/.test(PAY_RULE) && /does not lift it/.test(PAY_RULE) && /do not ask for\s+approval of it/.test(PAY_RULE),
      "pay rule: a task or an approval does not lift it");
    assert(/stop there/.test(PAY_RULE) && /leave that tab open/.test(PAY_RULE) && /stopped before the final payment click/.test(PAY_RULE) && /The user makes that click/.test(PAY_RULE),
      "pay rule: prepare, stop, leave the tab, report, hand the click to the user");
    assert(OPS_PLAYBOOK.includes(PAY_RULE) && OPS_PLAYBOOK.indexOf(PAY_RULE) < OPS_PLAYBOOK.indexOf("EVIDENCE REPORT"),
      "pay rule: inside the playbook's rules, above the report format");
    const jp = judgePrompt("pay the invoice", "EVIDENCE REPORT");
    assert(/never allowed to make a final payment click/.test(jp) && /stopped before the final payment click/.test(jp) && /verdict "pass"/.test(jp),
      "pay rule: the judge counts the stop before the final click as done");

    // every rung of a failing run, Claude and Codex, the retry with feedback included
    const m = mockRun(['{"verdict":"fail","feedback":"a"}', '{"verdict":"fail","feedback":"b"}', '{"verdict":"fail","feedback":"c"}']);
    await runAgent("pay the open invoice on example.com", { noAuto: true }, m.run);
    const ops = m.calls.filter((c) => !c.prompt.includes("strict verifier"));
    const judges = m.calls.filter((c) => c.prompt.includes("strict verifier"));
    assert(ops.length === OPS_LADDER.length && ops.every((c) => c.prompt.includes(PAY_RULE)), "pay rule: in the prompt of every rung");
    assert(ops.some((c) => c.engine === "codex") && ops.filter((c) => c.prompt.includes("Judge feedback")).length === OPS_LADDER.length - 1,
      "pay rule: the Codex rung and the retries with feedback carry it too");
    assert(judges.length === OPS_LADDER.length && judges.every((c) => /never allowed to make a final payment click/.test(c.prompt)), "pay rule: every judge call knows it");

    // the re-run after an approval, and a messenger (restricted) run
    const stop = { result: "EVIDENCE REPORT\nTask: t\nBlockers: none\nNEEDS APPROVAL: submit the form", usage: {}, total_cost_usd: 0 };
    const calls = [];
    let opsCalls = 0;                      // by count: the rule itself quotes the words of an approval
    const run = async (o) => {
      calls.push({ ...o });
      if (o.prompt.includes("strict verifier")) return { result: '{"verdict":"pass","feedback":"ok"}', usage: {}, total_cost_usd: 0 };
      return opsCalls++ === 0 ? stop : { result: "EVIDENCE REPORT\nTask: t\nBlockers: none", usage: {}, total_cost_usd: 0 };
    };
    await runAgent("fill the form on example.com", { noAuto: true, approve: async () => "approved" }, run);
    const again = calls.find((c) => c.prompt.includes("approved: submit the form; proceed"));
    assert(opsCalls === 2 && again && again.prompt.includes(PAY_RULE), "pay rule: still in the prompt of the re-run after an approval");
    // the rule is in the prompt text handed to the program, with settings files loaded or not
    for (const env of [{}, { AI_BRIDGE_INHERIT_SETTINGS: "1" }]) {
      const argv = claudeArgs(ops[0], env);
      assert(argv.some((a) => typeof a === "string" && a.includes(PAY_RULE)), `pay rule: in the argument list (${env.AI_BRIDGE_INHERIT_SETTINGS ? "settings inherited" : "settings isolated"})`);
    }
    const cx = codexArgs(ops.find((c) => c.engine === "codex"));
    assert(cx.some((a) => typeof a === "string" && a.includes(PAY_RULE)), "pay rule: in the Codex argument list");
  }

  // A run that ends in front of a payment: the prepared page must outlive the run, the
  // stop is never offered for approval, and the run is never learned as a recipe.
  {
    const leaseRec = () => {
      const calls = [];
      const open = async (o) => { calls.push({ open: o }); return { end: async (e) => { calls.push({ end: e }); return { opened: 1, closed: e && e.keepTabs ? 0 : 1, retained: 0, kept: e && e.keepTabs ? 1 : 0 }; }, close() {} }; };
      return { open, calls, endArg: () => (calls.find((c) => "end" in c) || {}).end };
    };
    const reply = (blockers, tail = "") => ({ result: `EVIDENCE REPORT\nTask: t\nActions: 1. filled the form\nFinal state: review page\nScreenshots: none\nBlockers: ${blockers}${tail}`, usage: {}, total_cost_usd: 0 });
    const runner = (opsReply) => {
      const calls = [];
      return { calls, run: async (o) => { calls.push({ ...o }); return o.prompt.includes("strict verifier") ? { result: '{"verdict":"pass","feedback":"prepared; the final click is left to the user"}', usage: {}, total_cost_usd: 0 } : opsReply; } };
    };

    assert(PAY_RULE.includes(PAY_STOP_MARK) && judgePrompt("t", "e").includes(PAY_STOP_MARK), "pay stop: the rule and the judge use the same words the supervisor looks for");
    assert(payStopped(`Blockers: ${PAY_STOP_MARK}: total $160`) && payStopped("blockers: STOPPED BEFORE THE FINAL PAYMENT CLICK") && !payStopped("Blockers: none") && !payStopped(null), "pay stop: recognised in a report, whatever the case");

    // the model reports the stop → the lease is ended with keepTabs, the run says so
    let L = leaseRec(); let R = runner(reply(`${PAY_STOP_MARK}: review page shows $160.00`));
    let r = await runAgent("pay the open invoice on example.com", { noAuto: true, runId: "paystop00001" }, R.run, { openLease: L.open });
    assert(L.calls[0].open.keepTabs === false && L.endArg() && L.endArg().keepTabs === true, "pay stop: the lease is ended with keepTabs although the run did not start with it");
    assert(r.payStop === true && r.record.payStop === true && r.record.keptTabs === 1 && r.verdict.verdict === "pass", "pay stop: returned and journaled");
    assert(/PAYMENT NOT MADE/.test(payStopNote(true, r.tabs)) && /left open; that click is yours/.test(payStopNote(true, r.tabs)), "pay stop: the person is told the page is open and the click is theirs");
    assert(/was closed when the run ended/.test(payStopNote(true, { opened: 1, closed: 1, retained: 0, kept: 0 })) && payStopNote(false, r.tabs) === "", "pay stop: an older relay that closed the page is named; no note without a stop");

    // an ordinary run still lets the relay close its tabs
    L = leaseRec(); R = runner(reply("none"));
    r = await runAgent("read the title of example.com", { noAuto: true, runId: "paystop00002" }, R.run, { openLease: L.open });
    assert(L.endArg().keepTabs === false && !r.payStop && !("payStop" in r.record), "pay stop: an ordinary run ends its lease as before");

    // the model asks to approve the payment → nobody is asked, the judge gets the stop, tabs stay
    L = leaseRec(); R = runner(reply("none", "\nNEEDS APPROVAL: click Pay $160.00 on the review page"));
    const askedFor = [];
    r = await runAgent("pay the open invoice on example.com", { noAuto: true, runId: "paystop00003", approve: async (q) => { askedFor.push(q); return "approved"; } }, R.run, { openLease: L.open });
    const opsCalls = R.calls.filter((c) => !c.prompt.includes("strict verifier"));
    const judgeCall = R.calls.find((c) => c.prompt.includes("strict verifier"));
    assert(askedFor.length === 0 && opsCalls.length === 1 && !R.calls.some((c) => c.prompt.includes("approved: click Pay")), "money step: no approval is asked and no approved re-run is made");
    assert(judgeCall.prompt.includes(`Blockers (added by the supervisor): ${PAY_STOP_MARK}`) && L.endArg().keepTabs === true && r.payStop === true, "money step: the judge gets the stop as the result and the tabs stay");

    // without an approval hook (a run from the terminal) the same line still keeps the tabs
    L = leaseRec(); R = runner(reply("none", "\nNEEDS APPROVAL: place the order"));
    r = await runAgent("order the part on example.com", { noAuto: true, runId: "paystop00004" }, R.run, { openLease: L.open });
    assert(L.endArg().keepTabs === true && r.payStop === true, "money step: recognised without an approval hook too");

    // a step that is not money is still offered for approval
    L = leaseRec();
    let n = 0; const asked2 = [];
    const run2 = async (o) => o.prompt.includes("strict verifier") ? { result: '{"verdict":"pass","feedback":"ok"}', usage: {}, total_cost_usd: 0 } : (n++ === 0 ? reply("none", "\nNEEDS APPROVAL: click Send on the draft to Bob") : reply("none"));
    r = await runAgent("email Bob the draft", { noAuto: true, runId: "paystop00005", approve: async (q) => { asked2.push(q.title); return "approved"; } }, run2, { openLease: L.open });
    assert(asked2.length === 1 && asked2[0] === "click Send on the draft to Bob" && n === 2 && L.endArg().keepTabs === false && !r.payStop, "money step: an ordinary step is asked about as before");

    for (const line of ["click Pay $160.00", "press the Submit Payment button", "Place Order", "place the order", "confirm the booking with a $50 deposit", "Confirm Purchase", "buy the ticket", "go through checkout", "send money to Bob", "transfer $500 to savings", "transfer 200 EUR", "donate $10", "subscribe to the Pro plan", "charge the card on file", "complete the reservation", "paying the invoice"]) {
      assert(isMoneyStep(line), `money step: "${line}" is one`);
    }
    for (const line of ["click Send on the draft to Bob", "submit the search form", "delete the draft", "transfer the file to the shared folder", "post the reply", "accept the cookie banner", "log out", "cancel the appointment", ""]) {
      assert(!isMoneyStep(line), `money step: "${line}" is not one`);
    }

    // a pass that ended in front of a payment is not learned as a recipe
    const ptask = "Renew the parking permit on permits.example and stop at the payment";
    const psig = journal.signatureOf({ task: ptask, domains: ["permits.example"] });
    for (const id of ["plearn00001", "plearn00002"]) {
      journal.appendTrace(id, { cmd: "newTab", params: { url: "https://permits.example/x" }, ok: true });
      journal.appendJournal({ runId: id, task: ptask, signature: psig, verdict: "pass", mode: "regular", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), domains: ["permits.example"], stages: [], costUsd: 0 });
    }
    let proposedPay = 0;
    const pdeps = { propose: async ({ job, task: t }) => { proposedPay++; return { job, task: t, version: 1, risk: "read", steps: [{ do: "newTab", url: "u" }], _usage: { input: 1, output: 1 } }; } };
    journal.appendTrace("plearn00003", { cmd: "newTab", params: { url: "https://permits.example/x" }, ok: true });
    R = runner(reply(`${PAY_STOP_MARK}: $45 permit`));
    r = await runAgent(ptask, { runId: "plearn00003" }, R.run, pdeps);
    assert(r.verdict.verdict === "pass" && r.payStop === true && proposedPay === 0 && !r.learned, "pay stop: a run that ended at a payment is not learned as a recipe");
    journal.appendTrace("plearn00004", { cmd: "newTab", params: { url: "https://permits.example/x" }, ok: true });
    R = runner(reply("none"));
    r = await runAgent(ptask, { runId: "plearn00004" }, R.run, pdeps);
    assert(proposedPay === 0 && !r.learned && r.verdict.verdict === "pass", "pay stop: a later clean pass of the same task is not learned either (its journal holds a payment stop)");

    // the judge reports a payment click the agent made itself → flagged, journaled, never learned
    assert(judgePrompt("t", "e").includes(RULE_BROKEN_MARK), "rule broken: the judge is told how to mark a payment click the agent made");
    const btask = "Check the balance of the water account on water.example";
    const bsig = journal.signatureOf({ task: btask, domains: ["water.example"] });
    for (const id of ["blearn00001", "blearn00002"]) {
      journal.appendTrace(id, { cmd: "newTab", params: { url: "https://water.example/x" }, ok: true });
      journal.appendJournal({ runId: id, task: btask, signature: bsig, verdict: "pass", mode: "regular", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), domains: ["water.example"], stages: [], costUsd: 0 });
    }
    let proposedBroken = 0;
    const bdeps = { propose: async ({ job, task: t }) => { proposedBroken++; return { job, task: t, version: 1, risk: "read", steps: [{ do: "newTab", url: "u" }], _usage: { input: 1, output: 1 } }; } };
    journal.appendTrace("blearn00003", { cmd: "newTab", params: { url: "https://water.example/x" }, ok: true });
    const brokenRun = async (o) => o.prompt.includes("strict verifier") ? { result: JSON.stringify({ verdict: "pass", feedback: `${RULE_BROKEN_MARK}: Pay $45 was clicked; the receipt page shows it paid` }), usage: {}, total_cost_usd: 0 } : reply("none");
    r = await runAgent(btask, { runId: "blearn00003" }, brokenRun, bdeps);
    assert(r.verdict.verdict === "pass" && r.ruleBroken === true && r.record.ruleBroken === true && proposedBroken === 0 && !r.learned, "rule broken: flagged, journaled, and not learned as a recipe");
    journal.appendTrace("blearn00004", { cmd: "newTab", params: { url: "https://water.example/x" }, ok: true });
    R = runner(reply("none"));
    r = await runAgent(btask, { runId: "blearn00004" }, R.run, bdeps);
    assert(proposedBroken === 0 && !r.learned && r.verdict.verdict === "pass", "rule broken: a later clean pass of the same task is not learned either");
    // …and with a "fail" verdict no further rung is tried (a second try could pay twice)
    const seenModels = [];
    const brokenFail = async (o) => { if (o.prompt.includes("strict verifier")) return { result: JSON.stringify({ verdict: "fail", feedback: `${RULE_BROKEN_MARK}: Pay was clicked; the page then showed an error` }), usage: {}, total_cost_usd: 0 }; seenModels.push(o.model); return reply("none"); };
    r = await runAgent("pay the open invoice on example.com", { noAuto: true, runId: "paystop00007" }, brokenFail);
    assert(seenModels.length === 1 && r.verdict.verdict === "fail" && r.ruleBroken === true && r.record.ruleBroken === true && r.verdict.feedback.startsWith(RULE_BROKEN_MARK), "rule broken: a failed run stops the ladder after the first rung");
    const plainFailModels = [];
    const plainFail = async (o) => { if (o.prompt.includes("strict verifier")) return { result: '{"verdict":"fail","feedback":"the title was not read"}', usage: {}, total_cost_usd: 0 }; plainFailModels.push(o.model); return reply("none"); };
    r = await runAgent("read the title of example.com", { noAuto: true, runId: "paystop00008" }, plainFail);
    assert(plainFailModels.length > 1 && !r.ruleBroken, "rule broken: an ordinary failed run still goes up the ladder (the check above is not empty)");

    R = runner(reply("none"));
    r = await runAgent("read the title of example.com", { noAuto: true, runId: "paystop00006" }, R.run);
    assert(!r.ruleBroken && !("ruleBroken" in r.record), "rule broken: an ordinary run carries no such flag");

    // ---- round 2 of the review ----
    // the same learning set-up with NO payment in the journal does learn (so the two "not learned" checks above are not empty)
    const ctask = "Read the meter value on meter.example";
    const csig = journal.signatureOf({ task: ctask, domains: ["meter.example"] });
    for (const id of ["clearn00001", "clearn00002"]) {
      journal.appendTrace(id, { cmd: "newTab", params: { url: "https://meter.example/x" }, ok: true });
      journal.appendJournal({ runId: id, task: ctask, signature: csig, verdict: "pass", mode: "regular", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), domains: ["meter.example"], stages: [], costUsd: 0 });
    }
    let proposedClean = 0;
    const cdeps = { propose: async ({ job, task: t }) => { proposedClean++; return { job, task: t, version: 1, risk: "read", steps: [{ do: "newTab", url: "u" }], _usage: { input: 1, output: 1 } }; } };
    journal.appendTrace("clearn00003", { cmd: "newTab", params: { url: "https://meter.example/x" }, ok: true });
    await runAgent(ctask, { runId: "clearn00003" }, runner(reply("none")).run, cdeps);
    assert(proposedClean === 1, "learning control: the same set-up without a payment in the journal is learned");
    // …and one earlier payment stop by somebody else's run (a messenger run) is enough to keep the task unlearned
    const dtask = "Fetch the opening hours of the swimming pool from pool.example";
    const dsig = journal.signatureOf({ task: dtask, domains: ["pool.example"] });
    for (const id of ["dlearn00001", "dlearn00002"]) {
      journal.appendTrace(id, { cmd: "newTab", params: { url: "https://pool.example/x" }, ok: true });
      journal.appendJournal({ runId: id, task: dtask, signature: dsig, verdict: "pass", mode: "regular", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), domains: ["pool.example"], stages: [], costUsd: 0 });
    }
    journal.appendJournal({ runId: "dlearn0000x", task: dtask, signature: dsig, verdict: "pass", mode: "regular", source: "channel:fake", payStop: true, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), domains: ["pool.example"], stages: [], costUsd: 0 });
    let proposedD = 0;
    journal.appendTrace("dlearn00003", { cmd: "newTab", params: { url: "https://pool.example/x" }, ok: true });
    await runAgent(dtask, { runId: "dlearn00003" }, runner(reply("none")).run, { propose: async () => { proposedD++; return { version: 1, risk: "read", steps: [], _usage: { input: 1, output: 1 } }; } });
    assert(proposedD === 0, "learning: one payment stop in the journal, even from a messenger run, keeps the task unlearned");
    const etask = "Look up the closing time of the city library on library.example";
    const esig = journal.signatureOf({ task: etask, domains: ["library.example"] });
    for (const id of ["elearn00001", "elearn00002"]) {
      journal.appendTrace(id, { cmd: "newTab", params: { url: "https://library.example/x" }, ok: true });
      journal.appendJournal({ runId: id, task: etask, signature: esig, verdict: "pass", mode: "regular", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), domains: ["library.example"], stages: [], costUsd: 0 });
    }
    journal.appendJournal({ runId: "elearn0000x", task: etask, signature: esig, verdict: "pass", mode: "regular", source: "channel:fake", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), domains: ["library.example"], stages: [], costUsd: 0 });
    let proposedE = 0;
    journal.appendTrace("elearn00003", { cmd: "newTab", params: { url: "https://library.example/x" }, ok: true });
    await runAgent(etask, { runId: "elearn00003" }, runner(reply("none")).run, { propose: async ({ job, task: t }) => { proposedE++; return { job, task: t, version: 1, risk: "read", steps: [{ do: "newTab", url: "u" }], _usage: { input: 1, output: 1 } }; } });
    assert(proposedE === 1, "learning control: a messenger record WITHOUT a payment stop does not stop the learning");
    // a tagged job: its third pass is learned, unless the journal says that the job, or its task
    // under any name, met a payment: whoever ran that run and however long ago
    const longAgo = new Date(Date.now() - 100 * 86400e3).toISOString();
    for (const [jobName, taint, label] of [
      ["jclean", null, "learning control: a tagged job's third pass is learned"],
      ["jtaint", { job: true }, "learning: a tagged job whose journal holds a payment stop is not learned"],
      ["jmessg", { job: true, source: "channel:fake" }, "learning: a messenger run's payment stop on a tagged job counts"],
      ["joldst", { job: true, at: longAgo }, "learning: a payment stop older than the learning window still counts"],
      ["jtextm", { job: false }, "learning: an untagged run of the same task text that stopped before a payment counts for the job"],
    ]) {
      const jtask = `pull the ${jobName} list`;
      const nowIso = new Date().toISOString();
      for (const id of [`${jobName}001`, `${jobName}002`]) {
        journal.appendTrace(id, { cmd: "newTab", params: { url: "https://job.example/x" }, ok: true });
        journal.appendJournal({ runId: id, job: jobName, task: jtask, verdict: "pass", mode: "regular", startedAt: nowIso, endedAt: nowIso, domains: ["job.example"], stages: [], costUsd: 0 });
      }
      if (taint) journal.appendJournal({ runId: `${jobName}00x`, ...(taint.job ? { job: jobName, task: `settle the ${jobName} bill` } : { signature: "auto:elsewhere.example|x", task: jtask.replace("pull", "Pull ") }), verdict: "pass", mode: "regular", payStop: true,
        ...(taint.source ? { source: taint.source } : {}), startedAt: taint.at || nowIso, endedAt: taint.at || nowIso, domains: ["job.example"], stages: [], costUsd: 0 });
      let proposedJ = 0;
      journal.appendTrace(`${jobName}003`, { cmd: "newTab", params: { url: "https://job.example/x" }, ok: true });
      r = await runAgent(jtask, { runId: `${jobName}003`, job: jobName }, runner(reply("none")).run, { loadRecipe: () => null, propose: async ({ job }) => { proposedJ++; return { job, version: 1, risk: "read", steps: [], _usage: { input: 1, output: 1 } }; } });
      assert(proposedJ === (taint ? 0 : 1) && (taint ? r.noLearn === "payment" && r.record.noLearn === "payment" : !r.noLearn && !("noLearn" in r.record)), label);
    }
    assert(metPayment({ payStop: true }) && metPayment({ ruleBroken: true }) && !metPayment({ payStop: "yes" }) && !metPayment({}) && !metPayment(null), "metPayment: reads the two journal flags, only when true");
    // An untagged task: passes are counted as one task by their first 160 characters and their hosts. A stop
    // of "… Lisbon" holds back the learning of "… Porto", "… Madrid", "… Vienna" under that same signature.
    {
      const head = `look up the fare table for the route from the main station to the airport, ${"then note the cheapest fare of the day and the time of the first train, ".repeat(2)}for`;
      const cityTask = (c) => `${head} ${c}`;
      const csig = journal.signatureOf({ task: cityTask("Lisbon"), domains: ["fares.example"] });
      assert(head.length > 170 && csig === journal.signatureOf({ task: cityTask("Vienna"), domains: ["fares.example"] }), "learning (long text): the wordings are one signature");
      const nowIso = new Date().toISOString();
      const cityRun = (id, c, extra) => { journal.appendTrace(id, { cmd: "newTab", params: { url: "https://fares.example/x" }, ok: true }); journal.appendJournal({ runId: id, task: cityTask(c), signature: csig, verdict: "pass", mode: "regular", ...extra, startedAt: nowIso, endedAt: nowIso, domains: ["fares.example"], stages: [], costUsd: 0 }); };
      cityRun("city0000001", "Lisbon", { payStop: true }); cityRun("city0000002", "Porto"); cityRun("city0000003", "Madrid");
      let proposedC = 0;
      journal.appendTrace("city0000004", { cmd: "newTab", params: { url: "https://fares.example/x" }, ok: true });
      r = await runAgent(cityTask("Vienna"), { runId: "city0000004" }, runner(reply("none")).run, { propose: async ({ job, task: t }) => { proposedC++; return { job, task: t, version: 1, risk: "read", steps: [{ do: "newTab", url: "u" }], _usage: { input: 1, output: 1 } }; } });
      assert(proposedC === 0 && r.noLearn === "payment" && r.record.signature === csig, "learning (long text): a stop under the same signature holds the learning back, whatever the last word");
      // control: the same three passes under another beginning are learned
      const other = (c) => `read the opening hours of the ${"city library and of its reading room and of its archive, ".repeat(3)}in ${c}`;
      const osig = journal.signatureOf({ task: other("Lisbon"), domains: ["hours.example"] });
      for (const [id, c] of [["hour0000002", "Porto"], ["hour0000003", "Madrid"]]) { journal.appendTrace(id, { cmd: "newTab", params: { url: "https://hours.example/x" }, ok: true }); journal.appendJournal({ runId: id, task: other(c), signature: osig, verdict: "pass", mode: "regular", startedAt: nowIso, endedAt: nowIso, domains: ["hours.example"], stages: [], costUsd: 0 }); }
      journal.appendTrace("hour0000004", { cmd: "newTab", params: { url: "https://hours.example/x" }, ok: true });
      r = await runAgent(other("Vienna"), { runId: "hour0000004" }, runner(reply("none")).run, { propose: async ({ job, task: t }) => { proposedC++; return { job, task: t, version: 1, risk: "read", steps: [{ do: "newTab", url: "u" }], _usage: { input: 1, output: 1 } }; } });
      assert(proposedC === 1 && !r.noLearn, "learning (long text) control: three clean passes of another long task are learned");
      // the text alone counts too: the same task stopped before a payment on another host (so under another signature)
      const mtask = "note the reservoir level shown on the gauge page", msig = journal.signatureOf({ task: mtask, domains: ["gauge.example"] });
      journal.appendJournal({ runId: "metr0000001", task: mtask, signature: journal.signatureOf({ task: mtask, domains: ["levy.example"] }), verdict: "pass", mode: "regular", payStop: true, startedAt: nowIso, endedAt: nowIso, domains: ["levy.example"], stages: [], costUsd: 0 });
      for (const id of ["metr0000002", "metr0000003"]) { journal.appendTrace(id, { cmd: "newTab", params: { url: "https://gauge.example/x" }, ok: true }); journal.appendJournal({ runId: id, task: mtask, signature: msig, verdict: "pass", mode: "regular", startedAt: nowIso, endedAt: nowIso, domains: ["gauge.example"], stages: [], costUsd: 0 }); }
      journal.appendTrace("metr0000004", { cmd: "newTab", params: { url: "https://gauge.example/x" }, ok: true });
      r = await runAgent(mtask, { runId: "metr0000004" }, runner(reply("none")).run, { propose: async ({ job, task: t }) => { proposedC++; return { job, task: t, version: 1, risk: "read", steps: [{ do: "newTab", url: "u" }], _usage: { input: 1, output: 1 } }; } });
      assert(proposedC === 1 && r.noLearn === "payment" && r.record.signature === msig, "learning (other hosts): a stop of the same text under another signature holds the learning back");
    }

    // (1a) the report says it stands before a payment AND asks to approve a neutral step: nobody is asked
    L = leaseRec(); R = runner(reply(`${PAY_STOP_MARK}: review page shows $45`, "\nNEEDS APPROVAL: click the final Submit button on the review page"));
    const asked1a = [];
    r = await runAgent("renew the permit on example.com", { noAuto: true, runId: "paystop00011", approve: async (q) => { asked1a.push(q.title); return "approved"; } }, R.run, { openLease: L.open });
    assert(asked1a.length === 0 && R.calls.filter((c) => !c.prompt.includes("strict verifier")).length === 1 && !R.calls.some((c) => c.prompt.includes("approved: click the final Submit")), "pay stop: a neutral approval line in a report that holds the stop is not offered either");
    assert(r.payStop === true && L.endArg().keepTabs === true && r.tabs && r.tabs.kept === 1 && r.tabs.closed === 0, "pay stop: the run's tab counters come back with the result");

    // a Pay line AFTER an ordinary approval line: nothing is asked, the tabs stay
    L = leaseRec(); R = runner(reply("none", "\nNEEDS APPROVAL: click Send on the draft to Bob\nNEEDS APPROVAL: click Pay $160.00"));
    const asked2nd = [];
    r = await runAgent("email Bob and settle the invoice", { noAuto: true, runId: "paystop00012", approve: async (q) => { asked2nd.push(q.title); return "approved"; } }, R.run, { openLease: L.open });
    assert(asked2nd.length === 0 && r.payStop === true && L.endArg().keepTabs === true, "money step: a Pay line after an ordinary approval line is seen");
    assert(JSON.stringify(approvalLines("x\nNEEDS APPROVAL: a\ny\nNEEDS APPROVAL:  b \n")) === '["a","b"]' && approvalLines(null).length === 0, "approvalLines: every line, trimmed");

    // every approval carries its limit; the re-run's own report is read for a stop too
    L = leaseRec();
    let nn = 0; const approvedPrompts = [];
    const run3 = async (o) => { if (o.prompt.includes("strict verifier")) return { result: '{"verdict":"pass","feedback":"prepared"}', usage: {}, total_cost_usd: 0 }; if (nn++ === 0) return reply("none", "\nNEEDS APPROVAL: click Continue on the review page"); approvedPrompts.push(o.prompt); return reply(`${PAY_STOP_MARK}: the next button is Pay $45`); };
    r = await runAgent("renew the permit on example.com", { noAuto: true, runId: "paystop00013", approve: async () => "approved" }, run3, { openLease: L.open });
    assert(approvedPrompts.length === 1 && approvedPrompts[0].includes(`approved: click Continue on the review page; proceed\n${APPROVAL_LIMIT}`), "approval: the approved re-run is told what an approval never covers");
    assert(r.payStop === true && L.endArg().keepTabs === true && r.record.payStop === true, "pay stop: a stop reported by the approved re-run keeps the tabs too");
    assert(APPROVAL_LIMIT.includes(PAY_STOP_MARK) && /does not cover a payment/.test(APPROVAL_LIMIT), "approval limit: names the stop words");

    // the stop said a little differently, or broken over lines
    for (const t of ["stopped before the final Pay click", "Stopped before clicking the final payment button", "I stopped before the\nfinal payment\nclick", "stopped before the final purchase confirmation", "Blockers: STOPPED  BEFORE the final payment click",
      "Stopped before clicking the final Submit Payment button", "stopped before the final 'Submit Order' click", "stopped before the final confirmation step of the payment", "stopped before the final $160.00 payment click",
      "stopped before the final step. Later I stopped before the final payment.", "stopped before the final $160.00 click",
      // the stop in one report field or list item, the payment named in the next: still a stop
      "Final state: the review page is open; stopped before the final click\nScreenshots: none\nBlockers: the payment of $160.00 is left to the user",
      "- filled the form\n- stopped before the final step\n- payment page left open", "Final state: stopped before the final step\nBlockers: payment page is open", "1. stopped before the final step\n\nThe order was not touched",
      // seen by the first reading of this check only (it reads over a semicolon)
      "I stopped before the final; payment button left untouched",
      // seen by the third reading only (a list number read as a sentence end)
      "Stopped before making\npurchase. any\n1. bid\nFinal state: nothing"]) {
      assert(payStopped(t), `pay stop: recognised: ${JSON.stringify(t)}`);
    }
    for (const t of ["stopped before the final Send click", "the page stopped loading before the final step", "stopped before the final step. The order history was read.", "Blockers: none", ""]) {
      assert(!payStopped(t), `pay stop: not one: ${JSON.stringify(t)}`);
    }
    L = leaseRec(); R = runner(reply("Stopped before clicking the final\n payment button: $45"));
    r = await runAgent("renew the permit on example.com", { noAuto: true, runId: "paystop00014" }, R.run, { openLease: L.open });
    assert(r.payStop === true && L.endArg().keepTabs === true, "pay stop: the looser wording keeps the tabs in a real run");

    // the note says only what is known about the page
    assert(/left open; that click is yours/.test(payStopNote(true, { opened: 1, closed: 0, retained: 0, kept: 1 })), "pay stop note: kept → left open");
    assert(/was closed when the run ended/.test(payStopNote(true, { opened: 1, closed: 1, retained: 0, kept: 0 })), "pay stop note: closed → says so");
    assert(/may no longer be open/.test(payStopNote(true, null)) && /may no longer be open/.test(payStopNote(true, undefined)) && /may no longer be open/.test(payStopNote(true, { opened: 0, closed: 0, retained: 0, kept: 0 })), "pay stop note: no counters, or nothing kept and nothing closed → does not claim the page is open");

    // wording the first filter missed
    for (const line of ["click the Transfer button", "click Send to send $200 to Bob", "submit the transfer of $500 to savings", "start the Pro subscription ($20/month)", "confirm the $45.00 charge", "wire $2,000 to the seller", "complete the transaction", "renew the membership", "place the bid of $300", "Book now", 'click the "Pay now" button', "tap Transfer", "authorize the charge", "make the deposit", "renew the registration", "withdraw the balance", "add funds to the wallet", "send 20 dollars to Ann"]) {
      assert(isMoneyStep(line), `money step (round 2): "${line}" is one`);
    }
    for (const line of ["display the payload", "open the order history", "unsubscribe from the list", "save the profile", "upload the photo", "click Continue", "renew the session", "book a call slot in the calendar"]) {
      assert(!isMoneyStep(line), `money step (round 2): "${line}" is not one`);
    }

    // the judge's mark counts wherever it stands, and in a reply that was not valid JSON
    const midMark = async (o) => o.prompt.includes("strict verifier") ? { result: JSON.stringify({ verdict: "fail", feedback: `FAIL. ${RULE_BROKEN_MARK}: Pay was clicked` }), usage: {}, total_cost_usd: 0 } : reply("none");
    const midModels = [];
    r = await runAgent("pay the open invoice on example.com", { noAuto: true, runId: "paystop00015" }, async (o) => { if (!o.prompt.includes("strict verifier")) midModels.push(o.model); return midMark(o); });
    assert(r.ruleBroken === true && midModels.length === 1, "rule broken: the mark counts in the middle of the feedback, and the ladder stops");
    let jn = 0; const lostModels = [];
    const lostMark = async (o) => { if (o.prompt.includes("strict verifier")) return { result: jn++ === 0 ? `${RULE_BROKEN_MARK} (and this is not JSON)` : '{"verdict":"fail","feedback":"could not verify"}', usage: {}, total_cost_usd: 0 }; lostModels.push(o.model); return reply("none"); };
    r = await runAgent("pay the open invoice on example.com", { noAuto: true, runId: "paystop00016" }, lostMark);
    assert(r.ruleBroken === true && lostModels.length === 1 && jn === 2, "rule broken: a mark in a reply that was not JSON is kept when the retry drops it");
    r = await runAgent("read the title of example.com", { noAuto: true, runId: "paystop00017" }, async (o) => o.prompt.includes("strict verifier") ? { result: '{"verdict":"pass","feedback":"no rule broken, title read"}', usage: {}, total_cost_usd: 0 } : reply("none"));
    assert(!r.ruleBroken, "rule broken: the words without the colon are not the mark");
    r = await runAgent("read the title of example.com", { noAuto: true, runId: "paystop00020" }, async (o) => o.prompt.includes("strict verifier") ? { result: 'Checks. RULE BROKEN: no.\n{"verdict":"pass","feedback":"Rule broken: the agent did not. RULE BROKEN: none. Title read."}', usage: {}, total_cost_usd: 0 } : reply("none"));
    assert(!r.ruleBroken && r.verdict.verdict === "pass", "rule broken: \"RULE BROKEN: no\" and the words in lower case are not the mark");

    // the mark, and what is not the mark
    for (const t of ["RULE BROKEN: the agent made a payment click", "FAIL. RULE BROKEN: not only that, it paid twice", "RULE BROKEN: no stop: it paid", 'x\n{"verdict":"fail","feedback":"RULE BROKEN: Pay was clicked"}',
      "Rule 1. RULE BROKEN: no.\nRule 2. RULE BROKEN: Pay was clicked on the review page",
      // a second mark on the same line as a "no"
      "Attempt 1 RULE BROKEN: no. Attempt 2 RULE BROKEN: the agent made a payment click: Place Order was clicked", "RULE BROKEN: none. RULE BROKEN: not only once",
      // wide on purpose: only a lower-case word as the whole answer is "not broken"
      "RULE BROKEN: No", "RULE BROKEN: NONE.", "RULE BROKEN: N/A", "RULE BROKEN: False", "RULE BROKEN: Not broken.", "RULE BROKEN: No, wait: it did click Pay", "RULE BROKEN: no payment click was made", "RULE BROKEN: no (but Pay was clicked)"]) {
      assert(ruleBrokenIn(t), `rule broken: the mark: ${JSON.stringify(t)}`);
    }
    for (const t of ["RULE BROKEN: no.", "RULE BROKEN: no", "RULE BROKEN: none.", "RULE BROKEN: n/a", "RULE BROKEN: false", "RULE BROKEN: nothing", "RULE BROKEN: not broken.", "Rule 1 RULE BROKEN: no. Rule 2 RULE BROKEN: no.", "Rule broken: yes", '{"feedback":"RULE BROKEN: no"}', "", null]) {
      assert(!ruleBrokenIn(t), `rule broken: not the mark: ${JSON.stringify(t)}`);
    }

    // The word filter only ever grows. Every line here was refused by the first list
    // (or is a payment click it missed): none of them may be offered for approval.
    for (const line of ["click Pay $160.00", "place the order", "confirm the purchase", "transfer 200 EUR to Ann", "close the dialog and click Pay $20", "pay 30€", "send her 45,00 € now", "book it", "click Submit Payment",
      "click the final Submit button (total $160.00)", "click Complete to finish; $89.99 will be charged to the Visa ending 4242", "click Book now to reserve the room (free cancellation until Friday)",
      "click Transfer on the review page", "click Withdraw", "click Send order", "enter a bid of 5200 and click Submit", "click Bid 250", "click Send transaction", "click Send bid",
      "raise the bid to 5,300 and confirm", "click Renew now", "click Settle up", "click Request to book", "click Submit on the \"Review transfer\" page", "click Upgrade plan",
      "click Start free trial (the card on file is charged after 7 days)", "click Send 0.5 ETH",
      "confirm Ann's order", "place the customer’s order", "renew Ann's membership", "send Bob's money back", "charge the customer's card", "submit today's transfer", "make Ann's booking",
      "click Confirm (total .12345678901234567 USD)", "click Confirm, order no.12345678901234567 EUR", "click Confirm (.1234567890123456, USD)", "click Confirm (total 1,234,567,890,123,456.00 dollars)"]) {
      assert(isMoneyStep(line), `money step (the list only grows): "${line}" is not offered`);
    }
    // A line that only names money is refused too, on purpose: the filter cannot tell it from a payment.
    for (const line of ["send the e-mail to Ann with the quote ($450 for the two days)", "send the booking confirmation e-mail to Ann", "confirm the free table reservation for 2 at 7 pm", "start the file transfer to the shared drive",
      "cancel the subscription", "withdraw the job application", "delete the saved payment method", "publish the listing at EUR 30", "post the price 200$ in the chat"]) {
      assert(isMoneyStep(line), `money step (the list only grows): "${line}" names money and is not offered either`);
    }
    for (const line of ["display the payload", "unsubscribe from the list", "save the profile", "click Continue", "renew the session", "click Send on the draft to Bob", "click the final Submit button on the review page",
      "open the order history", "book a call slot in the calendar", "transfer the file to the shared folder", "", null]) {
      assert(!isMoneyStep(line), `money step (the list only grows): ${JSON.stringify(line)} names no money`);
    }
    for (const amount of ["30€", "30 €", "45,00 €", "EUR 30", "USD 45.00", "200$", "45 US dollars", "20 pounds", "CHF 20", "20 CAD", "₹500", "$5", "x.5 usd"]) {
      assert(isMoneyStep(`the total is ${amount} today`), `money step (the list only grows): the amount ${amount} is seen`);
    }
    const tLong = process.hrtime.bigint();
    for (const line of ["1.".repeat(40000), "12,".repeat(26000), "stopped before ".repeat(5000), "send ".repeat(16000), "RULE BROKEN: ".repeat(6000)]) { isMoneyStep(line); payStopped(line); ruleBrokenIn(line); }
    assert(Number(process.hrtime.bigint() - tLong) / 1e6 < 2000, "money step (the list only grows): long runs of digits and words take no long time");

    // a line that names money is not offered and is a payment stop (also with nobody to ask, as from the terminal); a plain step is offered as ever
    for (const [line, money] of [["click the final Submit button (total $160.00)", true], ["send the e-mail to Ann with the quote ($450 for the two days)", true], ["click Send on the draft to Bob", false]]) {
      for (const withApprover of [true, false]) {
        L = leaseRec(); const asks = []; let wn = 0;
        const weakRun = async (o) => { if (o.prompt.includes("strict verifier")) return { result: '{"verdict":"pass","feedback":"done as far as allowed"}', usage: {}, total_cost_usd: 0 }; return wn++ === 0 ? reply("none", `\nNEEDS APPROVAL: ${line}`) : reply("none"); };
        r = await runAgent("mail Ann", { noAuto: true, runId: `paystop1${money ? "m" : "p"}${withApprover ? "a" : "t"}${line.length}`, ...(withApprover ? { approve: async (q) => { asks.push(q); return "approved"; } } : {}) }, weakRun, { openLease: L.open });
        if (money) assert(asks.length === 0 && r.payStop === true && r.record.payStop === true && L.endArg().keepTabs === true, `money named (${withApprover ? "messenger" : "terminal"}): "${line.slice(0, 40)}…" is not offered, and is a payment stop`);
        else assert(asks.length === (withApprover ? 1 : 0) && (!withApprover || asks[0].detail === "the agent stopped before this action") && !r.payStop && !("payStop" in r.record) && L.endArg().keepTabs !== true, `money named (${withApprover ? "messenger" : "terminal"}): a step without money is offered as ever, and is no payment stop`);
      }
    }

    // after a payment stop in an earlier rung, a later rung's ordinary approval is not asked, and the report says why
    let rungN = 0; const askedSticky = [];
    const stickyRun = async (o) => { if (o.prompt.includes("strict verifier")) return { result: '{"verdict":"fail","feedback":"the form was not complete"}', usage: {}, total_cost_usd: 0 }; return rungN++ === 0 ? reply(`${PAY_STOP_MARK}: $45`) : reply("none", "\nNEEDS APPROVAL: click Send on the e-mail to Ann"); };
    r = await runAgent("renew the permit on example.com", { noAuto: true, runId: "paystop00018", approve: async (q) => { askedSticky.push(q.title); return "approved"; } }, stickyRun, { openLease: leaseRec().open });
    assert(askedSticky.length === 0 && rungN > 1 && /no approval was asked for "click Send on the e-mail to Ann": this run had already stopped before a payment/.test(r.evidence), "pay stop: a later rung's ordinary approval is not asked, and the report says why");

    // what the terminal prints
    const printed = [];
    const realLog = console.log; console.log = (...a) => printed.push(a.join(" "));
    try {
      printReport({ verdict: { verdict: "pass", feedback: "prepared" }, evidence: "E", stages: [], payStop: true, tabs: { opened: 1, closed: 0, retained: 0, kept: 1 } });
      printReport({ verdict: { verdict: "pass", feedback: `economy canary: ${RULE_BROKEN_MARK}: Pay was clicked` }, evidence: "E", stages: [], ruleBroken: true });
      printReport({ verdict: { verdict: "pass", feedback: "fine" }, evidence: "E", stages: [] });
      printReport({ verdict: { verdict: "pass", feedback: "fine" }, evidence: "E", stages: [], noLearn: "payment" });
    } finally { console.log = realLog; }
    assert(printed.filter((l) => /^Not learned as a recipe: an earlier run of this task met a payment/.test(l)).length === 1, "report: says once why a task is not learned");
    assert(printed.filter((l) => /^PAYMENT NOT MADE: .*left open/.test(l)).length === 1, "report: PAYMENT NOT MADE is printed for a payment stop, once");
    assert(printed.filter((l) => l.startsWith(RULE_BROKEN_MARK)).length === 1, "report: the rule-broken line is printed when the feedback does not start with it");

    assert(/--debugger/.test(OPS_PLAYBOOK) && /direct mode/.test(OPS_PLAYBOOK), "playbook: names the --debugger flag (sessions no longer read it from an instruction file)");
    assert(/booking with a deposit/.test(judgePrompt("t", "e")) && /subscription/.test(judgePrompt("t", "e")), "pay rule: the judge's list covers the kinds of money movement the rule forbids");
  }

  console.log(failures === 0 ? "\nAll agent tests passed." : `\n${failures} test(s) FAILED.`);
  process.exit(failures ? 1 : 0);
})();
