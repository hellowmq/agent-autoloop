// Governance: deterministic verification of physical evidence gates, matter quotas and circuit breakers.
// Pure kernel module: no network, no clock, no product names, no entropy.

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
