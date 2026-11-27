import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Config } from "../host/config.ts";
import { HOME, RULES_FILE } from "../host/home.ts";
import type { stateOf } from "../host/runtime.ts";
import { computeTopology, renderSvg } from "../host/workbench.ts";
import { readTaskResult } from "./results.ts";

const host = "127.0.0.1";
const taskEvents = new Map([
  ["codex", "workbench.codex"],
  ["antigravity", "workbench.antigravity"],
]);
const files = new Map([
  ["/", ["index.html", "text/html"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]],
]);

function send(response: ServerResponse, status: number, type: string, body: string) {
  response.writeHead(status, {
    "Content-Type": `${type}; charset=utf-8`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  response.end(body);
}

const json = (response: ServerResponse, status: number, value: unknown) =>
  send(response, status, "application/json", JSON.stringify(value));

class RequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function hub<T>(path: string, { body, source = false }: { body?: unknown; source?: boolean } = {}): Promise<T> {
  const config = JSON.parse(await readFile(join(HOME, "config.json"), "utf8")) as Config;
  const url = new URL(path, config.url);
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new RequestError(400, "工作台需要连接本机的 Agent Autoloop 中台。");
  }
  const key = source ? config.source?.key : config.owner;
  if (!key) throw new RequestError(400, "本机配置缺少工作台所需的密钥。");
  const upstream = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    method: body === undefined ? "GET" : "POST",
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  const result = await upstream.json();
  if ([400, 404, 409].includes(upstream.status)) {
    throw new RequestError(upstream.status, typeof result.error === "string" ? result.error : "中台拒绝了这次请求。");
  }
  if (!upstream.ok) throw new Error(`Agent Autoloop returned ${upstream.status}`);
  return result;
}

async function state(before: string | null = null) {
  const { seq, now, timezone, totals, cards, agents, lines, runs, nextBefore, connections, matters } = await hub<
    ReturnType<typeof stateOf>
  >(before ? `/v1/state?before=${before}` : "/v1/state");
  const dispatchAgents = [...taskEvents].flatMap(([id, type]) => {
    const line = lines.find(({ source, types, paused }) => source === "local" && !paused && types.includes(type));
    const agent = agents.find((item) => item.id === line?.agent);
    return agent ? [{ id, name: agent.name }] : [];
  });
  return {
    seq,
    now,
    timezone,
    totals,
    nextBefore,
    matters,
    connections,
    dispatchAgents,
    cards: cards.map(({ id, title, text, options, rule }) => ({ id, title, text, options, rule })),
    agents: agents.map(({ id, name, online }) => ({ id, name, online })),
    lines: lines.map(({ name, agent, source, types, every, next, paused }) => ({
      name,
      agent,
      source,
      types,
      every,
      next,
      paused: Boolean(paused),
    })),
    runs: runs.map(
      ({
        id,
        rule,
        agent,
        state,
        summary,
        error,
        events,
        createdAt,
        claimedAt,
        finishedAt,
        notBefore,
        attempts,
        stopping,
        blocked,
        autoStop,
      }) => ({
        id,
        rule,
        agent,
        state,
        summary,
        error,
        events,
        createdAt,
        claimedAt,
        finishedAt,
        notBefore,
        attempts,
        stopping,
        blocked,
        autoStop,
      }),
    ),
  };
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 24_000) throw new RequestError(413, "任务内容过长。");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new RequestError(400, "请提交有效的任务数据。");
  }
}

