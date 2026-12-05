import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AskPayload,
  AskResult,
  BridgeError,
  HubStatus,
  InspectDomCommandResult,
  InspectDomPayload,
  ListModelsPayload,
  ListModelsResult,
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
import { ensureToken } from "./auth.js";
import { loadRuntimeConfig, type RuntimeConfig } from "./config.js";
import { HubCommandError, type GeminiExecutor } from "./executor.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface HubClientOptions {
  config?: RuntimeConfig;
  autoStart?: boolean;
  daemonScriptPath?: string;
  startupTimeoutMs?: number;
}

export interface HealthResponse {
  ok: boolean;
  pid: number;
  version: string;
  extensionConnected: boolean;
}

interface ApiSuccess<T> {
  ok: true;
  data: T;
}

interface ApiFailure {
  ok: false;
  error: BridgeError;
}

type ApiResponse<T> = ApiSuccess<T> | ApiFailure;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * HTTP client that connects to the local hub daemon and auto-starts it if needed.
 */
export class HubClient implements GeminiExecutor {
  readonly config: RuntimeConfig;
  private readonly autoStart: boolean;
  private readonly daemonScriptPath: string;
  private readonly startupTimeoutMs: number;

  constructor(options?: HubClientOptions) {
    this.config = options?.config ?? loadRuntimeConfig();
    this.autoStart = options?.autoStart ?? true;
    this.daemonScriptPath = options?.daemonScriptPath ?? path.join(__dirname, "daemon.js");
    this.startupTimeoutMs = options?.startupTimeoutMs ?? 5000;
  }

  get baseUrl(): string {
    return `http://${this.config.host}:${this.config.port}`;
  }

  async checkHealth(timeoutMs = 1500): Promise<HealthResponse | null> {
    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) {
        return null;
      }
      const parsed = (await response.json()) as HealthResponse;
      return parsed.ok ? parsed : null;
    } catch {
      return null;
    }
  }

  async ensureDaemon(): Promise<void> {
    const existing = await this.checkHealth(1200);
    if (existing) {
      return;
    }

    if (!this.autoStart) {
      throw new HubCommandError({
        code: "INTERNAL_ERROR",
        message: "The hub daemon is not running on the configured port."
      });
    }

    ensureToken(this.config.tokenPath);

    const child = spawn(process.execPath, [this.daemonScriptPath], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        GEMINI_WEB_HOST: this.config.host,
        GEMINI_WEB_PORT: String(this.config.port),
        GEMINI_WEB_CONFIG_DIR: this.config.configDir
      }
    });
    child.unref();

    const deadline = Date.now() + this.startupTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(100);
      const health = await this.checkHealth(800);
      if (health) {
        return;
      }
    }

    throw new HubCommandError({
      code: "TIMEOUT",
      message: "The hub daemon did not start within 5000 ms."
    });
  }

  private async request<T>(
    method: "GET" | "POST",
    pathname: string,
    body?: unknown,
    timeoutMs = 210_000
  ): Promise<T> {
    await this.ensureDaemon();
    const token = ensureToken(this.config.tokenPath);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${pathname}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HubCommandError({
        code: "INTERNAL_ERROR",
        message: `Hub request failed: ${msg}`
      });
    }

    const parsed = (await response.json()) as ApiResponse<T>;
    if (!parsed.ok) {
      throw new HubCommandError(parsed.error);
    }

    return parsed.data;
  }

  ask(payload: AskPayload): Promise<AskResult> {
    const reqTimeoutMs = (payload.timeoutMs ?? 180_000) + 30_000;
    return this.request<AskResult>("POST", "/api/ask", payload, reqTimeoutMs);
  }

  newChat(payload: NewChatPayload = {}): Promise<NewChatResult> {
    return this.request<NewChatResult>("POST", "/api/new-chat", payload, 30_000);
  }

  readChat(payload: ReadChatPayload = {}): Promise<ReadChatResult> {
    return this.request<ReadChatResult>("POST", "/api/read-chat", payload, 30_000);
  }

  stop(payload: StopPayload = {}): Promise<StopResult> {
    return this.request<StopResult>("POST", "/api/stop", payload, 30_000);
  }

  status(): Promise<HubStatus> {
    return this.request<HubStatus>("GET", "/api/status", undefined, 10_000);
  }

  inspectDom(payload: InspectDomPayload = {}): Promise<InspectDomCommandResult> {
    return this.request<InspectDomCommandResult>("POST", "/api/inspect-dom", payload, 30_000);
  }

  listModels(payload: ListModelsPayload = {}): Promise<ListModelsResult> {
    return this.request<ListModelsResult>("POST", "/api/models", payload, 30_000);
  }

  selectModel(payload: SelectModelPayload): Promise<SelectModelResult> {
    return this.request<SelectModelResult>("POST", "/api/select-model", payload, 30_000);
  }

  taskStart(payload: TaskStartPayload): Promise<TaskStartResult> {
    const reqTimeoutMs = (payload.timeoutMs ?? 60_000) + 30_000;
    return this.request<TaskStartResult>("POST", "/api/task-start", payload, reqTimeoutMs);
  }

  taskStatus(payload: TaskStatusPayload): Promise<TaskStatusResult> {
    return this.request<TaskStatusResult>("POST", "/api/task-status", payload, 30_000);
  }

  taskResult(payload: TaskResultPayload): Promise<TaskResultResult> {
    return this.request<TaskResultResult>("POST", "/api/task-result", payload, 30_000);
  }
}
