// Governance tests: physical evidence gate evaluation, quota policy enforcement and terminal block behavior.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateEvidenceGate, evaluateQuota, isTerminalBlock } from "../kernel/governance.ts";
import { decide } from "../kernel/decide.ts";
import { empty, evolve, rows, type Fact, type View } from "../kernel/evolve.ts";

test("evaluateEvidenceGate checks snapshot hash and verification status", () => {
  assert.equal(evaluateEvidenceGate().allowed, true);
  assert.equal(evaluateEvidenceGate({ verified: true }).allowed, true);
  assert.equal(evaluateEvidenceGate({ verified: false }).allowed, false);

  assert.equal(evaluateEvidenceGate({ hash: "abc123", expectedHash: "abc123" }).allowed, true);
  const mismatch = evaluateEvidenceGate({ hash: "abc123", expectedHash: "xyz999" });
  assert.equal(mismatch.allowed, false);
  assert.match(mismatch.reason!, /快照哈希不一致/);
});

test("evaluateQuota enforces maxAttempts and duration circuit breaker", () => {
  // 1. Default attempts
  assert.equal(evaluateQuota({ attempts: 3 }).allowed, true);
  assert.equal(evaluateQuota({ attempts: 10 }).allowed, false);

  // 2. Custom quota maxAttempts
  const customPolicy = { maxAttempts: 3 };
  assert.equal(evaluateQuota({ attempts: 2 }, customPolicy).allowed, true);
  const exceeded = evaluateQuota({ attempts: 3 }, customPolicy);
  assert.equal(exceeded.allowed, false);
  assert.equal(exceeded.terminal, true);
  assert.match(exceeded.reason!, /触发配额上限熔断/);

  // 3. Duration ceiling
  const durationPolicy = { maxDurationMs: 60_000 };
  const now = 1_700_000_100_000;
  const claimedAt = new Date(now - 70_000).toISOString();
  const timeout = evaluateQuota({ attempts: 1, claimed_at: claimedAt }, durationPolicy, now);
  assert.equal(timeout.allowed, false);
  assert.equal(timeout.terminal, true);
  assert.match(timeout.reason!, /超时熔断/);
});

test("isTerminalBlock detects physical gate failures and terminal outcomes", () => {
  assert.equal(isTerminalBlock({ outcome: "blocked" }), true);
  assert.equal(isTerminalBlock({ error: "物理门禁未通过：缺少硬件快照" }), true);
  assert.equal(isTerminalBlock({ error: "无真机环境，无法进行 TouchBar 调试" }), true);
  assert.equal(isTerminalBlock({ error: "网络超时" }), false);
});

test("decide treats physical gate failure as terminal, stopping immediately without retrying", () => {
  const environment = { secret: "test-secret", publicUrl: "http://localhost" };
  const log: Fact[] = [];
  let view = empty();
  const act = (type: string, ...args: unknown[]) => {
    const decided = decide(view, { type, args }, 1000 + log.length, environment);
    log.push(...decided.facts);
    view = evolve(view, decided.facts);
    return decided.value;
  };

  const parsedRules = {
    timezone: "UTC",
    sources: { src: { name: "Src" } },
    agents: { ag: { name: "Agent", worker: "w", use: "command" } },
    rules: [{ name: "门禁测试", when: { source: "src", types: ["task.start"] }, to: "ag", cwd: "~/app" }],
  };

  act("rules", parsedRules);
  act("ingest", "src", { id: "evt-1", type: "task.start" });

  const job = act("claimNext", "w", "claim-1") as any;
  assert.ok(job);
  assert.ok(job.run);
  assert.ok(job.token);

  // Finish with physical gate block error
  act("finish", job.run, job.token, { outcome: "failed", error: "物理门禁拦截：无真机环境" });

  const finishedRun = rows(view, "runs", { id: job.run })[0];
  // Verify it is stopped (cancelled / terminal) and NOT queued for retry
  assert.equal(finishedRun.state, "cancelled");
  assert.match(finishedRun.summary, /物理门禁拦截/);

  // There should be no queued runs waiting for retry
  const queuedRuns = rows(view, "runs", { state: "queued" });
  assert.equal(queuedRuns.length, 0);
});

test("decide enforces rule-level quota maxAttempts, terminating when exceeded", () => {
  const environment = { secret: "test-secret", publicUrl: "http://localhost" };
  const log: Fact[] = [];
  let view = empty();
  const act = (type: string, ...args: unknown[]) => {
    const decided = decide(view, { type, args }, 1000 + log.length, environment);
    log.push(...decided.facts);
    view = evolve(view, decided.facts);
    return decided.value;
  };

  const parsedRules = {
    timezone: "UTC",
    sources: { src: { name: "Src" } },
    agents: { ag: { name: "Agent", worker: "w", use: "command" } },
    rules: [
      {
        name: "配额测试",
        when: { source: "src", types: ["task.start"] },
        to: "ag",
        cwd: "~/app",
        quota: { maxAttempts: 2 },
      },
    ],
  };

  act("rules", parsedRules);
  act("ingest", "src", { id: "evt-quota", type: "task.start" });

  // Attempt 1: fails, should be requeued (not yet 2)
  const j1 = act("claimNext", "w", "c1") as any;
  act("finish", j1.run, j1.token, { outcome: "failed", error: "普通临时错误 1" });
  const runAfter1 = rows(view, "runs", { id: j1.run })[0];
  assert.equal(runAfter1.attempts, 1);
  assert.equal(runAfter1.state, "queued");

  // Attempt 2: fails after backoff time, hits maxAttempts: 2 -> circuit breaks into terminal state
  const timeLater = 1000 + log.length + 10 * 60 * 1000;
  const d2 = decide(view, { type: "claimNext", args: ["w", "c2"] }, timeLater, environment);
  log.push(...d2.facts);
  view = evolve(view, d2.facts);
  const j2 = d2.value as any;
  assert.ok(j2);
  const dFin = decide(
    view,
    { type: "finish", args: [j2.run, j2.token, { outcome: "failed", error: "普通临时错误 2" }] },
    timeLater + 1000,
    environment,
  );
  view = evolve(view, dFin.facts);
  const runAfter2 = rows(view, "runs", { id: j2.run })[0];
  assert.equal(runAfter2.attempts, 2);
  assert.equal(runAfter2.state, "cancelled");
  assert.match(runAfter2.summary, /触发配额上限熔断/);
});
