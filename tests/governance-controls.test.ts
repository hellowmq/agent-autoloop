// Prevent connector switches, manual runs, retries and executor changes from bypassing persisted limits.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setup, at } from "./helpers.ts";
setup("governance");
const h = await import("./hub.ts");
const { rows, initialize } = await import("../kernel/evolve.ts");
const { rebuild, iterateLog } = await import("../kernel/store.ts");
function restoredValue(table: "matters" | "controls", key: string) {
  const copy = new DatabaseSync(":memory:");
  initialize(copy);
  for (const fact of iterateLog(h.db))
    copy.prepare("INSERT INTO facts VALUES (?,?)").run(fact.seq, JSON.stringify(fact));
  try {
    return rebuild(copy).get(table, key);
  } finally {
    copy.close();
  }
}
const control = (kind: string, name: string, options: object, now = at(0)) =>
  h.execute("setConnection", [kind, name, options], now);
const clean = () => {
  for (const table of [
    "controls",
    "matters",
    "runs",
    "run_events",
    "events",
    "cards",
    "deliveries",
    "timers",
    "seen",
  ] as const)
    h.fixtureClear(table);
};
test("disabled sources retain events without dispatch, restore does not replay, and source limits count only new events", () => {
  clean();
  control("source", "app", { enabled: false, perMinute: 1 });
  assert.equal(h.ingest("app", { id: "one", type: "feedback.new" }, at(0)).routed.length, 0);
  control("source", "app", { enabled: true, perMinute: 1 });
  assert.equal(h.claimNext("w1", "empty", at(0)), null);
  assert.equal(h.ingest("app", { id: "two", type: "feedback.new" }, at(0)).routed.length, 1);
  assert.equal(h.ingest("app", { id: "two", type: "feedback.new" }, at(0)).duplicate, true);
  assert.equal(h.ingest("app", { id: "three", type: "feedback.new" }, at(0)).routed.length, 0);
  assert.equal(rows(h.getView(), "events").length, 3);
});
test("agent disable drains current work, while shared pool rate and concurrency gate all instances", () => {
  clean();
  control("pool", "shared", { maxActive: 1, perMinute: 1 });
  control("agent", "a1", { pool: "shared" });
  control("agent", "a2", { pool: "shared" });
  h.ingest("app", { id: "one", type: "feedback.new" }, at(0));
  const first = h.claimNext("w1", "first", at(0))!;
  control("agent", "a1", { enabled: false });
  assert.deepEqual(h.cancels("w1"), []);
  h.ingest("ops", { id: "two", type: "alert.raised" }, at(0));
  assert.equal(h.claimNext("w2", "blocked", at(0)), null);
  h.finish(first.run, first.token, { outcome: "done", summary: "done" }, at(0.1));
  assert.equal(h.claimNext("w2", "rate", at(0.2)), null);
  assert.ok(h.claimNext("w2", "later", at(1.1)));
});
test("channel pause preserves pending cards and rate limits delivery attempts", () => {
  clean();
  control("channel", "chat", { enabled: false, perMinute: 1 });
  h.createCard({ key: "a", title: "A", text: "A", kind: "notice" }, at(0));
  h.createCard({ key: "b", title: "B", text: "B", kind: "notice" }, at(0));
  assert.equal(h.nextCard("chat", at(0)), null);
  control("channel", "chat", { enabled: true });
  const first = h.nextCard("chat", at(0))!;
  h.delivered("chat", first.id, first.version, "external", at(0));
  assert.equal(h.nextCard("chat", at(0.5)), null);
  assert.ok(h.nextCard("chat", at(1.1)));
});
test("matter blocks manual and event launches until owner evidence; budget survives results, failures and log rebuild", () => {
  clean();
  h.execute(
    "setMatter",
    [
      "case",
      {
        title: "Case",
        rules: { 意见: "work" },
        goal: "Verified result",
        wakeCondition: "New evidence",
        status: "waiting_evidence",
        budget: { maxStarts: 2, maxMs: 120000, perRunMs: 60000 },
        baseline: { starts: 1, ms: 60000 },
      },
    ],
    at(0),
  );
  h.ingest("app", { id: "old", type: "feedback.new" }, at(0));
  h.execute("runRule", ["意见", "owner", { subject: "alias" }], at(0));
  assert.equal(h.claimNext("w1", "blocked", at(0)), null);
  const wake = h.execute(
    "wakeMatter",
    ["case", { rule: "意见", evidence: { key: "new", path: "/log", observedAt: new Date(at(0)).toISOString() } }],
    at(0),
  );
  const job = h.claimNext("w1", "new", at(0))!;
  assert.equal(job.run, wake.run);
  assert.equal(job.context.matter?.id, "case");
  assert.equal(job.deadline, at(1));
  const result = { outcome: "failed", error: "tool unavailable" };
  h.finish(job.run, job.token, result, at(0.1));
  h.finish(job.run, job.token, result, at(0.1));
  assert.equal(h.claimNext("w1", "retry", at(10)), null);
  const state = rows(h.getView(), "matters")[0];
  assert.equal(state.spent.starts, 2);
  assert.equal(state.status, "needs_attention");
  assert.equal(restoredValue("matters", "case")?.spent.starts, 2);
  assert.throws(
    () =>
      h.execute(
        "wakeMatter",
        [
          "case",
          { rule: "意见", evidence: { key: "another", path: "/log2", observedAt: new Date(at(1)).toISOString() } },
        ],
        at(2),
      ),
    /预算/,
  );
});

