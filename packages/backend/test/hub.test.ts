import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  CommandMessage,
  ExtensionToHubMessage,
  HubToExtensionMessage
} from "@gemini-web-mcp/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { loadRuntimeConfig } from "../src/config.js";
import { HubServer } from "../src/hub.js";

const hubs: HubServer[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-web-mcp-hub-"));
  tempDirs.push(dir);
  return dir;
}

async function startTestHub(overrides?: {
  defaultTimeoutMs?: number;
  idleTimeoutMs?: number;
  helloTimeoutMs?: number;
  defaultModel?: string;
  defaultThinkingLevel?: string;
}): Promise<HubServer> {
  const dir = createTempDir();
  const config = loadRuntimeConfig({
    port: 0,
    configDir: dir,
    defaultModel: overrides?.defaultModel,
    defaultThinkingLevel: overrides?.defaultThinkingLevel
  });
  const hub = new HubServer({
    config,
    defaultTimeoutMs: overrides?.defaultTimeoutMs ?? 5_000,
    idleTimeoutMs: overrides?.idleTimeoutMs ?? 3_000,
    helloTimeoutMs: overrides?.helloTimeoutMs ?? 1_000
  });
  await hub.start();
  hubs.push(hub);
  return hub;
}

async function connectMockExtension(
  hub: HubServer,
  onCommand?: (msg: CommandMessage, ws: WebSocket) => void
): Promise<WebSocket> {
  const ws = new WebSocket(hub.wsUrl, {
    headers: { origin: "chrome-extension://test-extension-id" }
  });
  sockets.push(ws);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for hello_ack")), 3_000);
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once("open", () => {
      const hello: ExtensionToHubMessage = {
        type: "hello",
        token: hub.token,
        extensionVersion: "0.1.0",
        clientId: "mock-client-1",
        tabs: [
          {
            tabId: 101,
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
        clearTimeout(timer);
        resolve();
        return;
      }
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        return;
      }
      if (msg.type === "command") {
        if (msg.action === "list_tabs") {
          ws.send(
            JSON.stringify({
              type: "command_result",
              requestId: msg.requestId,
              ok: true,
              result: {
                tabs: [
                  {
                    tabId: 101,
                    url: "https://gemini.google.com/app",
                    title: "Gemini",
                    active: true
                  }
                ]
              }
            })
          );
          return;
        }
        onCommand?.(msg, ws);
      }
    });
  });

  return ws;
}

