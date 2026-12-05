import type {
  AskPayload,
  AskResult,
  BridgeError,
  BridgeErrorCode,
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

/**
 * Error thrown by the hub or hub client with a structured bridge error code.
 */
export class HubCommandError extends Error {
  readonly code: BridgeErrorCode;
  readonly partialText?: string;
  readonly details?: Record<string, unknown>;

  constructor(err: BridgeError) {
    super(err.message);
    this.name = "HubCommandError";
    this.code = err.code;
    this.partialText = err.partialText;
    this.details = err.details;
  }

  toBridgeError(): BridgeError {
    return {
      code: this.code,
      message: this.message,
      ...(this.partialText !== undefined ? { partialText: this.partialText } : {}),
      ...(this.details !== undefined ? { details: this.details } : {})
    };
  }
}

/**
 * Common command interface implemented by HubServer and HubClient.
 */
export interface GeminiExecutor {
  ask(payload: AskPayload): Promise<AskResult>;
  newChat(payload?: NewChatPayload): Promise<NewChatResult>;
  readChat(payload?: ReadChatPayload): Promise<ReadChatResult>;
  stop(payload?: StopPayload): Promise<StopResult>;
  status(): Promise<HubStatus>;
  inspectDom(payload?: InspectDomPayload): Promise<InspectDomCommandResult>;
  listModels(payload?: ListModelsPayload): Promise<ListModelsResult>;
  selectModel(payload: SelectModelPayload): Promise<SelectModelResult>;
  taskStart(payload: TaskStartPayload): Promise<TaskStartResult>;
  taskStatus(payload: TaskStatusPayload): Promise<TaskStatusResult>;
  taskResult(payload: TaskResultPayload): Promise<TaskResultResult>;
}
