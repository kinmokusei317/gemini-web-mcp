import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type {
  CommandMessage,
  ExtensionToHubMessage,
  HubToExtensionMessage
} from "@gemini-web-mcp/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { loadRuntimeConfig } from "../src/config.js";
import { HubServer } from "../src/hub.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpStdioScript = path.resolve(__dirname, "..", "dist", "mcp-stdio.js");

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

describe("mcp-stdio transport integration", () => {
  it("lists all 6 Gemini tools and executes gemini_ask cleanly over stdio", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-web-mcp-stdio-"));
    const config = loadRuntimeConfig({ port: 0, configDir: tempDir });
    const hub = new HubServer({ config });
    await hub.start();

    const ws = new WebSocket(hub.wsUrl, {
      headers: { origin: "chrome-extension://stdio-test-extension" }
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("error", reject);
      ws.once("open", () => {
        const hello: ExtensionToHubMessage = {
          type: "hello",
          token: hub.token,
          extensionVersion: "0.1.0",
          clientId: "stdio-mock",
          tabs: [
            {
              tabId: 55,
              url: "https://gemini.google.com/app",
              title: "Gemini",
              active: true
            }
          ]
        };
        ws.send(JSON.stringify(hello));
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as HubToExtensionMessage;
        if (msg.type === "hello_ack") {
          resolve();
          return;
        }
        if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
          return;
        }
        if (msg.type === "command") {
          const cmd = msg as CommandMessage;
          if (cmd.action === "list_tabs") {
            ws.send(
              JSON.stringify({
                type: "command_result",
                requestId: cmd.requestId,
                ok: true,
                result: {
                  tabs: [
                    {
                      tabId: 55,
                      url: "https://gemini.google.com/app",
                      title: "Gemini",
                      active: true
                    }
                  ]
                }
              })
            );
          } else if (cmd.action === "ask") {
            const payload = cmd.payload as {
              prompt: string;
              model?: string;
              thinkingLevel?: string;
            };
            ws.send(
              JSON.stringify({
                type: "command_result",
                requestId: cmd.requestId,
                ok: true,
                result: {
                  answer: `Stdio answer for: ${payload.prompt}`,
                  chatUrl: "https://gemini.google.com/app/stdio-chat",
                  tabId: 55,
                  durationMs: 18,
                  selectedModel: payload.model,
                  selectedThinkingLevel: payload.thinkingLevel,
                  thinkingLevelApplied: Boolean(payload.thinkingLevel)
                }
              })
            );
          } else if (cmd.action === "task_start") {
            ws.send(
              JSON.stringify({
                type: "command_result",
                requestId: cmd.requestId,
                ok: true,
                result: {
                  submission: "acknowledged",
                  state: "queued",
                  taskRef: "https://gemini.google.com/app/task123",
                  threadId: "task123",
                  url: "https://gemini.google.com/app/task123",
                  tabId: 55,
                  durationMs: 9,
                  evidence: []
                }
              })
            );
          } else if (cmd.action === "task_status" || cmd.action === "task_result") {
            ws.send(
              JSON.stringify({
                type: "command_result",
                requestId: cmd.requestId,
                ok: true,
                result: {
                  taskRef: "https://gemini.google.com/app/task123",
                  threadId: "task123",
                  state: cmd.action === "task_status" ? "running" : "completed",
                  url: "https://gemini.google.com/app/task123",
                  tabId: 55,
                  evidence: [],
                  ...(cmd.action === "task_result"
                    ? { resultStatus: "returned", result: "Mock task result" }
                    : {})
                }
              })
            );
          } else if (cmd.action === "list_models") {
            ws.send(
              JSON.stringify({
                type: "command_result",
                requestId: cmd.requestId,
                ok: true,
                result: {
                  tabId: 55,
                  chatUrl: "https://gemini.google.com/app",
                  currentModel: "Pro",
                  currentThinkingLevel: null,
                  models: [{ title: "Pro", selected: true, disabled: false }],
                  thinkingLevels: [],
                  hasSeparateThinkingControl: false
                }
              })
            );
          } else if (cmd.action === "select_model") {
            const payload = cmd.payload as { model?: string; thinkingLevel?: string };
            ws.send(
              JSON.stringify({
                type: "command_result",
                requestId: cmd.requestId,
                ok: true,
                result: {
                  tabId: 55,
                  chatUrl: "https://gemini.google.com/app",
                  selectedModel: payload.model ?? "Pro",
                  selectedThinkingLevel: payload.thinkingLevel ?? null,
                  thinkingLevelApplied: true,
                  availableModels: [],
                  availableThinkingLevels: []
                }
              })
            );
          }
        }
      });
    });

    const stderrLines: string[] = [];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpStdioScript],
      env: {
        ...process.env,
        GEMINI_WEB_PORT: String(hub.port),
        GEMINI_WEB_CONFIG_DIR: tempDir
      },
      stderr: "pipe"
    });
    transport.stderr?.on("data", (chunk: Buffer) => {
      stderrLines.push(chunk.toString("utf8"));
    });

    const client = new Client({ name: "stdio-test-client", version: "0.1.0" });

    cleanups.push(async () => {
      await client.close().catch(() => {});
      ws.terminate();
      await hub.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    await client.connect(transport);

    const toolsResult = await client.listTools();
    const names = toolsResult.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "gemini_ask",
      "gemini_inspect_dom",
      "gemini_list_models",
      "gemini_new_chat",
      "gemini_read_chat",
      "gemini_select_model",
      "gemini_status",
      "gemini_stop",
      "gemini_task_result",
      "gemini_task_start",
      "gemini_task_status"
    ]);

    const statusResult = await client.callTool({ name: "gemini_status", arguments: {} });
    expect(statusResult.isError).not.toBe(true);
    const statusText = (statusResult.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(JSON.parse(statusText).extensionConnected).toBe(true);

    const listModelsRes = await client.callTool({ name: "gemini_list_models", arguments: {} });
    expect(listModelsRes.isError).not.toBe(true);

    const selectRes = await client.callTool({
      name: "gemini_select_model",
      arguments: { model: "pro", thinkingLevel: "high" }
    });
    expect(selectRes.isError).not.toBe(true);

    const askResult = await client.callTool({
      name: "gemini_ask",
      arguments: { prompt: "Ping from MCP client", model: "pro", thinkingLevel: "high" }
    });
    expect(askResult.isError).not.toBe(true);
    const askText = (askResult.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(askText).toContain("Stdio answer for: Ping from MCP client");
    expect(askText).toContain("Model: pro");
    expect(askText).toContain("Thinking Level: high (applied=true)");
    expect(askText).toContain("https://gemini.google.com/app/stdio-chat");

    const taskStart = await client.callTool({
      name: "gemini_task_start",
      arguments: { prompt: "Mock task" }
    });
    expect(taskStart.isError).not.toBe(true);
    const taskStartText = (taskStart.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(JSON.parse(taskStartText).taskRef).toBe("https://gemini.google.com/app/task123");

    const taskStatus = await client.callTool({
      name: "gemini_task_status",
      arguments: { taskRef: "https://gemini.google.com/app/task123" }
    });
    expect(taskStatus.isError).not.toBe(true);
    expect(
      JSON.parse((taskStatus.content as Array<{ type: string; text: string }>)[0]?.text ?? "").state
    ).toBe("running");

    const taskResult = await client.callTool({
      name: "gemini_task_result",
      arguments: { taskRef: "https://gemini.google.com/app/task123" }
    });
    expect(taskResult.isError).not.toBe(true);
    const taskResultText = (taskResult.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(JSON.parse(taskResultText).result).toBe("Mock task result");
    expect(stderrLines.join("")).toBe("");
  }, 15_000);
});
