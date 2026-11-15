// Physical evidence gate verifier: ensures device/hardware evidence is present and authentic.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export type EvidenceResult = {
  valid: boolean;
  reason?: string;
  hash?: string;
};

export function verifyEvidence(evidenceFile: string, expectedHash?: string): EvidenceResult {
  if (!existsSync(evidenceFile)) {
    return { valid: false, reason: `缺少物理证据快照文件：${evidenceFile}` };
  }
  const content = readFileSync(evidenceFile);
  const actualHash = createHash("sha256").update(content).digest("hex");
  if (expectedHash && actualHash !== expectedHash) {
    return { valid: false, reason: `证据哈希不匹配：期望 ${expectedHash}，实际 ${actualHash}` };
  }
  return { valid: true, hash: actualHash };
}

if (import.meta.main) {
  const [file, hash] = process.argv.slice(2);
  if (!file) {
    console.error("用法：node verify-evidence.ts <证据文件路径> [期望哈希]");
    process.exit(1);
  }
  const result = verifyEvidence(file, hash);
  if (!result.valid) {
    console.error(`门禁拦截：${result.reason}`);
    process.exit(1);
  }
  console.log(`门禁通过，证据指纹：${result.hash}`);
}
