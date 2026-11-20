// Persistent admission policies. All writes are facts in the same transaction that claims work.
import { Conflict, InputError, NotFound } from "./errors.ts";
import { rows, type View, type Row, type Change, type Table } from "./evolve.ts";
import { sourceOf } from "./query.ts";
import type { Rules } from "./rules.ts";
import type { Result } from "../protocol/validate.ts";

type Draft = { view: View; rules: Rules; now: number; at: string; changes: Change[] };
const object = (v: any): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v: any) => Number.isSafeInteger(v) && v > 0;
function write(d: Draft, table: Table, key: string | number, row: Row) {
  d.changes.push({ table, key: String(key), row });
  d.view.set(table, String(key), row);
  return row;
}
export function connection(view: View, kind: string, name: string): Row {
  return view.get("controls", `${kind}:${name}`) ?? { id: `${kind}:${name}`, kind, name, enabled: true };
}
export function setConnection(d: Draft, kind: string, name: string, given: unknown) {
  const fields: Record<string, string[]> = {
    source: ["enabled", "perMinute", "maxQueued"],
    channel: ["enabled", "perMinute"],
    agent: ["enabled", "perMinute", "perDay", "maxActive", "perRunMinutes", "pool"],
    pool: ["enabled", "perMinute", "perDay", "maxActive", "perRunMinutes"],
    global: ["enabled", "perMinute", "perDay", "maxActive", "perRunMinutes"],
  };
  if (!fields[kind] || typeof name !== "string" || !name || name.length > 100)
    throw new InputError("无效的连接类型或编号");
  const known =
    kind === "source"
      ? name === "schedule" || d.rules.sources[name]
      : kind === "agent"
        ? d.rules.agents[name]
        : kind === "channel"
          ? d.rules.channels[name]
          : kind === "global"
            ? name === "execution"
            : true;
  if (!known) throw new NotFound("连接尚未登记");
  if (!object(given)) throw new InputError("连接设置要是对象");
  for (const [key, value] of Object.entries(given)) {
    if (!fields[kind].includes(key)) throw new InputError(`不支持设置 ${key}`);
    if (
      key === "enabled"
        ? typeof value !== "boolean"
        : key === "pool"
          ? value !== null && (typeof value !== "string" || !value || value.length > 100)
          : value !== null && !count(value)
    )
      throw new InputError(`${key} 的值不合法`);
  }
  return write(d, "controls", `${kind}:${name}`, { ...connection(d.view, kind, name), ...given, updatedAt: d.at });
}
function windowCount(c: Row, span: "minute" | "day", now: number) {
  return now < (c[`${span}At`] ?? 0) + (span === "minute" ? 60000 : 86400000) ? (c[`${span}Count`] ?? 0) : 0;
}
export function connectionReason(c: Row, now: number) {
  if (!c.enabled) return "已停用";
  if (c.perMinute && windowCount(c, "minute", now) >= c.perMinute) return "达到每分钟上限";
  if (c.perDay && windowCount(c, "day", now) >= c.perDay) return "达到 24 小时额度";
  return null;
}
export function consume(d: Draft, c: Row) {
  if (!d.view.get("controls", c.id)) return;
  const next = { ...c };
  for (const [span, duration] of [
    ["minute", 60000],
    ["day", 86400000],
  ] as const) {
    const current = d.now < (c[`${span}At`] ?? 0) + duration;
    next[`${span}At`] = current ? c[`${span}At`] : d.now;
    next[`${span}Count`] = (current ? (c[`${span}Count`] ?? 0) : 0) + 1;
  }
  write(d, "controls", c.id, next);
}
export function sourceReason(d: Draft, source: string) {
  const c = connection(d.view, "source", source);
  const reason = connectionReason(c, d.now);
  if (reason) return reason;
  if (
    c.maxQueued &&
    rows(d.view, "runs", { state: "queued" }).filter((r) => sourceOf(d.view, r.id) === source).length >= c.maxQueued
  )
    return "达到待处理上限";
  return null;
}
export const matterFor = (view: View, rule: string) => rows(view, "matters").find((m) => Object.hasOwn(m.rules, rule));
export function executionControls(d: Draft, agent: string) {
  const local = connection(d.view, "agent", agent);
  return [
    connection(d.view, "global", "execution"),
    local,
    ...(local.pool ? [connection(d.view, "pool", local.pool)] : []),
  ];
}
export function admissionReason(d: Draft, run: Row, agent: string) {
  const rule = d.rules.rules.find((r) => r.name === run.rule);
  if (rule && !("source" in rule.when) && rule.emits && !connection(d.view, "source", rule.emits.source).enabled)
    return "采集目标消息源已停用";
  const source = connection(d.view, "source", sourceOf(d.view, run.id));
  if (!source.enabled) return "消息源已停用";
  for (const c of executionControls(d, agent)) {
    const reason = connectionReason(c, d.now);
    if (reason) return `${c.name}：${reason}`;
    if (!c.maxActive) continue;
    const used = rows(d.view, "runs", { state: ["claimed", "unknown"] }).filter(
      (r) =>
        c.kind === "global" ||
        (c.kind === "agent" ? r.agent === agent : connection(d.view, "agent", r.agent).pool === c.name),
    ).length;
    if (c.maxActive && used >= c.maxActive) return `${c.name}：达到并发上限`;
  }
  const m = matterFor(d.view, run.rule);
  if (!m) return null;
  if (m.status === "running") return "事项已有执行，或上次执行尚未结算";
  if (m.spent.starts >= m.budget.maxStarts || m.spent.ms >= m.budget.maxMs) return "事项累计预算已用完";
  if (["ready", "ready_for_review"].includes(m.status) && m.readyRun === run.id) return null;
  return `事项未满足续跑条件：${m.wakeCondition}`;
}
export function reserve(d: Draft, run: Row, agent: string) {
  const controls = executionControls(d, agent);
  controls.forEach((c) => consume(d, c));
  const limits = controls.filter((c) => c.perRunMinutes).map((c) => c.perRunMinutes * 60000);
  const m = matterFor(d.view, run.rule);
  if (m) {
    const allowance = Math.min(m.budget.perRunMs, m.budget.maxMs - m.spent.ms, ...limits);
    limits.push(allowance);
    write(d, "matters", m.id, {
      ...m,
      status: "running",
      activeRun: run.id,
      readyRun: null,
      spent: { ...m.spent, starts: m.spent.starts + 1, ms: m.spent.ms + allowance },
      updatedAt: d.at,
    });
    write(d, "runs", run.id, {
      ...d.view.get("runs", run.id),
      matter_id: m.id,
      allowance_ms: allowance,
      settled: false,
    });
  }
  const bounded = controls.some((c) => d.view.get("controls", c.id)) || !!m;
  if (bounded)
    write(d, "runs", run.id, {
      ...d.view.get("runs", run.id),
      governed: true,
      deadline: limits.length ? d.now + Math.min(...limits) : null,
    });
}
export function settle(d: Draft, run: Row, result: Result) {
  if (!run.matter_id || run.settled) return;
  const m = d.view.get("matters", run.matter_id)!;
  const failed = result.outcome === "failed" || result.outcome === "cancelled" || run.cancel_at;
  const elapsed = failed ? run.allowance_ms : Math.max(0, d.now - Date.parse(run.claimed_at));
  const requested = result.matter?.status;
  const status =
    failed || (requested === "ready_for_review" && (m.rules[run.rule] !== "work" || !result.matter?.candidate))
      ? "needs_attention"
      : (requested ?? "needs_attention");
  const spent = { ...m.spent, ms: m.spent.ms - run.allowance_ms + elapsed };
  for (const key of ["input", "output", "cached", "cost"] as const)
    if (result.usage?.[key] !== undefined) spent[key] = (spent[key] ?? 0) + result.usage[key]!;
  if (result.usage?.input === undefined || result.usage.output === undefined)
    spent.missingUsage = (spent.missingUsage ?? 0) + 1;
  if (result.usage?.cost === undefined) spent.missingCost = (spent.missingCost ?? 0) + 1;
  write(d, "matters", m.id, {
    ...m,
    status,
    activeRun: null,
    spent,
    candidate: result.matter?.candidate ?? m.candidate,
    summary: result.matter?.summary ?? result.error ?? result.summary ?? "本轮没有交回事项结论",
    updatedAt: d.at,
  });
  write(d, "runs", run.id, { ...d.view.get("runs", run.id), settled: true });
}
export function setMatter(d: Draft, id: string, given: unknown) {
  if (!/^[a-z0-9][a-z0-9_.-]{0,99}$/.test(id) || !object(given)) throw new InputError("无效的事项");
  const old = d.view.get("matters", id);
  if (old?.status === "running") throw new Conflict("事项仍在执行，先停止或等待收尾");
  const allowed = ["title", "goal", "wakeCondition", "rules", "budget", "baseline", "summary", "status"];
  if (Object.keys(given).some((k) => !allowed.includes(k))) throw new InputError("不认识的事项字段");
  if (old && given.baseline !== undefined) throw new Conflict("累计用量不能重新导入或清零");
  const m: Row = { ...old, ...given, id };
  for (const k of ["title", "goal", "wakeCondition"])
    if (typeof m[k] !== "string" || !m[k].trim() || m[k].length > 2000) throw new InputError(`${k} 要是非空文字`);
  if (
    !object(m.rules) ||
    !Object.keys(m.rules).length ||
    Object.entries(m.rules).some(
      ([name, stage]) => !d.rules.rules.some((r) => r.name === name) || !["work", "review"].includes(String(stage)),
    )
  )
    throw new InputError("事项规则或步骤不合法");
  if (
    rows(d.view, "matters").some(
      (other) => other.id !== id && Object.keys(m.rules).some((r) => Object.hasOwn(other.rules, r)),
    )
  )
    throw new Conflict("一条规则只能绑定一个事项");
  if (
    !object(m.budget) ||
    Object.keys(m.budget).sort().join() !== "maxMs,maxStarts,perRunMs" ||
    !Object.values(m.budget).every(count)
  )
    throw new InputError("事项预算要包含正整数 maxStarts、maxMs、perRunMs");
  if (
    given.status !== undefined &&
    !["waiting_evidence", "needs_attention", "awaiting_verification", "resolved"].includes(given.status)
  )
    throw new InputError("用专用续跑入口登记新证据，不能直接开启事项");
  if (
    given.baseline !== undefined &&
    (!object(given.baseline) ||
      Object.values(given.baseline).some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0))
  )
    throw new InputError("历史用量要是非负数字");
  const { baseline, ...rest } = m;
  return write(d, "matters", id, {
    ...rest,
    status: m.status ?? "waiting_evidence",
    spent: old?.spent ?? { starts: 0, ms: 0, ...baseline },
    evidenceKeys: old?.evidenceKeys ?? [],
    updatedAt: d.at,
  });
}
export function governanceState(view: View, rules: Rules) {
  const items = (["source", "agent", "channel"] as const).flatMap((kind) => {
    const entries =
      kind === "source"
        ? { ...rules.sources, schedule: { name: "定时" } }
        : kind === "agent"
          ? rules.agents
          : rules.channels;
    return Object.entries(entries).map(([id, info]) => ({
      ...connection(view, kind, id),
      label: info.name,
      plugin:
        kind === "agent" ? rules.agents[id].use : kind === "source" ? (rules.sources[id]?.adapter ?? "events") : id,
      rules: rules.rules
        .filter((r) =>
          kind === "agent"
            ? r.to === id
            : kind === "source"
              ? ("source" in r.when ? r.when.source : "schedule") === id
              : (r.channels ?? rules.defaultChannels ?? Object.keys(rules.channels)).includes(id),
        )
        .map((r) => r.name),
    }));
  });
  return {
    connections: [...items, connection(view, "global", "execution"), ...rows(view, "controls", { kind: "pool" })],
    matters: rows(view, "matters"),
  };
}