afterEach(async () => {
  while (sockets.length > 0) {
    const ws = sockets.pop();
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      ws.terminate();
    }
  }
  while (hubs.length > 0) {
    const hub = hubs.pop();
    if (hub) {
      await hub.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("HubServer", () => {
  it("rejects WebSocket upgrades with non-extension origin and invalid token", async () => {
    const hub = await startTestHub();

    await expect(
      new Promise<void>((resolve, reject) => {
        const badOriginWs = new WebSocket(hub.wsUrl, {
          headers: { origin: "https://evil.com" }
        });
        sockets.push(badOriginWs);
        badOriginWs.once("open", () => resolve());
        badOriginWs.once("error", (err) => reject(err));
      })
    ).rejects.toThrow();

    const badTokenCloseCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(hub.wsUrl, {
        headers: { origin: "chrome-extension://test-extension-id" }
      });
      sockets.push(ws);
      ws.once("error", reject);
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            type: "hello",
            token: "wrong-token",
            extensionVersion: "0.1.0",
            clientId: "bad"
          })
        );
      });
      ws.once("close", (code) => resolve(code));
    });

    expect(badTokenCloseCode).toBe(4001);
  });

  it("enforces bearer auth on HTTP APIs and executes ask, new-chat, read-chat, stop, and inspect-dom", async () => {
    const hub = await startTestHub();
    await connectMockExtension(hub, (msg, ws) => {
      switch (msg.action) {
        case "ask":
          ws.send(
            JSON.stringify({
              type: "command_result",
              requestId: msg.requestId,
              ok: true,
              result: {
                answer: `Echo: ${(msg.payload as { prompt: string }).prompt}`,
                chatUrl: "https://gemini.google.com/app/chat-1",
                tabId: 101,
                durationMs: 42
              }
            })
          );
          break;
        case "new_chat":
          ws.send(
            JSON.stringify({
              type: "command_result",
              requestId: msg.requestId,
              ok: true,
              result: { chatUrl: "https://gemini.google.com/app", tabId: 101 }
            })
          );
          break;
        case "read_chat":
          ws.send(
            JSON.stringify({
              type: "command_result",
              requestId: msg.requestId,
              ok: true,
              result: {
                chatUrl: "https://gemini.google.com/app/chat-1",
                tabId: 101,
                messages: [{ role: "user", text: "Hi" }, { role: "model", text: "Hello" }]
              }
            })
          );
          break;
        case "stop":
          ws.send(
            JSON.stringify({
              type: "command_result",
              requestId: msg.requestId,
              ok: true,
              result: { stopped: true, chatUrl: "https://gemini.google.com/app/chat-1", tabId: 101 }
            })
          );
          break;
        case "inspect_dom":
          ws.send(
            JSON.stringify({
              type: "command_result",
              requestId: msg.requestId,
              ok: true,
              result: {
                tabId: 101,
                url: "https://gemini.google.com/app",
                title: "Gemini",
                authRequired: false,
                challengeDetected: false,
                selectors: {}
              }
            })
          );
          break;
      }
    });

    const healthRes = await fetch(`${hub.baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok: boolean; extensionConnected: boolean };
    expect(healthJson.extensionConnected).toBe(true);

    const unauthRes = await fetch(`${hub.baseUrl}/api/status`);
    expect(unauthRes.status).toBe(401);

    const headers = {
      Authorization: `Bearer ${hub.token}`,
      "Content-Type": "application/json"
    };

    const askRes = await fetch(`${hub.baseUrl}/api/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Hello Gemini" })
    });
    expect(askRes.status).toBe(200);
    const askJson = (await askRes.json()) as { ok: true; data: { answer: string } };
    expect(askJson.data.answer).toBe("Echo: Hello Gemini");

    const newChatRes = await fetch(`${hub.baseUrl}/api/new-chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({})
    });
    expect(newChatRes.status).toBe(200);

    const readRes = await fetch(`${hub.baseUrl}/api/read-chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({})
    });
    expect(readRes.status).toBe(200);

    const stopRes = await fetch(`${hub.baseUrl}/api/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({})
    });
    expect(stopRes.status).toBe(200);

    const inspectRes = await fetch(`${hub.baseUrl}/api/inspect-dom`, {
      method: "POST",
      headers,
      body: JSON.stringify({})
    });
    expect(inspectRes.status).toBe(200);
  });

  it("serializes concurrent ask commands FIFO", async () => {
    const hub = await startTestHub();
    const events: string[] = [];

    await connectMockExtension(hub, (msg, ws) => {
      if (msg.action !== "ask") {
        return;
      }
      const prompt = (msg.payload as { prompt: string }).prompt;
      events.push(`dispatched:${prompt}`);
      setTimeout(() => {
        events.push(`finished:${prompt}`);
        ws.send(
          JSON.stringify({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              answer: `Answer:${prompt}`,
              chatUrl: "https://gemini.google.com/app",
              tabId: 101,
              durationMs: 25
            }
          })
        );
      }, 30);
    });

    const headers = {
      Authorization: `Bearer ${hub.token}`,
      "Content-Type": "application/json"
    };

    const [r1, r2] = await Promise.all([
      fetch(`${hub.baseUrl}/api/ask`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "first" })
      }),
      fetch(`${hub.baseUrl}/api/ask`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "second" })
      })
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(events).toEqual([
      "dispatched:first",
      "finished:first",
      "dispatched:second",
      "finished:second"
    ]);
  });

  it("extends idle timeout on progress, cancels on timeout with partialText, and handles disconnect", async () => {
    const hub = await startTestHub({ idleTimeoutMs: 120, defaultTimeoutMs: 500 });
    const cancelledIds: string[] = [];
    let mode: "extend" | "timeout" | "drop" = "extend";

    const ws = await connectMockExtension(hub, (msg, socket) => {
      if (msg.action !== "ask") {
        return;
      }
      if (mode === "extend") {
        setTimeout(() => {
          socket.send(
            JSON.stringify({
              type: "command_progress",
              requestId: msg.requestId,
              stage: "streaming",
              partialText: "part-1",
              ts: Date.now()
            })
          );
        }, 70);
        setTimeout(() => {
          socket.send(
            JSON.stringify({
              type: "command_result",
              requestId: msg.requestId,
              ok: true,
              result: {
                answer: "complete-after-progress",
                chatUrl: "https://gemini.google.com/app",
                tabId: 101,
                durationMs: 160
              }
            })
          );
        }, 160);
      } else if (mode === "timeout") {
        setTimeout(() => {
          socket.send(
            JSON.stringify({
              type: "command_progress",
              requestId: msg.requestId,
              stage: "streaming",
              partialText: "partial-before-timeout",
              ts: Date.now()
            })
          );
        }, 40);
      } else if (mode === "drop") {
        setTimeout(() => {
          socket.terminate();
        }, 30);
      }
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as HubToExtensionMessage;
      if (msg.type === "cancel") {
        cancelledIds.push(msg.requestId);
      }
    });

    const headers = {
      Authorization: `Bearer ${hub.token}`,
      "Content-Type": "application/json"
    };

    const extendedRes = await fetch(`${hub.baseUrl}/api/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "slow-stream" })
    });
    expect(extendedRes.status).toBe(200);

    mode = "timeout";
    const timedOutRes = await fetch(`${hub.baseUrl}/api/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "stalls", timeoutMs: 300 })
    });
    expect(timedOutRes.status).toBe(504);
    const timedOutJson = (await timedOutRes.json()) as {
      ok: false;
      error: { code: string; partialText?: string };
    };
    expect(timedOutJson.error.code).toBe("TIMEOUT");
    expect(timedOutJson.error.partialText).toBe("partial-before-timeout");
    expect(cancelledIds.length).toBeGreaterThanOrEqual(1);

    mode = "drop";
    const dropRes = await fetch(`${hub.baseUrl}/api/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "drops" })
    });
    expect(dropRes.status).toBe(503);
    const dropJson = (await dropRes.json()) as { ok: false; error: { code: string } };
    expect(dropJson.error.code).toBe("EXTENSION_DISCONNECTED");
  });

  it("serves MCP tools over Streamable HTTP /mcp and handles model APIs", async () => {
    const hub = await startTestHub({
      defaultModel: "pro",
      defaultThinkingLevel: "high"
    });
    const receivedAskPayloads: Array<{ model?: string; thinkingLevel?: string }> = [];

    await connectMockExtension(hub, (msg, ws) => {
      if (msg.action === "ask") {
        const payload = msg.payload as {
          prompt: string;
          model?: string;
          thinkingLevel?: string;
        };
        receivedAskPayloads.push({
          model: payload.model,
          thinkingLevel: payload.thinkingLevel
        });
        ws.send(
          JSON.stringify({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              answer: "HTTP MCP answer",
              chatUrl: "https://gemini.google.com/app/http",
              tabId: 101,
              durationMs: 12,
              selectedModel: payload.model,
              selectedThinkingLevel: payload.thinkingLevel,
              thinkingLevelApplied: true
            }
          })
        );
      } else if (msg.action === "list_models") {
        ws.send(
          JSON.stringify({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              tabId: 101,
              chatUrl: "https://gemini.google.com/app",
              currentModel: "Pro",
              currentThinkingLevel: "High",
              models: [
                { title: "빠른 모드", selected: false, disabled: false },
                { title: "Pro", selected: true, disabled: false }
              ],
              thinkingLevels: [],
              hasSeparateThinkingControl: false
            }
          })
        );
      } else if (msg.action === "select_model") {
        const payload = msg.payload as { model?: string; thinkingLevel?: string };
        if (payload.model === "missing-model") {
          ws.send(
            JSON.stringify({
              type: "command_result",
              requestId: msg.requestId,
              ok: false,
              error: {
                code: "MODEL_NOT_FOUND",
                message: "Model missing-model not found."
              }
            })
          );
          return;
        }
        ws.send(
          JSON.stringify({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              tabId: 101,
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
    });

    const apiHeaders = {
      Authorization: `Bearer ${hub.token}`,
      "Content-Type": "application/json"
    };

    const modelsRes = await fetch(`${hub.baseUrl}/api/models`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({})
    });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as {
      ok: true;
      data: { currentModel: string };
    };
    expect(modelsJson.data.currentModel).toBe("Pro");

    const notFoundRes = await fetch(`${hub.baseUrl}/api/select-model`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ model: "missing-model" })
    });
    expect(notFoundRes.status).toBe(404);

    const selectRes = await fetch(`${hub.baseUrl}/api/select-model`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ model: "thinking", thinkingLevel: "medium" })
    });
    expect(selectRes.status).toBe(200);

    const getRes = await fetch(`${hub.baseUrl}/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${hub.token}` }
    });
    expect(getRes.status).toBe(405);

    const transport = new StreamableHTTPClientTransport(new URL(`${hub.baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${hub.token}`
        }
      }
    });
    const client = new Client({ name: "test-http-client", version: "0.1.0" });
    await client.connect(transport);

    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toContain("gemini_ask");
      expect(listed.tools.map((t) => t.name)).toContain("gemini_list_models");
      expect(listed.tools.map((t) => t.name)).toContain("gemini_select_model");

      const statusRes = await client.callTool({ name: "gemini_status", arguments: {} });
      expect(statusRes.isError).not.toBe(true);

      const listModelsRes = await client.callTool({
        name: "gemini_list_models",
        arguments: {}
      });
      expect(listModelsRes.isError).not.toBe(true);

      const selectModelRes = await client.callTool({
        name: "gemini_select_model",
        arguments: { model: "Pro", thinkingLevel: "high" }
      });
      expect(selectModelRes.isError).not.toBe(true);

      const askRes = await client.callTool({
        name: "gemini_ask",
        arguments: { prompt: "Test via HTTP MCP" }
      });
      const textContent = askRes.content as Array<{ type: string; text: string }>;
      expect(textContent[0]?.text).toContain("HTTP MCP answer");
      expect(textContent[0]?.text).toContain("Model: pro");
      expect(receivedAskPayloads[0]).toEqual({ model: "pro", thinkingLevel: "high" });
    } finally {
      await client.close();
    }
  });

  it("reports cancelledCommands on stop, rejects conflicting chat flags, and enforces status logLimit", async () => {
    const hub = await startTestHub();
    let askCancelledByHub = false;

    await connectMockExtension(hub, (msg, ws) => {
      if (msg.action === "stop") {
        ws.send(
          JSON.stringify({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              stopped: false,
              chatUrl: "https://gemini.google.com/app",
              tabId: 101
            }
          })
        );
        return;
      }
      if (msg.action === "ask") {
        // Leave ask pending so stop() cancels it in the queue.
        ws.once("message", (raw) => {
          const parsed = JSON.parse(raw.toString("utf8")) as HubToExtensionMessage;
          if (parsed.type === "cancel" && parsed.requestId === msg.requestId) {
            askCancelledByHub = true;
          }
        });
      }
    });

    await expect(
      hub.ask({ prompt: "Invalid combo", newChat: true, chatUrl: "https://gemini.google.com/app/x" })
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

    const pendingAsk = hub.ask({ prompt: "Long task" }).catch((err: unknown) => err);
    await new Promise((resolve) => setTimeout(resolve, 40));

    const stopRes = await hub.stop({});
    expect(stopRes.stopped).toBe(true);
    expect(stopRes.cancelledCommands).toBe(1);
    const askErr = await pendingAsk;
    expect(askErr).toMatchObject({ code: "CANCELLED" });
    expect(askCancelledByHub).toBe(true);

    // Generate enough hub activity to verify logLimit trimming.
    for (let i = 0; i < 6; i += 1) {
      await hub.status();
    }

    const transport = new StreamableHTTPClientTransport(new URL(`${hub.baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${hub.token}`
        }
      }
    });
    const client = new Client({ name: "status-limit-client", version: "0.1.0" });
    await client.connect(transport);
    try {
      const defaultStatus = await client.callTool({ name: "gemini_status", arguments: {} });
      const defaultParsed = JSON.parse(
        (defaultStatus.content as Array<{ type: string; text: string }>)[0]!.text
      ) as { logs: unknown[] };
      expect(defaultParsed.logs.length).toBeLessThanOrEqual(10);

      const limitedStatus = await client.callTool({
        name: "gemini_status",
        arguments: { logLimit: 3 }
      });
      const limitedParsed = JSON.parse(
        (limitedStatus.content as Array<{ type: string; text: string }>)[0]!.text
      ) as { logs: unknown[] };
      expect(limitedParsed.logs.length).toBe(3);
    } finally {
      await client.close();
    }
  });
});
