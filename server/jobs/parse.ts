import fs from "node:fs";
import path from "node:path";

import { parseCodexJobConversation, type ParsedConversation } from "../streamParser.js";
import { parseAgyJobConversation } from "./agyParse.js";
import { jobDir, type JobMeta } from "./store.js";

type JobParser = (dir: string, id: string) => ParsedConversation;

const parsers: Record<string, JobParser> = {
  codex: parseCodexJobConversation,
  agy: parseAgyJobConversation
};

export function parseJobConversation(id: string): ParsedConversation {
  const dir = jobDir(id);
  let provider: string | undefined;
  try {
    provider = (JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")) as JobMeta).provider;
  } catch { /* The Codex parser reports a missing record. */ }
  const parse = (provider && parsers[provider]) || parsers.codex;
  return parse(dir, id);
}