export function releaseQueuedMatter(d: Draft, run: Row) {
  const m = matterFor(d.view, run.rule);
  if (m && m.readyRun === run.id)
    write(d, "matters", m.id, {
      ...m,
      readyRun: null,
      status: "needs_attention",
      summary: "获准的排队任务已取消；登记新证据后可重新安排",
      updatedAt: d.at,
    });
}
export type EvidenceGate = {
  hash?: string;
  expectedHash?: string;
  verified?: boolean;
};

export type QuotaPolicy = {
  maxAttempts?: number;
  maxDurationMs?: number;
  blockedIsTerminal?: boolean;
};

export function evaluateEvidenceGate(gate?: EvidenceGate): { allowed: boolean; reason?: string } {
  if (!gate) return { allowed: true };
  if (gate.verified === false) {
    return { allowed: false, reason: "物理门禁未通过：证据校验失败" };
  }
  if (gate.expectedHash && gate.hash && gate.hash !== gate.expectedHash) {
    return { allowed: false, reason: `物理门禁未通过：快照哈希不一致（期望 ${gate.expectedHash}，实际 ${gate.hash}）` };
  }
  return { allowed: true };
}

export function evaluateQuota(
  run: { attempts: number; claimed_at?: string | null },
  policy?: QuotaPolicy,
  now?: number,
): { allowed: boolean; terminal: boolean; reason?: string } {
  const maxAttempts = policy?.maxAttempts ?? 10;
  if (run.attempts >= maxAttempts) {
    return {
      allowed: false,
      terminal: true,
      reason: `连续 ${maxAttempts} 次没跑成，触发配额上限熔断`,
    };
  }

  if (policy?.maxDurationMs && run.claimed_at && now) {
    const startTime = Date.parse(run.claimed_at);
    if (!Number.isNaN(startTime) && now - startTime > policy.maxDurationMs) {
      return {
        allowed: false,
        terminal: true,
        reason: `任务执行总时长超过配额上限（${policy.maxDurationMs}ms），触发超时熔断`,
      };
    }
  }

  return { allowed: true, terminal: false };
}

export function isTerminalBlock(result: { error?: string | null; outcome?: string }): boolean {
  if (result.outcome === "blocked") return true;
  const err = (result.error ?? "").toLowerCase();
  return (
    err.includes("物理门禁") ||
    err.includes("blocked") ||
    err.includes("terminal") ||
    err.includes("阻断") ||
    err.includes("硬件缺失") ||
    err.includes("无真机环境")
  );
}
