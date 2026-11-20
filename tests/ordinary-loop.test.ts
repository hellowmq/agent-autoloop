// A fake task must not keep retrying or bypass its budget by scheduling another run or changing agents.
import assert from "node:assert/strict";
import { test } from "node:test";
import { rows } from "../kernel/evolve.ts";
import { World, rules } from "../sim/world.ts";

const minute = 60_000;
const timer = (w: World, key = "next") => ({ key, about: "检查外部结果", at: new Date(w.now + minute).toISOString() });

function start() {
  const w = new World();
  w.call("ingest", "app", { id: "new-task", type: "one", subject: "task" });
  return w;
}

test("the third consecutive failure stops the fake task after a restart, without losing distinct new source evidence", () => {
  const w = start();
  for (let n = 0; n < 3; n++) {
    const job = w.call("claimNext", "w1", `claim-${n}`);
    assert.ok(job);
    w.finish(job.run, { outcome: "failed", error: "证据不足" });
    w.advance(15 * minute);
  }
  w.restart();
  assert.equal(w.call("claimNext", "w1", "must-stop"), null);
  assert.equal(rows(w.view, "runs")[0].state, "cancelled");
  const same = w.call("ingest", "app", { id: "relabeled-task", type: "one", subject: "task" });
  assert.deepEqual(same.routed, []);
  w.call("ingest", "app", { id: "new-log", type: "one", subject: "task", detail: "新的现场记录" });
  assert.ok(w.call("claimNext", "w1", "fresh-event"));
});

test("a timer or a handoff cannot keep running on a reused progress reference", () => {
  const w = start();
  const setup = structuredClone(rules);
  setup.rules[0].emits = { source: "app", types: ["two"] };
  w.call("rules", setup);
  const first = w.call("claimNext", "w1", "first");
  w.finish(first.run, { outcome: "done", progress: "commit:a", later: [timer(w)] });
  w.advance(minute);
  const check = w.call("claimNext", "w1", "check");
  const ack = w.finish(check.run, {
    outcome: "done",
    progress: "commit:a",
    later: [timer(w, "renamed-timer")],
    events: [{ id: "new-handoff-id", type: "two", subject: "renamed-subject" }],
  });
  assert.deepEqual(
    ack.rejected.map((r: any) => r.what),
    ["later", "events"],
  );
  w.advance(2 * minute);
  assert.equal(w.call("claimNext", "w1", "no-timer"), null);
  assert.equal(w.call("claimNext", "w2", "no-handoff"), null);
});

test("time spent before and after a handoff shares one hard budget", () => {
  const w = start();
  const setup = structuredClone(rules);
  setup.rules[0].emits = { source: "app", types: ["two"] };
  w.call("rules", setup);
  const first = w.call("claimNext", "w1", "first");
  assert.equal(first.deadline, 60 * minute);
  w.advance(46 * minute);
  w.finish(first.run, {
    outcome: "done",
    progress: "commit:a",
    events: [{ id: "candidate", type: "two", subject: "new-lane" }],
  });
  w.restart();
  const next = w.call("claimNext", "w2", "handoff");
  assert.equal(next.deadline - w.now, 14 * minute);
  w.advance(14 * minute);
  const ack = w.finish(next.run, { outcome: "done", progress: "commit:b", later: [timer(w)] });
  assert.match(ack.rejected[0].reason, /累计预算/);
  w.advance(minute);
  assert.equal(w.call("claimNext", "w2", "no-budget"), null);
});

test("the launch budget applies across timer rounds despite distinct reported progress", () => {
  const w = start();
  for (let n = 0; n < 10; n++) {
    const job = w.call("claimNext", "w1", `round-${n}`);
    assert.ok(job);
    const ack = w.finish(job.run, { outcome: "done", progress: `rev:${n}`, later: [timer(w)] });
    if (n === 9) assert.match(ack.rejected[0].reason, /累计预算/);
    w.advance(minute);
  }
  assert.equal(w.call("claimNext", "w1", "not-an-eleventh-launch"), null);
});

test("a cron slot cannot restart a stopped scheduled task, and a successful owner run restores later slots", () => {
  const w = new World();
  const setup = structuredClone(rules);
  setup.rules[0].when = { cron: "*/20 * * * *" };
  w.call("rules", setup);
  w.call("tick");
  w.advance(20 * minute);
  for (const [index, wait] of [5, 10, 5].entries()) {
    const job = w.call("claimNext", "w1", `failure-${index}`);
    assert.ok(job);
    w.finish(job.run, { outcome: "failed", error: "固定阻塞" });
    w.advance(wait * minute);
  }
  assert.equal(w.call("claimNext", "w1", "cron-would-have-run"), null);
  w.call("runRule", "one", "本人", { reason: "已确认恢复" });
  const manual = w.call("claimNext", "w1", "manual");
  assert.ok(manual);
  w.finish(manual.run, { outcome: "done" });
  w.advance(20 * minute);
  assert.ok(w.call("claimNext", "w1", "next-schedule"));
});
