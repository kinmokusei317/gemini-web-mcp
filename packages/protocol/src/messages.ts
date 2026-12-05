import type { SelectorConfig } from "./selectors.js";

/**
 * Typed error codes returned across the bridge.
 */
export type BridgeErrorCode =
  | "EXTENSION_DISCONNECTED"
  | "AUTH_REQUIRED"
  | "CHALLENGE_DETECTED"
  | "SELECTOR_NOT_FOUND"
  | "MODEL_NOT_FOUND"
  | "SUBMIT_FAILED"
  | "GEMINI_ERROR"
  | "TIMEOUT"
  | "CANCELLED"
  | "TAB_ERROR"
  | "TASK_UNSUPPORTED"
  | "TASK_AMBIGUOUS"
  | "TASK_REF_INVALID"
  | "TASK_MODE_ACTIVE"
  | "INTERNAL_ERROR";

/**
 * Supported thinking-level values passed from callers.
 */
export type ThinkingLevel =
  | "off"
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "auto"
  | (string & {});

/**
 * Single Gemini Web model option inside the picker menu.
 */
export interface GeminiModelOption {
  title: string;
  description?: string;
  selected: boolean;
  disabled: boolean;
}

/**
 * Single thinking-level option exposed by Gemini Web.
 */
export interface ThinkingLevelOption {
  label: string;
  description?: string;
  normalized?: string;
  selected: boolean;
  disabled: boolean;
}

/**
 * Summary of a visible toolbar button for DOM diagnostics.
 */
export interface ToolbarButtonInfo {
  text: string;
  ariaLabel: string | null;
  testId: string | null;
  className: string;
}

/**
 * Structured error returned by the extension or hub.
 */
export interface BridgeError {
  code: BridgeErrorCode;
  message: string;
  partialText?: string;
  details?: Record<string, unknown>;
}

/**
 * Metadata for one open Gemini browser tab.
 */
export interface GeminiTabInfo {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
  discarded?: boolean;
  status?: string;
}

/**
 * Single conversation message extracted from Gemini Web.
 */
export interface ChatMessage {
  role: "user" | "model";
  text: string;
  thoughts?: string;
}

/**
 * Selector probe entry from DOM diagnostics.
 */
export interface SelectorDiagnostic {
  matchedSelector: string | null;
  count: number;
  visibleCount: number;
}

/**
 * Full DOM diagnostic result for a Gemini tab.
 */
export interface DomInspectionResult {
  url: string;
  title: string;
  authRequired: boolean;
  challengeDetected: boolean;
  issueDetails?: string;
  currentModel?: string | null;
  toolbarButtons?: ToolbarButtonInfo[];
  selectors: Record<keyof SelectorConfig, SelectorDiagnostic>;
}

/**
 * Supported bridge commands sent from Hub to Extension.
 */
export type CommandAction =
  | "ask"
  | "new_chat"
  | "read_chat"
  | "stop"
  | "list_tabs"
  | "inspect_dom"
  | "list_models"
  | "select_model"
  | "task_start"
  | "task_status"
  | "task_result";

export interface AskPayload {
  prompt: string;
  newChat?: boolean;
  chatUrl?: string;
  tabId?: number;
  timeoutMs?: number;
  includeThoughts?: boolean;
  openNewTab?: boolean;
  focusTab?: boolean;
  model?: string;
  thinkingLevel?: string;
}

export interface AskResult {
  answer: string;
  thoughts?: string;
  chatUrl: string;
  tabId: number;
  durationMs: number;
  selectedModel?: string;
  selectedThinkingLevel?: string;
  thinkingLevelApplied?: boolean;
  modelNote?: string;
  /** Mode label shown on the Gemini Web mode picker after the answer completed. */
  activeMode?: string;
}

export interface NewChatPayload {
  tabId?: number;
  openNewTab?: boolean;
  focusTab?: boolean;
  model?: string;
  thinkingLevel?: string;
}

export interface NewChatResult {
  chatUrl: string;
  tabId: number;
  selectedModel?: string;
  selectedThinkingLevel?: string;
  thinkingLevelApplied?: boolean;
  modelNote?: string;
}

export interface ReadChatPayload {
  chatUrl?: string;
  tabId?: number;
  lastN?: number;
  includeThoughts?: boolean;
}

export interface ReadChatResult {
  chatUrl: string;
  tabId: number;
  messages: ChatMessage[];
}

export interface StopPayload {
  tabId?: number;
  chatUrl?: string;
}

export interface StopResult {
  stopped: boolean;
  /** Number of queued or active hub commands that the stop request cancelled. */
  cancelledCommands?: number;
  chatUrl: string;
  tabId: number;
}

export interface ListTabsPayload {
  includeInactive?: boolean;
}

export interface ListTabsResult {
  tabs: GeminiTabInfo[];
}

export interface InspectDomPayload {
  tabId?: number;
  chatUrl?: string;
}

export interface InspectDomCommandResult extends DomInspectionResult {
  tabId: number;
}

export interface ListModelsPayload {
  tabId?: number;
  chatUrl?: string;
}

export interface ListModelsResult {
  tabId: number;
  chatUrl: string;
  currentModel: string | null;
  currentThinkingLevel: string | null;
  models: GeminiModelOption[];
  thinkingLevels: ThinkingLevelOption[];
  hasSeparateThinkingControl: boolean;
}

