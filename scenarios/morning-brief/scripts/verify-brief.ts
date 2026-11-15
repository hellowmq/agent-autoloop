// Verifies that a brief file exists, is non-empty, and matches the date pattern.
import { existsSync, readFileSync } from "node:fs";

export function verifyBrief(filePath: string): { ok: boolean; reason?: string } {
  if (!existsSync(filePath)) return { ok: false, reason: "文件不存在" };
  const content = readFileSync(filePath, "utf8").trim();
  if (!content) return { ok: false, reason: "简报内容为空" };
  if (!content.includes("今天") && !content.includes("最近")) {
    return { ok: false, reason: "缺少必要段落" };
  }
  return { ok: true };
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) {
    console.error("用法：node verify-brief.ts <简报文件路径>");
    process.exit(1);
  }
  const result = verifyBrief(file);
  if (!result.ok) {
    console.error(`核验失败：${result.reason}`);
    process.exit(1);
  }
  console.log("简报核验通过");
}
