import type {
  BridgeError,
  ChatMessage,
  DomInspectionResult,
  GeminiModelOption,
  GeminiTabInfo,
  ProgressStage,
  SelectorConfig,
  TaskResultResult,
  TaskStartResult,
  TaskStatusResult,
  ThinkingLevelOption
} from "@gemini-web-mcp/protocol";

export type ConnectionState = "connected" | "connecting" | "disconnected" | "missing_token";

export interface PopupState {
  connectionState: ConnectionState;
  statusMessage: string;
  bridgeUrl: string;
  token: string;
  clientId: string;
  tabs: GeminiTabInfo[];
  logs: string[];
}

export type ContentRequest =
  | { type: "PING" }
  | {
      type: "ASK";
      requestId: string;
      prompt: string;
      model?: string;
      thinkingLevel?: string;
      timeoutMs: number;
      includeThoughts?: boolean;
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "LIST_MODELS";
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "SELECT_MODEL";
      model?: string;
      thinkingLevel?: string;
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "TASK_START";
      requestId: string;
      prompt: string;
      timeoutMs?: number;
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "TASK_STATUS";
      taskRef: string;
      timeoutMs?: number;
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "TASK_RESULT";
      taskRef: string;
      timeoutMs?: number;
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "NEW_CHAT_CLICK";
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "READ_CHAT";
      lastN?: number;
      includeThoughts?: boolean;
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "STOP";
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "INSPECT_DOM";
      selectorOverrides?: Partial<SelectorConfig>;
    }
  | {
      type: "CANCEL";
      requestId: string;
    };

export type ContentResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: BridgeError };

export interface ContentProgressEvent {
  type: "CONTENT_PROGRESS";
  requestId: string;
  stage: ProgressStage;
  partialText?: string;
}

export interface AskContentData {
  answer: string;
  thoughts?: string;
  chatUrl: string;
  durationMs: number;
  selectedModel?: string;
  selectedThinkingLevel?: string;
  thinkingLevelApplied?: boolean;
  modelNote?: string;
  activeMode?: string;
}

export type TaskStartContentData = Omit<TaskStartResult, "tabId">;

export type TaskStatusContentData = Omit<TaskStatusResult, "tabId">;

export type TaskResultContentData = Omit<TaskResultResult, "tabId">;

export interface NewChatClickContentData {
  clicked: boolean;
  ready: boolean;
  chatUrl: string;
}

export interface ListModelsContentData {
  chatUrl: string;
  currentModel: string | null;
  currentThinkingLevel: string | null;
  models: GeminiModelOption[];
  thinkingLevels: ThinkingLevelOption[];
  hasSeparateThinkingControl: boolean;
}

export interface SelectModelContentData {
  chatUrl: string;
  selectedModel: string | null;
  selectedThinkingLevel: string | null;
  thinkingLevelApplied: boolean;
  availableModels: GeminiModelOption[];
  availableThinkingLevels: ThinkingLevelOption[];
  note?: string;
}

export interface ReadChatContentData {
  chatUrl: string;
  messages: ChatMessage[];
}

export interface StopContentData {
  stopped: boolean;
  chatUrl: string;
}

export interface InspectDomContentData {
  inspection: DomInspectionResult;
}

export type PopupRequest =
  | { type: "GET_POPUP_STATE" }
  | { type: "SAVE_SETTINGS"; bridgeUrl: string; token: string }
  | { type: "OPEN_GEMINI" }
  | { type: "INSPECT_ACTIVE_TAB" };

export type PopupResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string };
