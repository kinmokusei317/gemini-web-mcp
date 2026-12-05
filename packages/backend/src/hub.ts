import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type {
  AskPayload,
  AskResult,
  BridgeError,
  CommandAction,
  CommandMessage,
  CommandPayloadMap,
  CommandResultMap,
  ExtensionToHubMessage,
  GeminiTabInfo,
  HubStatus,
  HubToExtensionMessage,
  InspectDomCommandResult,
  InspectDomPayload,
  ListModelsPayload,
  ListModelsResult,
  LogEntry,
  NewChatPayload,
  NewChatResult,
  ReadChatPayload,
  ReadChatResult,
  SelectModelPayload,
  SelectModelResult,
  StopPayload,
  StopResult,
  TaskResultPayload,
  TaskResultResult,
  TaskStartPayload,
  TaskStartResult,
  TaskStatusPayload,
  TaskStatusResult
} from "@gemini-web-mcp/protocol";
import { parseGeminiTaskRef } from "@gemini-web-mcp/protocol";
import { WebSocket, WebSocketServer } from "ws";
import {
  ensureToken,
  extractBearerToken,
  isAllowedExtensionOrigin,
  isLoopbackAddress,
  verifyToken
} from "./auth.js";
import { APP_VERSION, loadRuntimeConfig, type RuntimeConfig } from "./config.js";
import { HubCommandError, type GeminiExecutor } from "./executor.js";
import { createGeminiMcpServer } from "./mcp-tools.js";
import { QueueCancelledError, SerialQueue } from "./queue.js";

export interface HubServerOptions {
  config?: RuntimeConfig;
  logger?: (entry: LogEntry) => void;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  helloTimeoutMs?: number;
  defaultTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxLogs?: number;
}

interface ActiveExtension {
  ws: WebSocket;
  clientId: string;
  extensionVersion: string;
  connectedAt: number;
  lastSeenAt: number;
}

interface PendingCommand {
  requestId: string;
  action: CommandAction;
  ws: WebSocket;
  resolve: (value: unknown) => void;
  reject: (err: HubCommandError) => void;
  idleTimer: NodeJS.Timeout | null;
  totalTimer: NodeJS.Timeout | null;
  idleTimeoutMs: number;
  lastPartialText?: string;
  cleanupAbort?: () => void;
}

const MUTATING_ACTIONS = new Set<CommandAction>([
  "ask",
  "new_chat",
  "stop",
  "list_models",
  "select_model",
  "task_start"
]);

