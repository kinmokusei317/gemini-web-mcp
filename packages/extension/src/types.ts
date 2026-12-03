import type {
  BridgeError,
  ChatMessage,
  DomInspectionResult,
  GeminiTabInfo,
  ProgressStage,
  SelectorConfig
} from "@agy-gemini-web/protocol";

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
      timeoutMs: number;
      includeThoughts?: boolean;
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
