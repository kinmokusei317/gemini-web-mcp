import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

async function startHub(): Promise<HubServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-web-mcp-task-hub-"));
  tempDirs.push(dir);
  const hub = new HubServer({
    config: loadRuntimeConfig({ port: 0, configDir: dir }),
    defaultTimeoutMs: 2_000,
    idleTimeoutMs: 1_000,
    helloTimeoutMs: 500
  });
  await hub.start();
  hubs.push(hub);
  return hub;
}

async function connectExtension(
  hub: HubServer,
  onCommand: (msg: CommandMessage, ws: WebSocket) => void
): Promise<WebSocket> {
  const ws = new WebSocket(hub.wsUrl, {
    headers: { origin: "chrome-extension://task-test-extension" }
  });
  sockets.push(ws);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("hello_ack timeout")), 1_000);
    ws.once("error", reject);
    ws.once("open", () => {
      const hello: ExtensionToHubMessage = {
        type: "hello",
        token: hub.token,
        extensionVersion: "0.1.0",
        clientId: "task-test",
        tabs: [
          {
            tabId: 91,
            url: "https://gemini.google.com/u/1/app",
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
                    tabId: 91,
                    url: "https://gemini.google.com/u/1/app",
                    title: "Gemini",
                    active: true
                  }
                ]
              }
            })
          );
          return;
        }
        onCommand(msg, ws);
      }
    });
  });
  return ws;
}

afterEach(async () => {
  while (sockets.length > 0) {
    sockets.pop()?.terminate();
  }
  while (hubs.length > 0) {
    await hubs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function authHeaders(hub: HubServer): Record<string, string> {
  return {
    Authorization: `Bearer ${hub.token}`,
    "Content-Type": "application/json"
  };
}

describe("Gemini task hub operations", () => {
  it("routes start, status, and result commands through the existing bridge without reinterpreting refs", async () => {
    const hub = await startHub();
    const actions: string[] = [];
    await connectExtension(hub, (msg, ws) => {
      actions.push(msg.action);
      if (msg.action === "task_start") {
        ws.send(
          JSON.stringify({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              submission: "acknowledged",
              state: "queued",
              taskRef: "https://gemini.google.com/u/1/app/task123",
              threadId: "task123",
              url: "https://gemini.google.com/u/1/app/task123",
              tabId: 92,
              durationMs: 20,
              evidence: []
            }
          })
        );
        return;
      }
      if (msg.action === "task_status" || msg.action === "task_result") {
        const state = msg.action === "task_status" ? "running" : "completed";
        ws.send(
          JSON.stringify({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              taskRef: "https://gemini.google.com/u/1/app/task123",
              threadId: "task123",
              state,
              url: "https://gemini.google.com/u/1/app/task123",
              tabId: 92,
              evidence: [],
              ...(msg.action === "task_result"
                ? { resultStatus: "returned", result: "Task result text" }
                : {})
            }
          })
        );
      }
    });

    const headers = authHeaders(hub);
    const startRes = await fetch(`${hub.baseUrl}/api/task-start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Task prompt" })
    });
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as { data: { taskRef: string; state: string } };
    expect(startJson.data.taskRef).toBe("https://gemini.google.com/u/1/app/task123");
    expect(startJson.data.state).toBe("queued");

    const ref = "https://gemini.google.com/u/1/app/task123";
    const statusRes = await fetch(`${hub.baseUrl}/api/task-status`, {
      method: "POST",
      headers,
      body: JSON.stringify({ taskRef: ref })
    });
    expect(statusRes.status).toBe(200);
    expect(((await statusRes.json()) as { data: { state: string } }).data.state).toBe("running");

    const resultRes = await fetch(`${hub.baseUrl}/api/task-result`, {
      method: "POST",
      headers,
      body: JSON.stringify({ taskRef: ref })
    });
    expect(resultRes.status).toBe(200);
    const resultJson = (await resultRes.json()) as { data: { result?: string; state: string } };
    expect(resultJson.data.state).toBe("completed");
    expect(resultJson.data.result).toBe("Task result text");
    expect(actions).toEqual(["task_start", "task_status", "task_result"]);
  });

  it("rejects malformed, non-HTTPS, wrong-route, and bare task refs before dispatch", async () => {
    const hub = await startHub();
    let dispatchCount = 0;
    await connectExtension(hub, () => {
      dispatchCount += 1;
    });

    for (const taskRef of [
      "task123",
      "http://gemini.google.com/app/task123",
      "https://gemini.google.com/tasks/task123",
      "https://evil.example/app/task123",
      "https://gemini.google.com/app"
    ]) {
      const response = await fetch(`${hub.baseUrl}/api/task-status`, {
        method: "POST",
        headers: authHeaders(hub),
        body: JSON.stringify({ taskRef })
      });
      expect(response.status).toBe(400);
      const json = (await response.json()) as { error: { code: string } };
      expect(json.error.code).toBe("TASK_REF_INVALID");
    }
    expect(dispatchCount).toBe(0);
  });
  it("serializes task_start with existing chat mutations instead of overlapping browser writes", async () => {
    const hub = await startHub();
    const events: string[] = [];
    await connectExtension(hub, (msg, ws) => {
      if (msg.action !== "task_start" && msg.action !== "ask") {
        return;
      }
      events.push(`dispatched:${msg.action}`);
      setTimeout(() => {
        events.push(`finished:${msg.action}`);
        ws.send(
          JSON.stringify({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result:
              msg.action === "task_start"
                ? {
                    submission: "ambiguous",
                    state: "unknown",
                    url: "https://gemini.google.com/u/1/app",
                    tabId: 92,
                    durationMs: 30,
                    evidence: [],
                    manualCheck: "synthetic"
                  }
                : {
                    answer: "chat answer",
                    chatUrl: "https://gemini.google.com/u/1/app/chat1",
                    tabId: 91,
                    durationMs: 30
                  }
          })
        );
      }, 30);
    });

    const headers = authHeaders(hub);
    const taskPromise = fetch(`${hub.baseUrl}/api/task-start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Task first" })
    });
    const askPromise = fetch(`${hub.baseUrl}/api/ask`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Chat second" })
    });
    const [taskRes, askRes] = await Promise.all([taskPromise, askPromise]);

    expect(taskRes.status).toBe(200);
    expect(askRes.status).toBe(200);
    expect(events).toEqual([
      "dispatched:task_start",
      "finished:task_start",
      "dispatched:ask",
      "finished:ask"
    ]);
  });

});