test("only a new candidate authorizes one review; blocked receipts cannot emit work or schedule retries", () => {
  clean();
  h.execute(
    "setMatter",
    [
      "review-case",
      {
        title: "Candidate",
        rules: { 意见: "work", 告警: "review" },
        goal: "Verified",
        wakeCondition: "Evidence",
        budget: { maxStarts: 4, maxMs: 240000, perRunMs: 60000 },
      },
    ],
    at(0),
  );
  h.execute("runRule", ["告警", "owner", {}], at(0));
  h.execute(
    "wakeMatter",
    [
      "review-case",
      { rule: "意见", evidence: { key: "new", path: "/evidence", observedAt: new Date(at(0)).toISOString() } },
    ],
    at(0),
  );
  const work = h.claimNext("w1", "work", at(0))!;
  h.finish(
    work.run,
    work.token,
    {
      outcome: "done",
      matter: { status: "ready_for_review", summary: "Candidate tested", candidate: "/candidate" },
      events: [{ id: "rogue", type: "alert.raised" }],
      later: [{ key: "again", at: new Date(at(1)).toISOString(), about: "again" }],
    },
    at(0.1),
  );
  const review = h.claimNext("w2", "review", at(0.2))!;
  assert.equal(review.context.matter?.candidate, "/candidate");
  assert.equal(review.context.events[0].type, "matter.review");
  h.finish(
    review.run,
    review.token,
    { outcome: "done", matter: { status: "ready_for_review", summary: "Cannot self-repeat", candidate: "/candidate" } },
    at(0.3),
  );
  assert.equal(rows(h.getView(), "matters")[0].status, "needs_attention");
  assert.equal(rows(h.getView(), "timers").length, 0);
  assert.equal(h.claimNext("w2", "old", at(2)), null);
  assert.equal(rows(h.getView(), "matters")[0].spent.starts, 2);
  assert.throws(() => h.execute("setMatter", ["review-case", { baseline: { starts: 0, ms: 0 } }], at(2)), /清零/);
});

test("24-hour quota is restored from facts, has a deadline and cannot be reset by toggling", () => {
  clean();
  control("global", "execution", { perDay: 1, perRunMinutes: 1 });
  h.ingest("app", { id: "first", type: "feedback.new" }, at(0));
  const job = h.claimNext("w1", "first", at(0))!;
  h.finish(job.run, job.token, { outcome: "done" }, at(0.1));
  control("global", "execution", { enabled: false });
  control("global", "execution", { enabled: true });
  h.ingest("app", { id: "next", type: "feedback.new" }, at(0.2));
  assert.equal(h.claimNext("w1", "denied", at(1)), null);
  assert.ok(rows(h.getView(), "due").some((d) => d.kind === "quota" && d.at === at(1440)));
  assert.equal(restoredValue("controls", "global:execution")?.dayCount, 1);
  assert.ok(h.claimNext("w1", "tomorrow", at(1440)));
});

test("source queue cap applies to fanout within one event", () => {
  clean();
  control("source", "ops", { maxQueued: 1, perMinute: 1 });
  const accepted = h.ingest("ops", { id: "fanout", type: "alert.raised" }, at(0));
  assert.equal(accepted.routed.length, 1);
  assert.equal(accepted.paused.length, 1);
  assert.equal(rows(h.getView(), "runs", { state: "queued" }).length, 1);
  assert.ok(h.claimNext("w2", "take", at(0)));
  assert.equal(h.ingest("ops", { id: "second", type: "alert.raised" }, at(0.1)).routed.length, 0);
});

test("cancelled admission and confirmed stopped unknown execution can recover without returning spent budget", () => {
  clean();
  h.execute(
    "setMatter",
    [
      "recovery",
      {
        title: "Recovery",
        rules: { 意见: "work" },
        goal: "Verified",
        wakeCondition: "New evidence",
        budget: { maxStarts: 3, maxMs: 180000, perRunMs: 60000 },
      },
    ],
    at(0),
  );
  const wake = (key: string, now: number) =>
    h.execute(
      "wakeMatter",
      ["recovery", { rule: "意见", evidence: { key, path: "/log", observedAt: new Date(now).toISOString() } }],
      now,
    );
  const first = wake("one", at(0));
  h.cancel(first.run, at(0));
  assert.equal(h.getView().get("matters", "recovery")?.status, "needs_attention");
  wake("two", at(1));
  const job = h.claimNext("w1", "second", at(1))!;
  h.heartbeat("w1", [], at(7));
  h.sweep(at(7));
  assert.equal(h.getView().get("runs", job.run)?.state, "unknown");
  assert.throws(() => h.execute("recoverMatter", ["recovery", {}], at(7)), /核实/);
  h.execute("recoverMatter", ["recovery", { confirmedStopped: true, reason: "Checked that old process ended" }], at(7));
  assert.equal(h.getView().get("matters", "recovery")?.spent.ms, 60000);
  assert.throws(() => h.finish(job.run, job.token, { outcome: "done" }, at(7)), /令牌/);
  wake("three", at(8));
  assert.ok(h.claimNext("w1", "third", at(8)));
});
