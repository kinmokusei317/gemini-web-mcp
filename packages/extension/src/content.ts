import { mergeSelectors } from "@agy-gemini-web/protocol";
import {
  GeminiDomError,
  askGemini,
  clickNewChat,
  inspectDom,
  listModelsFromDom,
  readChat,
  selectModelInDom,
  stopGeneration
} from "./dom/gemini.js";
import type { ContentRequest, ContentResponse } from "./types.js";

const globalWithFlag = window as Window & { __agyGeminiBridgeLoaded?: boolean };
const activeControllers = new Map<string, AbortController>();

function toBridgeError(err: unknown): {
  code: "EXTENSION_DISCONNECTED" | "AUTH_REQUIRED" | "CHALLENGE_DETECTED" | "SELECTOR_NOT_FOUND" | "MODEL_NOT_FOUND" | "TIMEOUT" | "CANCELLED" | "TAB_ERROR" | "INTERNAL_ERROR";
  message: string;
  partialText?: string;
  details?: Record<string, unknown>;
} {
  if (err instanceof GeminiDomError) {
    return err.toBridgeError();
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: "INTERNAL_ERROR",
    message
  };
}

async function handleContentRequest(message: ContentRequest): Promise<ContentResponse> {
  try {
    switch (message.type) {
      case "PING":
        return {
          ok: true,
          data: { url: window.location.href, title: document.title }
        };

      case "CANCEL": {
        const controller = activeControllers.get(message.requestId);
        if (controller) {
          controller.abort();
        }
        return { ok: true, data: { cancelled: Boolean(controller) } };
      }

      case "ASK": {
        const selectors = mergeSelectors(message.selectorOverrides);
        const controller = new AbortController();
        activeControllers.set(message.requestId, controller);
        try {
          const result = await askGemini(
            document,
            window,
            selectors,
            {
              prompt: message.prompt,
              model: message.model,
              thinkingLevel: message.thinkingLevel,
              timeoutMs: message.timeoutMs,
              includeThoughts: message.includeThoughts,
              signal: controller.signal
            },
            (progress) => {
              void chrome.runtime
                .sendMessage({
                  type: "CONTENT_PROGRESS",
                  requestId: message.requestId,
                  stage: progress.stage,
                  partialText: progress.partialText
                })
                .catch(() => {});
            }
          );
          return { ok: true, data: result };
        } finally {
          activeControllers.delete(message.requestId);
        }
      }

      case "NEW_CHAT_CLICK": {
        const selectors = mergeSelectors(message.selectorOverrides);
        const clicked = clickNewChat(document, window, selectors);
        return { ok: true, data: { clicked, chatUrl: window.location.href } };
      }

      case "READ_CHAT": {
        const selectors = mergeSelectors(message.selectorOverrides);
        const messages = readChat(document, window, selectors, {
          lastN: message.lastN,
          includeThoughts: message.includeThoughts
        });
        return {
          ok: true,
          data: {
            chatUrl: window.location.href,
            messages
          }
        };
      }

      case "STOP": {
        const selectors = mergeSelectors(message.selectorOverrides);
        const res = stopGeneration(document, window, selectors);
        return {
          ok: true,
          data: {
            stopped: res.stopped,
            chatUrl: window.location.href
          }
        };
      }

      case "LIST_MODELS": {
        const selectors = mergeSelectors(message.selectorOverrides);
        const result = await listModelsFromDom(document, window, selectors);
        return { ok: true, data: result };
      }

      case "SELECT_MODEL": {
        const selectors = mergeSelectors(message.selectorOverrides);
        const result = await selectModelInDom(document, window, selectors, {
          model: message.model,
          thinkingLevel: message.thinkingLevel
        });
        return { ok: true, data: result };
      }

      case "INSPECT_DOM": {
        const selectors = mergeSelectors(message.selectorOverrides);
        const inspection = inspectDom(document, window, selectors);
        return { ok: true, data: { inspection } };
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: toBridgeError(err)
    };
  }
}

if (!globalWithFlag.__agyGeminiBridgeLoaded) {
  globalWithFlag.__agyGeminiBridgeLoaded = true;

  chrome.runtime.onMessage.addListener((rawMessage: unknown, _sender, sendResponse) => {
    const msg = rawMessage as ContentRequest | undefined;
    if (!msg || typeof msg.type !== "string") {
      return false;
    }

    const handledTypes = new Set([
      "PING",
      "ASK",
      "NEW_CHAT_CLICK",
      "READ_CHAT",
      "STOP",
      "LIST_MODELS",
      "SELECT_MODEL",
      "INSPECT_DOM",
      "CANCEL"
    ]);
    if (!handledTypes.has(msg.type)) {
      return false;
    }

    void handleContentRequest(msg).then(sendResponse);
    return true;
  });
}
