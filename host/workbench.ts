// Lightweight read-only Workbench: renders event-flow pipeline DAG via pure native SVG + CSS.
import { createServer, type Server } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { HOME, RULES_FILE } from "./home.ts";

export type TopologyNode = {
  id: string;
  type: "trigger" | "rule" | "event" | "channel";
  label: string;
  category?: string;
  driver?: string;
  access?: string;
  skill?: string;
  status: "idle" | "running" | "blocked" | "done";
  scenario?: string;
  col: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type TopologyEdge = {
  from: string;
  to: string;
  label?: string;
};

export type Topology = {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  scenarios: Array<{ name: string; description: string; version?: string }>;
};

function readLocalRules(): any {
  if (existsSync(RULES_FILE)) {
    try {
      return JSON.parse(readFileSync(RULES_FILE, "utf8"));
    } catch {
      // Return empty rules if malformed
    }
  }
  return { rules: [], sources: {}, agents: {}, channels: {} };
}

function readScenarioPacks(): any[] {
  const root = path.join(import.meta.dirname, "..");
  const scenariosDir = path.join(root, "scenarios");
  if (!existsSync(scenariosDir)) return [];
  const list: any[] = [];
  for (const entry of readdirSync(scenariosDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = path.join(scenariosDir, entry.name, "scenario.json");
    if (existsSync(manifest)) {
      try {
        list.push(JSON.parse(readFileSync(manifest, "utf8")));
      } catch {}
    }
  }
  return list;
}

export function computeTopology(rulesData: any, scenarios: any[] = [], state?: any): Topology {
  const rules: any[] = Array.isArray(rulesData?.rules) ? rulesData.rules : [];
  const agents: Record<string, any> = rulesData?.agents ?? {};
  const channels: Record<string, any> = rulesData?.channels ?? {};
  const sources: Record<string, any> = rulesData?.sources ?? {};

  const nodes: TopologyNode[] = [];
  const edges: TopologyEdge[] = [];
  const nodeMap = new Map<string, TopologyNode>();

  const activeRuns: any[] = Array.isArray(state?.runs) ? state.runs : [];
  const getRuleStatus = (ruleName: string): "idle" | "running" | "blocked" | "done" => {
    const running = activeRuns.find((r) => r.rule === ruleName);
    if (!running) return "idle";
    if (running.state === "claimed") return "running";
    if (running.autoStop) return "blocked";
    if (running.state === "unknown" || (running.attempts && running.attempts > 0)) return "blocked";
    if (running.state === "done") return "done";
    return "idle";
  };

  const getScenarioFor = (name: string): string | undefined => {
    for (const sc of scenarios) {
      if (name.toLowerCase().includes(sc.name.toLowerCase())) return sc.name;
    }
    return undefined;
  };

  // 1. Collect triggers (Cron or Sources)
  for (const rule of rules) {
    if (rule.when?.cron) {
      const trigId = `trigger:cron:${rule.name}`;
      if (!nodeMap.has(trigId)) {
        const node: TopologyNode = {
          id: trigId,
          type: "trigger",
          label: `定时 (${rule.when.cron})`,
          category: "cron",
          status: "idle",
          scenario: getScenarioFor(rule.name),
          col: 0,
          x: 0,
          y: 0,
          width: 170,
          height: 60,
        };
        nodes.push(node);
        nodeMap.set(trigId, node);
      }
      edges.push({ from: trigId, to: `rule:${rule.name}` });
    } else if (rule.when?.source) {
      const isHandoff = rules.some(
        (r) =>
          r.emits &&
          r.emits.source === rule.when.source &&
          r.emits.types?.some((t: string) => rule.when.types?.includes(t)),
      );
      if (!isHandoff) {
        const trigId = `source:${rule.when.source}`;
        if (!nodeMap.has(trigId)) {
          const srcName = sources[rule.when.source]?.name ?? rule.when.source;
          const node: TopologyNode = {
            id: trigId,
            type: "trigger",
            label: `${srcName}`,
            category: "source",
            status: "idle",
            scenario: getScenarioFor(rule.name),
            col: 0,
            x: 0,
            y: 0,
            width: 170,
            height: 60,
          };
          nodes.push(node);
          nodeMap.set(trigId, node);
        }
        edges.push({ from: trigId, to: `rule:${rule.name}` });
      }
    }
  }

  // 2. Collect rules and intermediate handoff events
  for (const rule of rules) {
    const agent = agents[rule.to];
    const isDownstream = edges.some((e) => e.to === `rule:${rule.name}` && e.from.startsWith("event:"));
    const ruleCol = isDownstream ? 3 : 1;
    const ruleId = `rule:${rule.name}`;
    const ruleNode: TopologyNode = {
      id: ruleId,
      type: "rule",
      label: rule.name,
      driver: agent?.use ?? "command",
      access: agent?.access ?? "read",
      skill: rule.skill,
      status: getRuleStatus(rule.name),
      scenario: getScenarioFor(rule.name),
      col: ruleCol,
      x: 0,
      y: 0,
      width: 220,
      height: 75,
    };
    nodes.push(ruleNode);
    nodeMap.set(ruleId, ruleNode);

    // Emits -> Event nodes
    if (rule.emits?.types) {
      for (const eventType of rule.emits.types) {
        const evtId = `event:${rule.emits.source}:${eventType}`;
        if (!nodeMap.has(evtId)) {
          const isGate = eventType.includes("blocked") || eventType.includes("verified");
          const evtNode: TopologyNode = {
            id: evtId,
            type: "event",
            label: eventType,
            status: isGate ? "blocked" : "idle",
            scenario: getScenarioFor(rule.name),
            col: 2,
            x: 0,
            y: 0,
            width: 180,
            height: 55,
          };
          nodes.push(evtNode);
          nodeMap.set(evtId, evtNode);
        }
        edges.push({ from: ruleId, to: evtId });

        // Connect to any downstream rules listening on this event
        for (const targetRule of rules) {
          if (
            targetRule.name !== rule.name &&
            targetRule.when?.source === rule.emits.source &&
            (targetRule.when.types?.includes(eventType) || targetRule.when.types?.includes("*"))
          ) {
            edges.push({ from: evtId, to: `rule:${targetRule.name}` });
          }
        }
      }
    }

    // Channels
    const targetChannels = rule.channels ?? Object.keys(channels);
    for (const ch of targetChannels) {
      const chId = `channel:${ch}`;
      if (!nodeMap.has(chId)) {
        const chName = channels[ch]?.name ?? ch;
        const chNode: TopologyNode = {
          id: chId,
          type: "channel",
          label: chName,
          status: "idle",
          scenario: getScenarioFor(rule.name),
          col: 4,
          x: 0,
          y: 0,
          width: 170,
          height: 60,
        };
        nodes.push(chNode);
        nodeMap.set(chId, chNode);
      }
      edges.push({ from: ruleId, to: chId });
    }
  }

  // Calculate layout coordinates
  const columnPositions = [50, 310, 620, 910, 1220];
  const colCounts = [0, 0, 0, 0, 0];
  const startY = 80;
  const gapY = 30;

  for (const node of nodes) {
    const col = Math.min(Math.max(node.col, 0), 4);
    node.x = columnPositions[col];
    node.y = startY + colCounts[col] * (node.height + gapY);
    colCounts[col]++;
  }

  return { nodes, edges, scenarios };
}

const markupText = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

export function renderSvg(topology: Topology, inlineStyles = true): string {
  const nodeMap = new Map(topology.nodes.map((n) => [n.id, n]));
  const maxY = Math.max(...topology.nodes.map((n) => n.y + n.height), 400) + 60;
  const width = 1450;
  const height = maxY;

  let edgesSvg = "";
  for (const edge of topology.edges) {
    const from = nodeMap.get(edge.from);
    const to = nodeMap.get(edge.to);
    if (!from || !to) continue;

    const x1 = from.x + from.width;
    const y1 = from.y + from.height / 2;
    const x2 = to.x;
    const y2 = to.y + to.height / 2;
    const cx1 = x1 + (x2 - x1) * 0.5;
    const cx2 = x1 + (x2 - x1) * 0.5;

    edgesSvg += `<path d="M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}" stroke="#475569" stroke-width="2" fill="none" marker-end="url(#arrow)" class="dag-edge" />\n`;
  }

  let nodesSvg = "";
  for (const node of topology.nodes) {
    const stateColor =
      node.status === "running"
        ? "#3b82f6"
        : node.status === "blocked"
          ? "#eab308"
          : node.status === "done"
            ? "#22c55e"
            : "#64748b";

    const pulseClass = node.status === "running" ? "pulse-anim" : "";
    const scenarioAttr = node.scenario ? `data-scenario="${markupText(node.scenario)}"` : "";

    let badgeSvg = "";
    if (node.type === "rule") {
      badgeSvg = `
        <rect x="12" y="44" width="85" height="18" rx="4" fill="#334155" />
        <text x="54" y="56" fill="#cbd5e1" font-size="10" font-family="monospace" text-anchor="middle">${markupText(node.driver ?? "agent")} · ${markupText(node.access ?? "read")}</text>
        ${node.skill ? `<rect x="103" y="44" width="105" height="18" rx="4" fill="#1e293b" stroke="#475569" /><text x="155" y="56" fill="#94a3b8" font-size="10" font-family="monospace" text-anchor="middle">${markupText(node.skill)}</text>` : ""}`;
    } else if (node.type === "event") {
      badgeSvg = `<text x="12" y="42" fill="#94a3b8" font-size="10" font-family="sans-serif">交接事件</text>`;
    } else if (node.type === "trigger") {
      badgeSvg = `<text x="12" y="45" fill="#94a3b8" font-size="10" font-family="sans-serif">输入驱动源</text>`;
    } else {
      badgeSvg = `<text x="12" y="45" fill="#94a3b8" font-size="10" font-family="sans-serif">通知触达</text>`;
    }

    nodesSvg += `
      <g class="dag-node ${pulseClass}" transform="translate(${node.x},${node.y})" ${scenarioAttr}>
        <rect width="${node.width}" height="${node.height}" rx="8" fill="#1e293b" stroke="${stateColor}" stroke-width="2" />
        <circle cx="${node.width - 15}" cy="18" r="5" fill="${stateColor}" />
        <text x="12" y="24" fill="#f8fafc" font-size="13" font-weight="600" font-family="system-ui, sans-serif">${markupText(node.label)}</text>
        ${badgeSvg}
      </g>\n`;
  }

  return `
    <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
        </marker>
        ${
          inlineStyles
            ? `<style>
          .dag-edge { transition: stroke 0.2s ease; }
          .dag-edge:hover { stroke: #38bdf8; stroke-width: 3; }
          .dag-node { transition: transform 0.2s ease, opacity 0.2s ease; }
          .dag-node:hover { filter: drop-shadow(0 4px 12px rgba(59, 130, 246, 0.3)); }
          @keyframes pulse {
            0% { filter: drop-shadow(0 0 2px #3b82f6); }
            50% { filter: drop-shadow(0 0 10px #3b82f6); }
            100% { filter: drop-shadow(0 0 2px #3b82f6); }
          }
          .pulse-anim { animation: pulse 2s infinite ease-in-out; }
        </style>`
            : ""
        }
      </defs>
      ${edgesSvg}
      ${nodesSvg}
    </svg>`;
}

export function workbenchPage(topology: Topology): string {
  const svgContent = renderSvg(topology);
  const scenarioButtons = topology.scenarios
    .map(
      (s) =>
        `<button class="btn-filter" onclick="filterScenario('${s.name}')">${s.name} <span class="badge">v${s.version ?? "1.0"}</span></button>`,
    )
    .join("\n");

  const scenarioCards = topology.scenarios
    .map(
      (s) => `
        <div class="card">
          <div class="card-title">${s.name}</div>
          <div class="card-desc">${s.description}</div>
        </div>`,
    )
    .join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Agent Autoloop 工作台 · 流水线拓扑流向透视</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #0f172a; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.5; padding: 24px; }
    header { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #334155; padding-bottom: 16px; margin-bottom: 24px; }
    h1 { font-size: 20px; font-weight: 700; color: #f1f5f9; display: flex; align-items: center; gap: 10px; }
    .status-pill { font-size: 11px; padding: 3px 8px; border-radius: 9999px; background: #064e3b; color: #34d399; font-weight: 600; }
    .controls { display: flex; gap: 8px; align-items: center; margin-bottom: 16px; flex-wrap: wrap; }
    .btn-filter { background: #1e293b; border: 1px solid #334155; color: #cbd5e1; padding: 6px 14px; border-radius: 6px; font-size: 13px; transition: all 0.2s; }
    .btn-filter:hover, .btn-filter.active { background: #2563eb; color: #fff; border-color: #3b82f6; }
    .badge { font-size: 10px; opacity: 0.8; margin-left: 4px; }
    .legend { display: flex; gap: 16px; font-size: 12px; color: #94a3b8; align-items: center; }
    .legend-item { display: flex; align-items: center; gap: 6px; }
    .dot { width: 8px; height: 8px; border-radius: 50%; }
    .canvas-container { background: #0b1120; border: 1px solid #1e293b; border-radius: 12px; padding: 20px; overflow-x: auto; box-shadow: inset 0 2px 4px rgba(0,0,0,0.3); }
    .scenarios-grid { margin-top: 24px; display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 16px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 16px; }
    .card-title { font-weight: 600; font-size: 14px; color: #e2e8f0; margin-bottom: 6px; }
    .card-desc { font-size: 12px; color: #94a3b8; }
  </style>
</head>
<body>
  <header>
    <h1>
      <span>Agent Autoloop</span>
      <span style="color:#64748b">/</span>
      <span>流水线拓扑透视</span>
      <span class="status-pill">3351 LIVE</span>
    </h1>
    <div class="legend">
      <div class="legend-item"><span class="dot" style="background:#64748b"></span> 就绪 (Idle)</div>
      <div class="legend-item"><span class="dot" style="background:#3b82f6"></span> 运行中 (Running)</div>
      <div class="legend-item"><span class="dot" style="background:#eab308"></span> 门禁/阻断 (Gate)</div>
      <div class="legend-item"><span class="dot" style="background:#22c55e"></span> 已放行/完成 (Done)</div>
    </div>
  </header>

  <div class="controls">
    <button class="btn-filter active" onclick="filterScenario('all')">全部流水线</button>
    ${scenarioButtons}
  </div>

  <div class="canvas-container" id="dag-container">
    ${svgContent}
  </div>

  <div class="scenarios-grid">
    ${scenarioCards}
  </div>

  <script>
    function filterScenario(name) {
      document.querySelectorAll('.btn-filter').forEach(b => b.classList.remove('active'));
      event.target.closest('.btn-filter').classList.add('active');
      const nodes = document.querySelectorAll('.dag-node');
      nodes.forEach(node => {
        const sc = node.getAttribute('data-scenario');
        if (name === 'all' || !sc || sc === name) {
          node.style.opacity = '1';
        } else {
          node.style.opacity = '0.15';
        }
      });
    }

    // Auto-refresh topology data
    setInterval(async () => {
      try {
        const res = await fetch('/api/topology');
        if (res.ok) {
          const data = await res.json();
          // live updates if needed
        }
      } catch {}
    }, 4000);
  </script>
</body>
</html>`;
}

export function serveWorkbench(
  port = 3351,
  host = "127.0.0.1",
  options: { getRules?: () => any; getScenarios?: () => any[]; getState?: () => any } = {},
): Server {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, port }));
      return;
    }

    const rules = options.getRules ? options.getRules() : readLocalRules();
    const scenarios = options.getScenarios ? options.getScenarios() : readScenarioPacks();
    const state = options.getState ? options.getState() : {};
    const topology = computeTopology(rules, scenarios, state);

    if (url.pathname === "/api/topology") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(topology));
      return;
    }

    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(workbenchPage(topology));
  });

  server.listen({ port, host });
  return server;
}
