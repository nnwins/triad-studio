import { spawn } from "node:child_process";

export interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
}

export function runProcess(bin: string, args: string[], options: {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Written to stdin, which is otherwise closed. */
  input?: string;
}): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: options.cwd, ...(options.env ? { env: options.env } : {}),
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    if (options.input !== undefined) {
      child.stdin!.on("error", () => { /* reported through close/error below */ });
      child.stdin!.end(options.input);
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = options.timeoutMs ? setTimeout(() => child.kill("SIGTERM"), options.timeoutMs) : undefined;
    const finish = (result: ProcessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout!.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr!.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => finish({ code: null, stdout, stderr, spawnError: err.message }));
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });
}