export interface SelectModelPayload {
  model?: string;
  thinkingLevel?: string;
  tabId?: number;
  chatUrl?: string;
}

export interface SelectModelResult {
  tabId: number;
  chatUrl: string;
  selectedModel: string | null;
  selectedThinkingLevel: string | null;
  thinkingLevelApplied: boolean;
  availableModels: GeminiModelOption[];
  availableThinkingLevels: ThinkingLevelOption[];
  note?: string;
}

export type GeminiTaskState =
  | "queued"
  | "running"
  | "completed"
  | "needs_confirmation"
  | "failed"
  | "unknown"
  | "unavailable";

export type GeminiTaskEvidenceSource =
  | "public_documented_label"
  | "operator_observed_signed_out"
  | "synthetic_unvalidated"
  | "bridge_inferred";

export interface GeminiTaskEvidence {
  kind: string;
  scope: string;
  source: GeminiTaskEvidenceSource;
  detail: string;
  state?: GeminiTaskState;
  label?: string;
}

export type GeminiTaskSubmission = "acknowledged" | "ambiguous" | "not_submitted";

export interface TaskStartPayload {
  prompt: string;
  timeoutMs?: number;
  focusTab?: boolean;
}

export interface TaskStartResult {
  submission: GeminiTaskSubmission;
  state: GeminiTaskState;
  taskRef?: string;
  threadId?: string;
  url: string;
  tabId: number;
  durationMs: number;
  evidence: GeminiTaskEvidence[];
  manualCheck?: string;
}

export interface TaskStatusPayload {
  taskRef: string;
  tabId?: number;
  timeoutMs?: number;
  openMissingTab?: boolean;
}

export interface TaskStatusResult {
  taskRef: string;
  threadId: string;
  state: GeminiTaskState;
  url: string;
  tabId: number;
  evidence: GeminiTaskEvidence[];
  statusLabel?: string;
  diagnostic?: string;
}

export type TaskResultPayload = TaskStatusPayload;

export interface TaskResultResult extends TaskStatusResult {
  resultStatus: "returned" | "withheld_not_complete" | "unavailable";
  result?: string;
}

export interface CommandPayloadMap {
  ask: AskPayload;
  new_chat: NewChatPayload;
  read_chat: ReadChatPayload;
  stop: StopPayload;
  list_tabs: ListTabsPayload;
  inspect_dom: InspectDomPayload;
  list_models: ListModelsPayload;
  select_model: SelectModelPayload;
  task_start: TaskStartPayload;
  task_status: TaskStatusPayload;
  task_result: TaskResultPayload;
}

export interface CommandResultMap {
  ask: AskResult;
  new_chat: NewChatResult;
  read_chat: ReadChatResult;
  stop: StopResult;
  list_tabs: ListTabsResult;
  inspect_dom: InspectDomCommandResult;
  list_models: ListModelsResult;
  select_model: SelectModelResult;
  task_start: TaskStartResult;
  task_status: TaskStatusResult;
  task_result: TaskResultResult;
}

export type ProgressStage =
  | "navigating"
  | "injecting"
  | "submitted"
  | "thinking"
  | "streaming";

export interface HelloMessage {
  type: "hello";
  token: string;
  extensionVersion: string;
  clientId: string;
  tabs?: GeminiTabInfo[];
}

export interface PongMessage {
  type: "pong";
  ts: number;
}

export interface CommandProgressMessage {
  type: "command_progress";
  requestId: string;
  stage: ProgressStage;
  partialText?: string;
  ts: number;
}

export type CommandResultMessage =
  | {
      type: "command_result";
      requestId: string;
      ok: true;
      result: unknown;
    }
  | {
      type: "command_result";
      requestId: string;
      ok: false;
      error: BridgeError;
    };

export interface TabsUpdateMessage {
  type: "tabs_update";
  tabs: GeminiTabInfo[];
}

export type ExtensionToHubMessage =
  | HelloMessage
  | PongMessage
  | CommandProgressMessage
  | CommandResultMessage
  | TabsUpdateMessage;

export interface HelloAckMessage {
  type: "hello_ack";
  heartbeatIntervalMs: number;
  serverVersion: string;
}

export interface PingMessage {
  type: "ping";
  ts: number;
}

export interface CommandMessage<A extends CommandAction = CommandAction> {
  type: "command";
  requestId: string;
  action: A;
  payload: CommandPayloadMap[A];
  timeoutMs: number;
}

export interface CancelMessage {
  type: "cancel";
  requestId: string;
  reason?: string;
}

export type HubToExtensionMessage =
  | HelloAckMessage
  | PingMessage
  | CommandMessage
  | CancelMessage;

/**
 * Structured event entry stored in the hub log buffer.
 */
export interface LogEntry {
  ts: string;
  level: "info" | "warn" | "error";
  event: string;
  message: string;
  requestId?: string;
}

/**
 * Snapshot of the hub state returned by /api/status.
 */
export interface HubStatus {
  ok: boolean;
  pid: number;
  version: string;
  uptimeMs: number;
  extensionConnected: boolean;
  extensionVersion: string | null;
  clientId: string | null;
  lastHeartbeatAt: string | null;
  queue: {
    activeId: string | null;
    pendingCount: number;
  };
  tabs: GeminiTabInfo[];
  logs: LogEntry[];
}
