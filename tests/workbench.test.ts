// Tests for Workbench 3351 topology graph generation, SVG DAG rendering, and HTTP endpoints.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { computeTopology, renderSvg, serveWorkbench } from "../host/workbench.ts";

const root = join(import.meta.dirname, "..");
const morningBriefRules = JSON.parse(readFileSync(join(root, "scenarios/morning-brief/rules.json"), "utf8"));
const displaydjRules = JSON.parse(readFileSync(join(root, "scenarios/displaydj-release/rules.json"), "utf8"));

const mergedRules = {
  sources: { ...morningBriefRules.sources, ...displaydjRules.sources },
  agents: { ...morningBriefRules.agents, ...displaydjRules.agents },
  rules: [...morningBriefRules.rules, ...displaydjRules.rules],
  channels: { desktop: { name: "桌面通知" } },
};

const scenarios = [
  { name: "morning-brief", description: "早报流程", version: "1.0.0" },
  { name: "displaydj-release", description: "发版自动化流程", version: "1.0.0" },
];

test("computeTopology builds a complete DAG across morning-brief and displaydj-release", () => {
  const topology = computeTopology(mergedRules, scenarios);
  assert.ok(topology.nodes.length >= 8, `nodes: ${topology.nodes.length}`);
  assert.ok(topology.edges.length >= 6, `edges: ${topology.edges.length}`);

  // Checks morning-brief chain
  const cronTrigger = topology.nodes.find((n) => n.id.includes("早报起草"));
  assert.ok(cronTrigger);
  const draftRule = topology.nodes.find((n) => n.label === "早报起草");
  assert.ok(draftRule && draftRule.type === "rule");
  const draftedEvent = topology.nodes.find((n) => n.label === "brief.drafted");
  assert.ok(draftedEvent && draftedEvent.type === "event");
  const reviewRule = topology.nodes.find((n) => n.label === "早报复核");
  assert.ok(reviewRule && reviewRule.type === "rule");

  // Edges for morning-brief
  assert.ok(topology.edges.some((e) => e.from === cronTrigger.id && e.to === draftRule.id));
  assert.ok(topology.edges.some((e) => e.from === draftRule.id && e.to === draftedEvent.id));
  assert.ok(topology.edges.some((e) => e.from === draftedEvent.id && e.to === reviewRule.id));

  // Checks displaydj-release chain
  const githubSource = topology.nodes.find((n) => n.id === "source:github");
  assert.ok(githubSource);
  const verifyRule = topology.nodes.find((n) => n.label === "发版解包与验签");
  assert.ok(verifyRule);
  const verifiedEvent = topology.nodes.find((n) => n.label === "release.verified");
  assert.ok(verifiedEvent);
  const releaseAuditor = topology.nodes.find((n) => n.label === "发版独立复核与放行");
  assert.ok(releaseAuditor);

  assert.ok(topology.edges.some((e) => e.from === githubSource.id && e.to === verifyRule.id));
  assert.ok(topology.edges.some((e) => e.from === verifyRule.id && e.to === verifiedEvent.id));
  assert.ok(topology.edges.some((e) => e.from === verifiedEvent.id && e.to === releaseAuditor.id));
});

test("renderSvg generates valid SVG containing nodes and connectors", () => {
  const topology = computeTopology(mergedRules, scenarios);
  const svg = renderSvg(topology);
  assert.ok(svg.includes("<svg"), "contains svg tag");
  assert.ok(svg.includes("早报起草"), "contains rule node text");
  assert.ok(svg.includes("发版解包与验签"), "contains displaydj rule text");
  assert.ok(svg.includes('<path d="M'), "contains connector paths");
  assert.ok(svg.includes('marker-end="url(#arrow)"'), "contains arrow markers");
});

test("serveWorkbench HTTP server serves healthz, topology API and HTML dashboard", async () => {
  // Use a random port to avoid conflicts
  const server = serveWorkbench(0, "127.0.0.1", {
    getRules: () => mergedRules,
    getScenarios: () => scenarios,
    getState: () => ({ runs: [{ rule: "早报起草", state: "claimed" }] }),
  });

  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address() as any;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. healthz
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    // 2. /api/topology
    const topoRes = await fetch(`${baseUrl}/api/topology`);
    assert.equal(topoRes.status, 200);
    const topoJson = await topoRes.json();
    assert.ok(topoJson.nodes.length >= 8);
    // Running node status check
    const runningNode = topoJson.nodes.find((n: any) => n.label === "早报起草");
    assert.equal(runningNode.status, "running");

    // 3. / (HTML dashboard)
    const pageRes = await fetch(`${baseUrl}/`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.ok(html.includes("流水线拓扑透视"));
    assert.ok(html.includes("morning-brief"));
    assert.ok(html.includes("displaydj-release"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
