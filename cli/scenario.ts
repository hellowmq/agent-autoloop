// Scenario Pack management: lists and imports standard scenario packs into local rules.json.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RULES_FILE } from "../host/home.ts";
import { parseRules } from "../protocol/rules.ts";

export type ScenarioMetadata = {
  name: string;
  version?: string;
  description: string;
  agents?: string[];
  channels?: string[];
  inputs?: Array<{ type?: string; cron?: string; source?: string; types?: string[] }>;
  emits?: Array<{ source?: string; types?: string[] }>;
};

const ROOT = path.join(import.meta.dirname, "..");
export const DEFAULT_SCENARIOS_DIR = path.join(ROOT, "scenarios");

export function getAvailableScenarios(scenariosDir = DEFAULT_SCENARIOS_DIR): ScenarioMetadata[] {
  if (!existsSync(scenariosDir)) return [];
  const entries = readdirSync(scenariosDir, { withFileTypes: true });
  const results: ScenarioMetadata[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(scenariosDir, entry.name, "scenario.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as ScenarioMetadata;
      results.push(parsed);
    } catch {
      // Ignore unparseable scenario directories
    }
  }
  return results;
}

export function importScenario(
  scenarioName: string,
  {
    scenariosDir = DEFAULT_SCENARIOS_DIR,
    targetRulesFile = RULES_FILE,
  }: { scenariosDir?: string; targetRulesFile?: string } = {},
): { imported: string; ruleCount: number } {
  const scenarioFolder = path.join(scenariosDir, scenarioName);
  const scenarioRulesPath = path.join(scenarioFolder, "rules.json");
  if (!existsSync(scenarioRulesPath)) {
    const available = getAvailableScenarios(scenariosDir)
      .map((s) => s.name)
      .join(", ");
    throw new Error(`找不到场景包「${scenarioName}」；可选场景：${available || "无"}`);
  }

  const scenarioRules = JSON.parse(readFileSync(scenarioRulesPath, "utf8"));
  let current: any = { rules: [], sources: {}, agents: {}, channels: {} };
  if (existsSync(targetRulesFile)) {
    try {
      current = JSON.parse(readFileSync(targetRulesFile, "utf8"));
    } catch {
      // Keep fresh base if unparseable or empty
    }
  }

  // Merge sources
  current.sources = { ...(current.sources ?? {}), ...(scenarioRules.sources ?? {}) };
  // Merge agents
  current.agents = { ...(current.agents ?? {}), ...(scenarioRules.agents ?? {}) };
  // Merge channels
  if (scenarioRules.channels) {
    current.channels = { ...(current.channels ?? {}), ...scenarioRules.channels };
  }

  // Merge rules (replace existing rule with the same name, or append new one)
  const existingRules: any[] = Array.isArray(current.rules) ? current.rules : [];
  const addedRules: any[] = Array.isArray(scenarioRules.rules) ? scenarioRules.rules : [];
  for (const newRule of addedRules) {
    const index = existingRules.findIndex((r) => r.name === newRule.name);
    if (index >= 0) {
      existingRules[index] = newRule;
    } else {
      existingRules.push(newRule);
    }
  }
  current.rules = existingRules;

  // Validate the combined rules
  parseRules(JSON.stringify(current), Date.now(), "UTC");

  // Atomically write back to file
  const tmpFile = `${targetRulesFile}.tmp`;
  writeFileSync(tmpFile, `${JSON.stringify(current, null, 2)}\n`, "utf8");
  renameSync(tmpFile, targetRulesFile);

  return { imported: scenarioName, ruleCount: addedRules.length };
}

export function scenarioCommand(args: string[]) {
  const sub = args[0];
  if (sub === "list" || !sub) {
    const list = getAvailableScenarios();
    if (list.length === 0) {
      console.log("暂无可用场景包。");
      return;
    }
    console.log("可用场景包：");
    for (const sc of list) {
      console.log(`- ${sc.name} (v${sc.version ?? "1.0.0"}): ${sc.description}`);
      if (sc.inputs?.length) {
        console.log(`  输入: ${sc.inputs.map((i) => i.cron ?? `${i.source} (${i.types?.join(",")})`).join("; ")}`);
      }
      if (sc.emits?.length) {
        console.log(`  产出: ${sc.emits.map((e) => `${e.source} (${e.types?.join(",")})`).join("; ")}`);
      }
    }
    return;
  }

  if (sub === "import") {
    const name = args[1];
    if (!name) {
      console.error("用法：agent-autoloop scenario import <场景包名称>");
      process.exit(1);
    }
    const result = importScenario(name);
    console.log(`已成功导入场景包「${result.imported}」，合并了 ${result.ruleCount} 条规则到 ${RULES_FILE}`);
    return;
  }

  console.error("用法：agent-autoloop scenario [list|import <名称>]");
  process.exit(1);
}
