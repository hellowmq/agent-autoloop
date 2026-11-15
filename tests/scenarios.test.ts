// Verifies scenario pack standards: manifest validity, rule parsing, listing, and rule merging.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { getAvailableScenarios, importScenario } from "../cli/scenario.ts";
import { parseRules } from "../protocol/rules.ts";

const scratch = mkdtempSync(join(tmpdir(), "agent-autoloop-scenarios-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

test("all standard scenarios have valid manifests and parsable rules", () => {
  const scenarios = getAvailableScenarios();
  assert.ok(scenarios.length >= 2, "at least morning-brief and displaydj-release exist");
  const names = scenarios.map((s) => s.name);
  assert.ok(names.includes("morning-brief"));
  assert.ok(names.includes("displaydj-release"));

  for (const scenario of scenarios) {
    assert.ok(scenario.name, "scenario has name");
    assert.ok(scenario.description, "scenario has description");
    const rulesFile = join(import.meta.dirname, "..", "scenarios", scenario.name, "rules.json");
    const rulesText = readFileSync(rulesFile, "utf8");
    const parsed = parseRules(rulesText, Date.now(), "UTC");
    assert.ok(parsed.rules.length > 0, `${scenario.name} has rules`);
  }
});

test("importScenario cleanly merges scenario rules into an existing rules file", () => {
  const targetRules = join(scratch, "rules.json");
  writeFileSync(
    targetRules,
    JSON.stringify({
      rules: [
        {
          name: "已有旧规则",
          when: { cron: "0 0 * * *" },
          to: "agent",
          cwd: "~/test",
          prompt: "旧逻辑",
        },
      ],
      agents: {
        agent: { name: "旧 Agent", worker: "local", use: "codex" },
      },
      sources: {},
    }),
  );

  const res = importScenario("morning-brief", { targetRulesFile: targetRules });
  assert.equal(res.imported, "morning-brief");
  assert.ok(res.ruleCount >= 2);

  const updated = JSON.parse(readFileSync(targetRules, "utf8"));
  assert.ok(updated.rules.some((r: any) => r.name === "已有旧规则"));
  assert.ok(updated.rules.some((r: any) => r.name === "早报起草"));
  assert.ok(updated.rules.some((r: any) => r.name === "早报复核"));
  assert.ok(updated.agents["brief-drafter"]);
  assert.ok(updated.agents["brief-reviewer"]);
  assert.ok(updated.sources["brief"]);

  // Validates through protocol parser
  const parsed = parseRules(JSON.stringify(updated), Date.now(), "UTC");
  assert.equal(parsed.rules.length, 3);
});

test("importScenario refuses non-existent scenario names gracefully", () => {
  assert.throws(
    () => importScenario("not-exist-scenario", { targetRulesFile: join(scratch, "empty.json") }),
    /找不到场景包/,
  );
});
