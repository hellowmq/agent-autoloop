import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

async function readOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
}

export async function readTaskResult(home: string, run: { id: number; state: string }) {
  if (!["done", "nothing"].includes(run.state)) return { body: "" };
  const runsDir = join(home, "worker", "runs");
  let folders;
  try {
    folders = await readdir(runsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { body: "" };
    throw error;
  }
  const attempts = folders
    .filter((name) => new RegExp(`^${run.id}-[1-9][0-9]*$`).test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  if (!attempts.length) return { body: "" };
  const directory = join(runsDir, attempts[0]);
  let outputs;
  try {
    outputs = (await readdir(directory)).filter((name) => /^stdout-[1-9][0-9]*\.log$/.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { body: "" };
    throw error;
  }
  const latest = outputs.sort((a, b) => Number.parseInt(b.slice(7), 10) - Number.parseInt(a.slice(7), 10))[0];
  if (!latest) return { body: "" };

  const log = await readOptional(join(directory, latest));
  let body = "";
  for (const line of log.split("\n")) {
    try {
      const message = JSON.parse(line);
      if (message?.type === "item.completed" && message.item?.type === "agent_message")
        body = typeof message.item.text === "string" ? message.item.text : body;
      if (message?.finished === true && typeof message.text === "string") body = message.text;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return { body: body.replace(/\n?^[ \t]*```agent-autoloop[^\n]*\n[\s\S]*?^[ \t]*```[ \t]*$/gm, "").trim() };
}