async function dispatchTask({ agent, prompt, title, id }: Record<string, unknown>) {
  const type = typeof agent === "string" ? taskEvents.get(agent) : undefined;
  if (!type) throw new RequestError(400, "请选择已配置的接单 Agent。");
  if (
    typeof title !== "string" ||
    !title.trim() ||
    [...title.trim()].length > 80 ||
    typeof prompt !== "string" ||
    !prompt.trim() ||
    [...prompt.trim()].length > 4000 ||
    typeof id !== "string" ||
    !/^[a-f0-9-]{36}$/.test(id)
  ) {
    throw new RequestError(400, "请填写任务名称和内容，长度上限分别为 80 和 4000 个字符。");
  }
  const issued = await hub<{ event: number; routed: string[] }>("/v1/events", {
    source: true,
    body: { id: `workbench:${id}`, subject: `task-${id}`, type, summary: title.trim(), detail: prompt.trim() },
  });
  if (!issued.routed?.length) throw new RequestError(409, "派单规则暂不可用，请检查任务规则。");
  const result = await hub<{ runs: { run: number }[] }>(`/v1/events/${issued.event}`, { source: true });
  const run = result.runs.at(-1)?.run;
  if (!run) throw new RequestError(409, "已记录任务，暂时没有运行轮次。请刷新后查看。");
  return { run };
}

export function serveDashboard(port = 3351) {
  const server = createServer(async (request, response) => {
    const address = server.address();
    if (!address || typeof address === "string") return json(response, 503, { error: "工作台正在启动。" });
    const hosts = [`${host}:${address.port}`, `localhost:${address.port}`];
    const origin = hosts.map((value) => `http://${value}`);
    if (!hosts.includes(request.headers.host ?? "") || request.headers["sec-fetch-site"] === "cross-site") {
      return json(response, 403, { error: "请从本机地址打开工作台。" });
    }
    const url = new URL(request.url ?? "/", origin[0]);
    const connection = /^\/api\/connections\/(source|agent|channel|pool|global)\/([^/]+)$/.exec(url.pathname);
    const resultId = /^\/api\/result\/([1-9][0-9]{0,14})$/.exec(url.pathname)?.[1];
    try {
      if (request.method === "POST" && (connection || url.pathname === "/api/tasks")) {
        if (
          !origin.includes(request.headers.origin ?? "") ||
          request.headers["content-type"]?.split(";")[0] !== "application/json"
        ) {
          return json(response, 403, { error: "请从本机工作台提交。" });
        }
        const body = await readBody(request);
        if (connection) {
          return json(response, 200, await hub(`/v1/connections/${connection[1]}/${connection[2]}`, { body }));
        }
        return json(response, 202, await dispatchTask(body));
      }
      if (request.method !== "GET") return json(response, 405, { error: "此地址不支持该操作。" });
      const asset = files.get(url.pathname);
      if (asset) return send(response, 200, asset[1], await readFile(join(import.meta.dirname, asset[0]), "utf8"));
      if (url.pathname === "/healthz") return json(response, 200, { ok: true, port: address.port });
      if (url.pathname === "/api/topology") {
        const { runs } = await state();
        const rules = JSON.parse(await readFile(RULES_FILE, "utf8"));
        const topology = computeTopology(rules, [], { runs });
        return json(response, 200, { topology, svg: renderSvg(topology, false) });
      }
      if (url.pathname === "/api/state") {
        const before = url.searchParams.get("before");
        if (before && !/^[1-9][0-9]{0,14}$/.test(before)) return json(response, 400, { error: "无效的页码。" });
        return json(response, 200, await state(before));
      }
      if (resultId) {
        const { runs } = await state(String(Number(resultId) + 1));
        const run = runs.find((item) => item.id === Number(resultId));
        if (!run) return json(response, 404, { error: "未找到这轮记录。" });
        return json(response, 200, await readTaskResult(HOME, run));
      }
      if (url.pathname === "/favicon.ico") return send(response, 204, "text/plain", "");
      return json(response, 404, { error: "未找到页面。" });
    } catch (error) {
      if (error instanceof RequestError) return json(response, error.status, { error: error.message });
      console.error(error instanceof Error ? error.message : String(error));
      const message =
        request.method === "POST"
          ? "暂时无法确认操作结果，请刷新核对。"
          : url.pathname === "/api/state"
            ? "暂时连不上 Agent Autoloop。"
            : "暂时读不到结果。";
      return json(response, 503, { error: message });
    }
  });
  return server.listen(port, host);
}
