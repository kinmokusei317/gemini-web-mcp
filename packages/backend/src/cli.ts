#!/usr/bin/env node
import fs from "node:fs";
import { ensureToken } from "./auth.js";
import { loadRuntimeConfig } from "./config.js";
import { HubCommandError } from "./executor.js";
import { HubClient } from "./hub-client.js";

function printUsage(): void {
  const lines = [
    "Usage: gemini-web-mcp <command> [options]",
    "",
    "Commands:",
    "  status                               Show hub and extension status",
    "  ask <prompt> [options]               Send a prompt to Gemini Web",
    "    --new                              Start a new Gemini chat",
    "    --new-tab                          Open a new browser tab",
    "    --focus                            Focus the target browser tab",
    "    --model <name>                     Select Gemini Web model or alias",
    "    --thinking-level <level>           Select thinking level (low, medium, high)",
    "    --effort <level>                   Alias for --thinking-level",
    "    --url <chatUrl>                    Target a specific chat URL",
    "    --tab <tabId>                      Target a specific browser tab ID",
    "    --timeout <seconds>                Set timeout in seconds (default: 180)",
    "    --thoughts                         Include Gemini thoughts if available",
    "  new-chat [options]                   Start a new chat in Gemini Web",
    "    --model <name> --thinking-level <level> --tab <tabId> --new-tab --focus",
    "  models [--url <url>] [--tab <id>]    List available Gemini models",
    "  select-model [options]               Select model and thinking level",
    "  read [--url <url>] [--tab <id>] [--last <n>] [--thoughts]  Read chat messages",
    "  stop [--url <url>] [--tab <id>]      Stop the active generation",
    "  inspect [--url <url>] [--tab <id>]   Run DOM selector diagnostics",
    "  task-start <prompt> [--focus] [--timeout <seconds>]  Start an explicit Gemini Web Task",
    "  task-status --url <taskRef> [--tab <id>] [--no-open]  Read task status without clicking",
    "  task-result --url <taskRef> [--tab <id>] [--no-open]   Read gated task result without clicking",
    "  token                                Print the local auth token path and value",
    "  daemon <start|stop|status>           Manage the background hub daemon"
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function getOptionValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

function collectPositionalArgs(args: string[], valueFlags: string[]): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    if (valueFlags.includes(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      continue;
    }
    result.push(arg);
  }
  return result;
}

async function handleDaemon(action: string | undefined): Promise<void> {
  const config = loadRuntimeConfig();
  const client = new HubClient({ config, autoStart: false });

  if (action === "status") {
    const health = await client.checkHealth(1500);
    if (!health) {
      process.stdout.write("Daemon status: stopped\n");
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `Daemon status: running (pid=${health.pid}, extensionConnected=${health.extensionConnected})\n`
    );
    return;
  }

  if (action === "start") {
    const starter = new HubClient({ config, autoStart: true });
    await starter.ensureDaemon();
    const health = await starter.checkHealth(1500);
    process.stdout.write(`Daemon started (pid=${health?.pid ?? "unknown"}).\n`);
    return;
  }

  if (action === "stop") {
    if (!fs.existsSync(config.pidPath)) {
      process.stdout.write("No daemon PID file found.\n");
      return;
    }
    const rawPid = fs.readFileSync(config.pidPath, "utf8").trim();
    const pid = Number.parseInt(rawPid, 10);
    if (!Number.isInteger(pid) || pid <= 0) {
      process.stdout.write("Invalid daemon PID file.\n");
      return;
    }
    try {
      process.kill(pid, "SIGTERM");
      process.stdout.write(`Sent SIGTERM to daemon pid ${pid}.\n`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stdout.write(`Failed to stop daemon pid ${pid}: ${msg}\n`);
    }
    return;
  }

  printUsage();
  process.exitCode = 1;
}

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return;
  }

  if (command === "token") {
    const config = loadRuntimeConfig();
    const token = ensureToken(config.tokenPath);
    process.stdout.write(`Token file: ${config.tokenPath}\nToken: ${token}\n`);
    return;
  }

  if (command === "daemon") {
    await handleDaemon(rest[0]);
    return;
  }

  const client = new HubClient({ autoStart: true });

  if (command === "status") {
    const status = await client.status();
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return;
  }

  if (command === "task-start") {
    const focusTab = rest.includes("--focus");
    const timeoutRaw = getOptionValue(rest, "--timeout");
    const positional = collectPositionalArgs(rest, ["--timeout"]);
    const prompt = positional.join(" ").trim();
    if (!prompt) {
      process.stderr.write("Error: Provide non-empty task instructions.\n");
      process.exitCode = 1;
      return;
    }
    const result = await client.taskStart({
      prompt,
      focusTab,
      timeoutMs: timeoutRaw ? Number.parseInt(timeoutRaw, 10) * 1000 : undefined
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "task-status" || command === "task-result") {
    const taskRef = getOptionValue(rest, "--url");
    const tabRaw = getOptionValue(rest, "--tab");
    const timeoutRaw = getOptionValue(rest, "--timeout");
    if (!taskRef) {
      process.stderr.write("Error: Provide --url with the exact taskRef returned by task-start.\n");
      process.exitCode = 1;
      return;
    }
    const payload = {
      taskRef,
      tabId: tabRaw ? Number.parseInt(tabRaw, 10) : undefined,
      timeoutMs: timeoutRaw ? Number.parseInt(timeoutRaw, 10) * 1000 : undefined,
      openMissingTab: !rest.includes("--no-open")
    };
    const result =
      command === "task-status" ? await client.taskStatus(payload) : await client.taskResult(payload);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "ask") {
    const newChat = rest.includes("--new");
    const openNewTab = rest.includes("--new-tab");
    const focusTab = rest.includes("--focus");
    const includeThoughts = rest.includes("--thoughts");
    const model = getOptionValue(rest, "--model");
    const thinkingLevel =
      getOptionValue(rest, "--thinking-level") ?? getOptionValue(rest, "--effort");
    const chatUrl = getOptionValue(rest, "--url");
    const tabRaw = getOptionValue(rest, "--tab");
    const timeoutRaw = getOptionValue(rest, "--timeout");
    const positional = collectPositionalArgs(rest, [
      "--model",
      "--thinking-level",
      "--effort",
      "--url",
      "--tab",
      "--timeout"
    ]);
    const prompt = positional.join(" ").trim();

    if (!prompt) {
      process.stderr.write("Error: Provide a non-empty prompt.\n");
      process.exitCode = 1;
      return;
    }

    const result = await client.ask({
      prompt,
      model,
      thinkingLevel,
      newChat,
      openNewTab,
      focusTab,
      chatUrl,
      tabId: tabRaw ? Number.parseInt(tabRaw, 10) : undefined,
      timeoutMs: timeoutRaw ? Number.parseInt(timeoutRaw, 10) * 1000 : undefined,
      includeThoughts
    });

    if (includeThoughts && result.thoughts) {
      process.stdout.write(`## Thoughts\n\n${result.thoughts}\n\n## Answer\n\n`);
    }
    const footerLines = [
      "---",
      `Chat URL: ${result.chatUrl}`,
      `Tab ID: ${result.tabId}`,
      `Duration: ${result.durationMs} ms`
    ];
    if (result.selectedModel) {
      footerLines.push(`Model: ${result.selectedModel}`);
    }
    if (result.activeMode) {
      footerLines.push(`Active Mode: ${result.activeMode}`);
    }
    if (result.selectedThinkingLevel !== undefined) {
      footerLines.push(
        `Thinking Level: ${result.selectedThinkingLevel} (applied=${Boolean(result.thinkingLevelApplied)})`
      );
    }
    if (result.modelNote) {
      footerLines.push(`Model Note: ${result.modelNote}`);
    }
    process.stdout.write(`${result.answer}\n\n${footerLines.join("\n")}\n`);
    return;
  }

  if (command === "new-chat") {
    const openNewTab = rest.includes("--new-tab");
    const focusTab = rest.includes("--focus");
    const model = getOptionValue(rest, "--model");
    const thinkingLevel =
      getOptionValue(rest, "--thinking-level") ?? getOptionValue(rest, "--effort");
    const tabRaw = getOptionValue(rest, "--tab");
    const result = await client.newChat({
      model,
      thinkingLevel,
      openNewTab,
      focusTab,
      tabId: tabRaw ? Number.parseInt(tabRaw, 10) : undefined
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "models") {
    const chatUrl = getOptionValue(rest, "--url");
    const tabRaw = getOptionValue(rest, "--tab");
    const result = await client.listModels({
      chatUrl,
      tabId: tabRaw ? Number.parseInt(tabRaw, 10) : undefined
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "select-model") {
    const model = getOptionValue(rest, "--model");
    const thinkingLevel =
      getOptionValue(rest, "--thinking-level") ?? getOptionValue(rest, "--effort");
    const chatUrl = getOptionValue(rest, "--url");
    const tabRaw = getOptionValue(rest, "--tab");
    const positional = collectPositionalArgs(rest, [
      "--model",
      "--thinking-level",
      "--effort",
      "--url",
      "--tab"
    ]);
    const effectiveModel = model ?? positional[0];
    const result = await client.selectModel({
      model: effectiveModel,
      thinkingLevel,
      chatUrl,
      tabId: tabRaw ? Number.parseInt(tabRaw, 10) : undefined
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "read") {
    const chatUrl = getOptionValue(rest, "--url");
    const lastRaw = getOptionValue(rest, "--last");
    const tabRaw = getOptionValue(rest, "--tab");
    const includeThoughts = rest.includes("--thoughts");
    const result = await client.readChat({
      chatUrl,
      tabId: tabRaw ? Number.parseInt(tabRaw, 10) : undefined,
      lastN: lastRaw ? Number.parseInt(lastRaw, 10) : undefined,
      includeThoughts
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "stop") {
    const chatUrl = getOptionValue(rest, "--url");
    const tabRaw = getOptionValue(rest, "--tab");
    const result = await client.stop({
      chatUrl,
      tabId: tabRaw ? Number.parseInt(tabRaw, 10) : undefined
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  if (command === "inspect") {
    const chatUrl = getOptionValue(rest, "--url");
    const tabRaw = getOptionValue(rest, "--tab");
    const result = await client.inspectDom({
      chatUrl,
      tabId: tabRaw ? Number.parseInt(tabRaw, 10) : undefined
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }

  printUsage();
  process.exitCode = 1;
}

main().catch((err) => {
  if (err instanceof HubCommandError) {
    process.stderr.write(`Error [${err.code}]: ${err.message}\n`);
    if (err.details) {
      process.stderr.write(`Details: ${JSON.stringify(err.details)}\n`);
    }
    if (err.partialText) {
      process.stderr.write(`Partial text:\n${err.partialText}\n`);
    }
  } else {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
  }
  process.exit(1);
});