function statusCodeForError(code: BridgeError["code"]): number {
  switch (code) {
    case "AUTH_REQUIRED":
      return 401;
    case "MODEL_NOT_FOUND":
      return 404;
    case "TASK_REF_INVALID":
      return 400;
    case "EXTENSION_DISCONNECTED":
    case "CHALLENGE_DETECTED":
      return 503;
    case "TIMEOUT":
      return 504;
    case "CANCELLED":
      return 409;
    case "SELECTOR_NOT_FOUND":
    case "TAB_ERROR":
    case "SUBMIT_FAILED":
    case "GEMINI_ERROR":
    case "TASK_UNSUPPORTED":
    case "TASK_AMBIGUOUS":
    case "TASK_MODE_ACTIVE":
      return 502;
    case "INTERNAL_ERROR":
    default:
      return 500;
  }
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request body exceeds maximum allowed size.");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }
  return JSON.parse(raw) as unknown;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function rejectUpgrade(socket: Socket, statusCode: number, statusText: string): void {
  socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

/**
 * Local singleton HTTP + WebSocket hub bridging MCP clients and the browser extension.
 */
export class HubServer implements GeminiExecutor {
  readonly config: RuntimeConfig;
  readonly token: string;
  private readonly logger?: (entry: LogEntry) => void;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxLogs: number;

  private readonly queue = new SerialQueue();
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly logs: LogEntry[] = [];
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly httpServer: http.Server;

  private activeExtension: ActiveExtension | null = null;
  private tabs: GeminiTabInfo[] = [];
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private startedAt = 0;

  constructor(options?: HubServerOptions) {
    this.config = options?.config ?? loadRuntimeConfig();
    this.token = ensureToken(this.config.tokenPath);
    this.logger = options?.logger;
    this.heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 15_000;
    this.heartbeatTimeoutMs = options?.heartbeatTimeoutMs ?? 45_000;
    this.helloTimeoutMs = options?.helloTimeoutMs ?? 5_000;
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? 180_000;
    this.idleTimeoutMs = options?.idleTimeoutMs ?? 60_000;
    this.maxLogs = options?.maxLogs ?? 100;

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.httpServer.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket as Socket, head);
    });
  }

  get port(): number {
    const addr = this.httpServer.address();
    if (addr && typeof addr === "object") {
      return addr.port;
    }
    return this.config.port;
  }

  get baseUrl(): string {
    return `http://${this.config.host}:${this.port}`;
  }

  get wsUrl(): string {
    return `ws://${this.config.host}:${this.port}/ws`;
  }

  async start(): Promise<void> {
    if (this.httpServer.listening) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        this.httpServer.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        this.httpServer.off("error", onError);
        resolve();
      };
      this.httpServer.once("error", onError);
      this.httpServer.once("listening", onListening);
      this.httpServer.listen(this.config.port, this.config.host);
    });

    this.startedAt = Date.now();
    this.heartbeatTimer = setInterval(() => {
      this.runHeartbeatCheck();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();

    this.recordLog("info", "hub_started", `Hub server listening on ${this.baseUrl}.`);
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    this.queue.cancelAll("Hub server is stopping.");
    for (const pending of Array.from(this.pendingCommands.values())) {
      this.failPendingCommand(
        pending.requestId,
        new HubCommandError({
          code: "CANCELLED",
          message: "Hub server is stopping.",
          partialText: pending.lastPartialText
        })
      );
    }

    if (this.activeExtension) {
      this.activeExtension.ws.close(1001, "Server shutdown");
      this.activeExtension = null;
    }

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });

    if (this.httpServer.listening) {
      await new Promise<void>((resolve, reject) => {
        this.httpServer.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
        this.httpServer.closeAllConnections?.();
      });
    }

    this.recordLog("info", "hub_stopped", "Hub server stopped.");
  }

  private recordLog(
    level: LogEntry["level"],
    event: string,
    message: string,
    requestId?: string
  ): void {
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      event,
      message,
      ...(requestId ? { requestId } : {})
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs);
    }
    this.logger?.(entry);
  }

  private sendWsMessage(ws: WebSocket, msg: HubToExtensionMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  private runHeartbeatCheck(): void {
    const ext = this.activeExtension;
    if (!ext) {
      return;
    }

    const elapsed = Date.now() - ext.lastSeenAt;
    if (elapsed > this.heartbeatTimeoutMs) {
      this.recordLog(
        "warn",
        "ws_heartbeat_timeout",
        `Extension heartbeat timed out after ${elapsed} ms.`
      );
      ext.ws.terminate();
      return;
    }

    this.sendWsMessage(ext.ws, { type: "ping", ts: Date.now() });
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const url = new URL(req.url ?? "/", `http://${this.config.host}`);
    if (url.pathname !== "/ws") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      this.recordLog(
        "warn",
        "ws_rejected_remote",
        `Rejected non-loopback WebSocket upgrade from ${req.socket.remoteAddress ?? "unknown"}.`
      );
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isAllowedExtensionOrigin(origin)) {
      this.recordLog(
        "warn",
        "ws_rejected_origin",
        `Rejected WebSocket upgrade with invalid origin: ${origin ?? "none"}.`
      );
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.handleWsConnection(ws);
    });
  }

  private handleWsConnection(ws: WebSocket): void {
    let authenticated = false;

    const helloTimer = setTimeout(() => {
      if (!authenticated) {
        this.recordLog("warn", "ws_hello_timeout", "Extension did not send hello in time.");
        ws.close(4001, "Hello timeout");
      }
    }, this.helloTimeoutMs);
    helloTimer.unref();

    ws.on("message", (rawData) => {
      let msg: ExtensionToHubMessage;
      try {
        const text = typeof rawData === "string" ? rawData : rawData.toString("utf8");
        msg = JSON.parse(text) as ExtensionToHubMessage;
      } catch {
        if (!authenticated) {
          clearTimeout(helloTimer);
          ws.close(4001, "Malformed JSON");
        }
        return;
      }

      if (!authenticated) {
        clearTimeout(helloTimer);
        if (msg.type !== "hello" || !verifyToken(this.token, msg.token)) {
          this.recordLog("warn", "ws_auth_failed", "Rejected extension with invalid token.");
          ws.close(4001, "Invalid authentication token");
          return;
        }

        authenticated = true;
        if (this.activeExtension && this.activeExtension.ws !== ws) {
          const previousWs = this.activeExtension.ws;
          this.rejectCommandsForSocket(
            previousWs,
            "EXTENSION_DISCONNECTED",
            "The extension reconnected before the active command finished."
          );
          previousWs.close(4002, "Replaced by newer connection");
        }

        const now = Date.now();
        this.activeExtension = {
          ws,
          clientId: msg.clientId || "unknown",
          extensionVersion: msg.extensionVersion || "0.0.0",
          connectedAt: now,
          lastSeenAt: now
        };
        if (Array.isArray(msg.tabs)) {
          this.tabs = msg.tabs;
        }

        this.sendWsMessage(ws, {
          type: "hello_ack",
          heartbeatIntervalMs: this.heartbeatIntervalMs,
          serverVersion: APP_VERSION
        });
        this.recordLog(
          "info",
          "ws_connected",
          `Extension connected (clientId=${this.activeExtension.clientId}, version=${this.activeExtension.extensionVersion}).`
        );
        return;
      }

      if (this.activeExtension?.ws === ws) {
        this.activeExtension.lastSeenAt = Date.now();
      }
      this.handleAuthenticatedMessage(msg);
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      this.rejectCommandsForSocket(
        ws,
        "EXTENSION_DISCONNECTED",
        "The browser extension disconnected before the command finished."
      );
      if (this.activeExtension?.ws === ws) {
        this.activeExtension = null;
        this.tabs = [];
        this.recordLog("warn", "ws_disconnected", "Extension connection closed.");
      }
    });

    ws.on("error", (err) => {
      this.recordLog("warn", "ws_error", `Extension WebSocket error: ${err.message}`);
    });
  }

  private rejectCommandsForSocket(
    ws: WebSocket,
    code: BridgeError["code"],
    message: string
  ): void {
    for (const pending of Array.from(this.pendingCommands.values())) {
      if (pending.ws === ws) {
        this.failPendingCommand(
          pending.requestId,
          new HubCommandError({
            code,
            message,
            partialText: pending.lastPartialText
          })
        );
      }
    }
  }

  private handleAuthenticatedMessage(msg: ExtensionToHubMessage): void {
    switch (msg.type) {
      case "pong":
        return;
      case "tabs_update":
        this.tabs = msg.tabs;
        return;
      case "command_progress": {
        const pending = this.pendingCommands.get(msg.requestId);
        if (!pending) {
          return;
        }
        if (msg.partialText !== undefined) {
          pending.lastPartialText = msg.partialText;
        }
        this.resetPendingIdleTimer(pending);
        return;
      }
      case "command_result": {
        const pending = this.pendingCommands.get(msg.requestId);
        if (!pending) {
          return;
        }
        this.cleanupPendingCommand(pending);
        if (msg.ok) {
          this.recordLog(
            "info",
            "command_completed",
            `Command ${pending.action} completed.`,
            pending.requestId
          );
          pending.resolve(msg.result);
        } else {
          this.recordLog(
            "warn",
            "command_failed",
            `Command ${pending.action} failed [${msg.error.code}]: ${msg.error.message}`,
            pending.requestId
          );
          pending.reject(new HubCommandError(msg.error));
        }
        return;
      }
      default:
        return;
    }
  }

  private resetPendingIdleTimer(pending: PendingCommand): void {
    if (pending.idleTimer) {
      clearTimeout(pending.idleTimer);
    }
    pending.idleTimer = setTimeout(() => {
      this.sendWsMessage(pending.ws, {
        type: "cancel",
        requestId: pending.requestId,
        reason: "Command timed out waiting for extension progress."
      });
      this.failPendingCommand(
        pending.requestId,
        new HubCommandError({
          code: "TIMEOUT",
          message: `Command ${pending.action} timed out waiting for extension progress.`,
          partialText: pending.lastPartialText
        })
      );
    }, pending.idleTimeoutMs);
    pending.idleTimer.unref();
  }

  private cleanupPendingCommand(pending: PendingCommand): void {
    this.pendingCommands.delete(pending.requestId);
    if (pending.idleTimer) {
      clearTimeout(pending.idleTimer);
      pending.idleTimer = null;
    }
    if (pending.totalTimer) {
      clearTimeout(pending.totalTimer);
      pending.totalTimer = null;
    }
    pending.cleanupAbort?.();
  }

  private failPendingCommand(requestId: string, err: HubCommandError): void {
    const pending = this.pendingCommands.get(requestId);
    if (!pending) {
      return;
    }
    this.cleanupPendingCommand(pending);
    this.recordLog(
      "warn",
      "command_aborted",
      `Command ${pending.action} stopped [${err.code}]: ${err.message}`,
      requestId
    );
    pending.reject(err);
  }

  private async executeCommand<A extends CommandAction>(
    action: A,
    payload: CommandPayloadMap[A],
    timeoutMs?: number
  ): Promise<CommandResultMap[A]> {
    const requestId = crypto.randomUUID();
    const effectiveTimeoutMs = timeoutMs ?? this.defaultTimeoutMs;

    const run = (signal?: AbortSignal): Promise<CommandResultMap[A]> =>
      this.dispatchCommand(requestId, action, payload, effectiveTimeoutMs, signal);

    if (MUTATING_ACTIONS.has(action)) {
      try {
        return await this.queue.enqueue(requestId, (signal) => run(signal));
      } catch (err) {
        if (err instanceof QueueCancelledError) {
          throw new HubCommandError({
            code: "CANCELLED",
            message: err.message
          });
        }
        throw err;
      }
    }

    return run();
  }

  private dispatchCommand<A extends CommandAction>(
    requestId: string,
    action: A,
    payload: CommandPayloadMap[A],
    totalTimeoutMs: number,
    signal?: AbortSignal
  ): Promise<CommandResultMap[A]> {
    const ext = this.activeExtension;
    if (!ext || ext.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new HubCommandError({
          code: "EXTENSION_DISCONNECTED",
          message: "No browser extension is connected to the hub."
        })
      );
    }

    if (signal?.aborted) {
      return Promise.reject(
        new HubCommandError({
          code: "CANCELLED",
          message: "The queued command was cancelled before dispatch."
        })
      );
    }

    const idleMs = Math.min(totalTimeoutMs, this.idleTimeoutMs);

    return new Promise<CommandResultMap[A]>((resolve, reject) => {
      const pending: PendingCommand = {
        requestId,
        action,
        ws: ext.ws,
        resolve: resolve as (value: unknown) => void,
        reject,
        idleTimer: null,
        totalTimer: null,
        idleTimeoutMs: idleMs
      };

      pending.totalTimer = setTimeout(() => {
        this.sendWsMessage(ext.ws, {
          type: "cancel",
          requestId,
          reason: `Command exceeded ${totalTimeoutMs} ms total timeout.`
        });
        this.failPendingCommand(
          requestId,
          new HubCommandError({
            code: "TIMEOUT",
            message: `Command ${action} exceeded total timeout of ${totalTimeoutMs} ms.`,
            partialText: pending.lastPartialText
          })
        );
      }, totalTimeoutMs);
      pending.totalTimer.unref();

      if (signal) {
        const onAbort = (): void => {
          this.sendWsMessage(ext.ws, {
            type: "cancel",
            requestId,
            reason: "Command cancelled by caller."
          });
          this.failPendingCommand(
            requestId,
            new HubCommandError({
              code: "CANCELLED",
              message: "Command cancelled by caller.",
              partialText: pending.lastPartialText
            })
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
        pending.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      this.pendingCommands.set(requestId, pending);
      this.resetPendingIdleTimer(pending);
      this.recordLog("info", "command_dispatched", `Dispatched ${action} command.`, requestId);

      const message: CommandMessage<A> = {
        type: "command",
        requestId,
        action,
        payload,
        timeoutMs: totalTimeoutMs
      };
      this.sendWsMessage(ext.ws, message);
    });
  }

  async ask(payload: AskPayload): Promise<AskResult> {
    if (!payload.prompt || !payload.prompt.trim()) {
      throw new HubCommandError({
        code: "INTERNAL_ERROR",
        message: "Prompt text must not be empty."
      });
    }
    if (payload.newChat && payload.chatUrl) {
      throw new HubCommandError({
        code: "INTERNAL_ERROR",
        message: "Do not pass both newChat=true and chatUrl."
      });
    }
    const effectivePayload: AskPayload = {
      ...payload,
      ...(payload.model === undefined && this.config.defaultModel
        ? { model: this.config.defaultModel }
        : {}),
      ...(payload.thinkingLevel === undefined && this.config.defaultThinkingLevel
        ? { thinkingLevel: this.config.defaultThinkingLevel }
        : {})
    };
    const result = await this.executeCommand("ask", effectivePayload, payload.timeoutMs);
    void this.refreshTabsQuietly();
    return result;
  }

  async newChat(payload: NewChatPayload = {}): Promise<NewChatResult> {
    const result = await this.executeCommand("new_chat", payload, 30_000);
    void this.refreshTabsQuietly();
    return result;
  }

  readChat(payload: ReadChatPayload = {}): Promise<ReadChatResult> {
    return this.executeCommand("read_chat", payload, 30_000);
  }

  async stop(payload: StopPayload = {}): Promise<StopResult> {
    const activeState = this.queue.getState();
    let cancelledCommands = 0;
    if (activeState.activeId) {
      this.queue.cancel(activeState.activeId, "Stopped by user request.");
      cancelledCommands += 1;
    }
    if (!this.activeExtension) {
      throw new HubCommandError({
        code: "EXTENSION_DISCONNECTED",
        message: "No browser extension is connected to the hub."
      });
    }
    const result = await this.dispatchCommand(
      crypto.randomUUID(),
      "stop",
      payload,
      15_000
    );
    return {
      ...result,
      stopped: result.stopped || cancelledCommands > 0,
      cancelledCommands
    };
  }

  async status(): Promise<HubStatus> {
    if (this.activeExtension?.ws.readyState === WebSocket.OPEN) {
      try {
        const res = await this.executeCommand("list_tabs", {}, 5_000);
        this.tabs = res.tabs;
      } catch {
        // Return cached tab list when the extension is slow to reply.
      }
    }

    return {
      ok: true,
      pid: process.pid,
      version: APP_VERSION,
      uptimeMs: this.startedAt > 0 ? Date.now() - this.startedAt : 0,
      extensionConnected: Boolean(
        this.activeExtension && this.activeExtension.ws.readyState === WebSocket.OPEN
      ),
      extensionVersion: this.activeExtension?.extensionVersion ?? null,
      clientId: this.activeExtension?.clientId ?? null,
      lastHeartbeatAt: this.activeExtension
        ? new Date(this.activeExtension.lastSeenAt).toISOString()
        : null,
      queue: this.queue.getState(),
      tabs: [...this.tabs],
      logs: [...this.logs]
    };
  }

  inspectDom(payload: InspectDomPayload = {}): Promise<InspectDomCommandResult> {
    return this.executeCommand("inspect_dom", payload, 30_000);
  }

  listModels(payload: ListModelsPayload = {}): Promise<ListModelsResult> {
    return this.executeCommand("list_models", payload, 30_000);
  }

  async selectModel(payload: SelectModelPayload): Promise<SelectModelResult> {
    if (!payload.model?.trim() && !payload.thinkingLevel?.trim()) {
      throw new HubCommandError({
        code: "MODEL_NOT_FOUND",
        message: "Provide a model or thinkingLevel to select."
      });
    }
    const result = await this.executeCommand("select_model", payload, 30_000);
    void this.refreshTabsQuietly();
    return result;
  }

  async taskStart(payload: TaskStartPayload): Promise<TaskStartResult> {
    if (!payload.prompt || !payload.prompt.trim()) {
      throw new HubCommandError({
        code: "INTERNAL_ERROR",
        message: "Task prompt text must not be empty."
      });
    }
    const result = await this.executeCommand("task_start", payload, payload.timeoutMs ?? 60_000);
    void this.refreshTabsQuietly();
    return result;
  }

  taskStatus(payload: TaskStatusPayload): Promise<TaskStatusResult> {
    if (!parseGeminiTaskRef(payload.taskRef)) {
      return Promise.reject(
        new HubCommandError({
          code: "TASK_REF_INVALID",
          message:
            "taskRef must be an exact HTTPS Gemini thread URL such as https://gemini.google.com/u/1/app/<thread-id>."
        })
      );
    }
    return this.executeCommand("task_status", payload, payload.timeoutMs ?? 30_000);
  }

  taskResult(payload: TaskResultPayload): Promise<TaskResultResult> {
    if (!parseGeminiTaskRef(payload.taskRef)) {
      return Promise.reject(
        new HubCommandError({
          code: "TASK_REF_INVALID",
          message:
            "taskRef must be an exact HTTPS Gemini thread URL such as https://gemini.google.com/u/1/app/<thread-id>."
        })
      );
    }
    return this.executeCommand("task_result", payload, payload.timeoutMs ?? 30_000);
  }

  private async refreshTabsQuietly(): Promise<void> {
    if (!this.activeExtension || this.activeExtension.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      const res = await this.executeCommand("list_tabs", {}, 5_000);
      this.tabs = res.tabs;
    } catch {
      // Ignore background tab refresh failures.
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${this.config.host}`);

    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendJson(res, 403, {
        ok: false,
        error: { code: "AUTH_REQUIRED", message: "Only loopback requests are allowed." }
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        version: APP_VERSION,
        extensionConnected: Boolean(
          this.activeExtension && this.activeExtension.ws.readyState === WebSocket.OPEN
        )
      });
      return;
    }

    const bearer = extractBearerToken(req.headers.authorization);
    if (!verifyToken(this.token, bearer)) {
      sendJson(res, 401, {
        ok: false,
        error: { code: "AUTH_REQUIRED", message: "Missing or invalid bearer token." }
      });
      return;
    }

    if (url.pathname === "/mcp") {
      await this.handleMcpHttp(req, res);
      return;
    }

    try {
      if (req.method === "GET" && url.pathname === "/api/status") {
        const data = await this.status();
        sendJson(res, 200, { ok: true, data });
        return;
      }

      if (req.method !== "POST") {
        sendJson(res, 404, {
          ok: false,
          error: { code: "INTERNAL_ERROR", message: `Route not found: ${req.method} ${url.pathname}` }
        });
        return;
      }

      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, {
          ok: false,
          error: { code: "INTERNAL_ERROR", message: `Invalid JSON request body: ${msg}` }
        });
        return;
      }

      const payload = (typeof body === "object" && body !== null ? body : {}) as Record<
        string,
        unknown
      >;

      switch (url.pathname) {
        case "/api/ask": {
          const data = await this.ask(payload as unknown as AskPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        case "/api/new-chat": {
          const data = await this.newChat(payload as NewChatPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        case "/api/read-chat": {
          const data = await this.readChat(payload as ReadChatPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        case "/api/stop": {
          const data = await this.stop(payload as StopPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        case "/api/inspect-dom": {
          const data = await this.inspectDom(payload as InspectDomPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        case "/api/models": {
          const data = await this.listModels(payload as ListModelsPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        case "/api/select-model": {
          const data = await this.selectModel(payload as SelectModelPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        case "/api/task-start": {
          const data = await this.taskStart(payload as unknown as TaskStartPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        case "/api/task-status": {
          const data = await this.taskStatus(payload as unknown as TaskStatusPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        case "/api/task-result": {
          const data = await this.taskResult(payload as unknown as TaskResultPayload);
          sendJson(res, 200, { ok: true, data });
          return;
        }
        default:
          sendJson(res, 404, {
            ok: false,
            error: { code: "INTERNAL_ERROR", message: `Route not found: ${url.pathname}` }
          });
          return;
      }
    } catch (err) {
      if (err instanceof HubCommandError) {
        sendJson(res, statusCodeForError(err.code), {
          ok: false,
          error: err.toBridgeError()
        });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, {
        ok: false,
        error: { code: "INTERNAL_ERROR", message: msg }
      });
    }
  }

  private async handleMcpHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      sendJson(res, 405, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null
      });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req);
    } catch {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error." },
        id: null
      });
      return;
    }

    const mcpServer = createGeminiMcpServer(this);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined
    });

    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  }
}
