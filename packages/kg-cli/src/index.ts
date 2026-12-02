import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { runCli } from "./run.js";
import type { CliIo } from "./types.js";

function safeRealpath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function createNodeCliIo(): CliIo {
  const selfFile = safeRealpath(fileURLToPath(import.meta.url));
  const scriptPath = process.argv[1] ? safeRealpath(process.argv[1]) : selfFile;
  return {
    stdout: (text) => { process.stdout.write(text); },
    stderr: (text) => { process.stderr.write(text); },
    readStdin: readProcessStdin,
    isTty: Boolean(process.stdout.isTTY),
    cwd: process.cwd(),
    env: process.env,
    scriptPath,
    execSelf: (args, extraEnv) => {
      const res = spawnSync(process.execPath, [scriptPath, ...args], {
        stdio: "inherit",
        env: { ...process.env, ...extraEnv },
      });
      return res.status ?? 1;
    },
    runExternal: (cmd, args) => {
      const res = spawnSync(cmd, args, { encoding: "utf8" });
      return {
        status: res.status ?? 1,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
      };
    },
    now: () => Date.now(),
    fetchImpl: fetch,
  };
}

export async function runMain(): Promise<void> {
  const code = await runCli(process.argv.slice(2), createNodeCliIo());
  process.exitCode = code;
}

function isRunningAsEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  const selfReal = safeRealpath(fileURLToPath(import.meta.url)).replace(/\\/g, "/").toLowerCase();
  const argReal = safeRealpath(process.argv[1]).replace(/\\/g, "/").toLowerCase();
  return selfReal === argReal;
}

if (isRunningAsEntrypoint()) {
  void runMain();
}
