#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import type { LogEntry } from "@gemini-web-mcp/protocol";
import { loadRuntimeConfig } from "./config.js";
import { HubServer } from "./hub.js";

function appendLog(logPath: string, entry: LogEntry): void {
  const line = `[${entry.ts}] [${entry.level.toUpperCase()}] [${entry.event}] ${entry.message}${
    entry.requestId ? ` (requestId=${entry.requestId})` : ""
  }\n`;
  process.stderr.write(line);
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    fs.appendFileSync(logPath, line, "utf8");
  } catch {
    // Ignore file log write errors to keep the daemon running.
  }
}

async function main(): Promise<void> {
  const config = loadRuntimeConfig();
  fs.mkdirSync(config.configDir, { recursive: true, mode: 0o700 });

  const hub = new HubServer({
    config,
    logger: (entry) => appendLog(config.logPath, entry)
  });

  await hub.start();
  fs.writeFileSync(config.pidPath, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });

  const shutdown = async (signalName: string): Promise<void> => {
    appendLog(config.logPath, {
      ts: new Date().toISOString(),
      level: "info",
      event: "daemon_shutdown",
      message: `Received ${signalName}. Stopping hub server.`
    });
    try {
      if (fs.existsSync(config.pidPath)) {
        const currentPid = fs.readFileSync(config.pidPath, "utf8").trim();
        if (currentPid === String(process.pid)) {
          fs.unlinkSync(config.pidPath);
        }
      }
    } catch {
      // Ignore PID cleanup errors.
    }
    await hub.close();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((err) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`Fatal daemon error: ${message}\n`);
  process.exit(1);
});
