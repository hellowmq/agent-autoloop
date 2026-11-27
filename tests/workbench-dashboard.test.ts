// The installed workbench must carry stop state through its owner API proxy and keep owner operations local.
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { parseRules } from "../protocol/rules.ts";
import { setup } from "./helpers.ts";

const home = setup("workbench-dashboard");
const { serveDashboard } = await import("../workbench/server.ts");

test("workbench serves its assets and returns structured stop state without exposing the owner key", async () => {
  const autoStop = {
    reason: "没有新的证据或进展，已停止自动续跑",
    remainingStarts: 8,
    remainingMs: 3_420_000,
    resumeCondition: "提交内容有变化的新证据，或由本人确认后手动安排。",
  };
  const ownerKey = "test-workbench-owner";
  const hub = createServer((request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${ownerKey}`);
    assert.equal(request.url, "/v1/state");
    response.end(
      JSON.stringify({
        seq: 4,
        totals: {},
        cards: [],
        lines: [],
        agents: [],
        matters: [],
        connections: [],
        runs: [{ id: 7, state: "done", autoStop }],
      }),
    );
  }).listen(0, "127.0.0.1");
  await once(hub, "listening");
  const address = hub.address();
  assert(address && typeof address !== "string");
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ url: `http://127.0.0.1:${address.port}`, owner: ownerKey }),
  );
  const workbench = serveDashboard(0);
  await once(workbench, "listening");
  const listening = workbench.address();
  assert(listening && typeof listening !== "string");
  const base = `http://127.0.0.1:${listening.port}`;
  try {
    assert.match(await fetch(base).then((response) => response.text()), /运行记录/);
    assert.match(await fetch(`${base}/app.js`).then((response) => response.text()), /已停止自动续跑/);
    assert.equal((await fetch(`${base}/style.css`)).status, 200);
    const state = await fetch(`${base}/api/state`).then((response) => response.json());
    assert.deepEqual(state.runs[0].autoStop, autoStop);
    assert(!JSON.stringify(state).includes(ownerKey));
    const crossSite = await fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: { origin: "https://elsewhere.test", "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(crossSite.status, 403);
    const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
      get(`${base}/api/state`, { headers: { host: "elsewhere.test" } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    assert.equal(foreignHost, 403);
  } finally {
    await Promise.all([workbench, hub].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
});
