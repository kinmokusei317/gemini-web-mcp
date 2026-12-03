import type {
  BridgeError,
  BridgeErrorCode,
  ChatMessage,
  DomInspectionResult,
  ProgressStage,
  SelectorConfig,
  SelectorDiagnostic,
  ToolbarButtonInfo
} from "@agy-gemini-web/protocol";
import { domToMarkdown } from "./markdown.js";
import {
  findModelPickerButton,
  getCleanElementText,
  listGeminiModels,
  selectModelAndThinking,
  type ListModelsDomResult,
  type SelectModelDomResult
} from "./model.js";
import { findAll, findFirst, isVisible, querySelectorAllDeep } from "./query.js";

/**
 * Typed error raised by Gemini DOM automation helpers.
 */
export class GeminiDomError extends Error {
  readonly code: BridgeErrorCode;
  readonly partialText?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: BridgeErrorCode,
    message: string,
    options?: { partialText?: string; details?: Record<string, unknown> }
  ) {
    super(message);
    this.name = "GeminiDomError";
    this.code = code;
    this.partialText = options?.partialText;
    this.details = options?.details;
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

export interface PageIssue {
  code: "AUTH_REQUIRED" | "CHALLENGE_DETECTED";
  message: string;
}

const CHALLENGE_SELECTORS = [
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[title*="reCAPTCHA" i]',
  ".g-recaptcha",
  "#cf-turnstile",
  "#captcha-form",
  "[data-sitekey]"
];

const SIGN_IN_SELECTORS = [
  'a[href*="accounts.google.com"]',
  'button[aria-label*="Sign in" i]',
  'button[aria-label*="로그인"]'
];

function matchesAnySelector(el: Element, selectors: readonly string[]): boolean {
  for (const selector of selectors) {
    try {
      if (el.matches(selector)) {
        return true;
      }
    } catch {
      // Ignore selectors unsupported by Element.matches in older engines.
    }
  }
  return false;
}

function isButtonDisabled(el: Element): boolean {
  if ((el as HTMLButtonElement).disabled === true) {
    return true;
  }
  if (el.hasAttribute("disabled")) {
    return true;
  }
  if (el.getAttribute("aria-disabled") === "true") {
    return true;
  }
  return el.classList.contains("disabled");
}

/**
 * Detect Google sign-in gates and anti-bot challenges on the page.
 */
export function detectPageIssue(
  doc: Document,
  win: Window,
  selectors: SelectorConfig
): PageIssue | null {
  const challenge = findFirst(doc, CHALLENGE_SELECTORS, { visibleOnly: true, win });
  if (challenge.element) {
    return {
      code: "CHALLENGE_DETECTED",
      message: "Verification challenge detected. Complete the check in your browser window."
    };
  }

  const href = win.location?.href ?? doc.URL ?? "";
  try {
    const parsed = new URL(href);
    if (
      parsed.hostname === "accounts.google.com" ||
      parsed.pathname.startsWith("/signin") ||
      parsed.pathname.startsWith("/ServiceLogin")
    ) {
      return {
        code: "AUTH_REQUIRED",
        message: "Google sign-in page detected. Sign in to Gemini in your browser."
      };
    }
  } catch {
    // Ignore non-URL synthetic documents in tests.
  }

  const promptInput = findFirst(doc, selectors.promptInput, { visibleOnly: true, win });
  if (!promptInput.element) {
    const signInHit = findFirst(doc, SIGN_IN_SELECTORS, { visibleOnly: true, win });
    if (signInHit.element) {
      return {
        code: "AUTH_REQUIRED",
        message: "Google sign-in button detected without an active prompt input. Sign in to Gemini."
      };
    }

    const buttonsAndLinks = querySelectorAllDeep(doc, "a, button");
    for (const el of buttonsAndLinks) {
      if (!isVisible(el, win)) {
        continue;
      }
      const label = (el.textContent ?? "").trim();
      if (/^(sign in|로그인)$/i.test(label)) {
        return {
          code: "AUTH_REQUIRED",
          message: "Sign-in prompt detected without a chat box. Sign in to Gemini in your browser."
        };
      }
    }
  }

  return null;
}

/**
 * Inject prompt text safely into a Gemini contenteditable editor or textarea.
 */
export function setPromptText(inputEl: Element, text: string, win: Window): void {
  const htmlEl = inputEl as HTMLElement;
  htmlEl.focus?.();

  if (inputEl.tagName.toUpperCase() === "TEXTAREA") {
    const textarea = inputEl as HTMLTextAreaElement;
    textarea.value = text;
    dispatchInputEvents(textarea, text, win);
    return;
  }

  inputEl.classList.remove("ql-blank");
  inputEl.replaceChildren();

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    const p = inputEl.ownerDocument.createElement("p");
    if (line.length === 0) {
      p.appendChild(inputEl.ownerDocument.createElement("br"));
    } else {
      p.textContent = line;
    }
    inputEl.appendChild(p);
  }

  try {
    const selection = win.getSelection?.();
    if (selection && inputEl.lastChild) {
      const range = inputEl.ownerDocument.createRange();
      range.selectNodeContents(inputEl.lastChild);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } catch {
    // Ignore selection errors in headless DOM environments.
  }

  dispatchInputEvents(inputEl, text, win);
}

type WindowWithConstructors = Window & typeof globalThis;

function dispatchInputEvents(target: Element, text: string, win: Window): void {
  const view = win as WindowWithConstructors;
  const InputEvt = typeof view.InputEvent === "function" ? view.InputEvent : view.Event;
  const beforeEvent =
    InputEvt === view.InputEvent
      ? new view.InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text
        })
      : new view.Event("beforeinput", { bubbles: true, cancelable: true });
  target.dispatchEvent(beforeEvent);

  const inputEvent =
    InputEvt === view.InputEvent
      ? new view.InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text
        })
      : new view.Event("input", { bubbles: true, cancelable: true });
  target.dispatchEvent(inputEvent);

  target.dispatchEvent(new view.Event("change", { bubbles: true }));
}

function findSendButton(
  doc: Document,
  win: Window,
  selectors: SelectorConfig
): Element | null {
  for (const selector of selectors.sendButton) {
    const matches = querySelectorAllDeep(doc, selector);
    for (const el of matches) {
      if (!isVisible(el, win)) {
        continue;
      }
      if (isButtonDisabled(el)) {
        continue;
      }
      if (matchesAnySelector(el, selectors.stopButton) || el.classList.contains("stop")) {
        continue;
      }
      return el;
    }
  }
  return null;
}

function findStopButton(
  doc: Document,
  win: Window,
  selectors: SelectorConfig
): Element | null {
  const hit = findFirst(doc, selectors.stopButton, { visibleOnly: true, win });
  if (hit.element && !isButtonDisabled(hit.element)) {
    return hit.element;
  }
  return null;
}

function isGenerating(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  latestResponse: Element | null
): boolean {
  if (findStopButton(doc, win, selectors)) {
    return true;
  }

  if (latestResponse) {
    const inside = findFirst(latestResponse, selectors.busyIndicator, {
      visibleOnly: true,
      win
    });
    return inside.element !== null;
  }

  const scopedBusySelectors = selectors.busyIndicator.filter(
    (selector) => selector !== '[aria-busy="true"]'
  );
  if (scopedBusySelectors.length === 0) {
    return false;
  }

  const globalBusy = findFirst(doc, scopedBusySelectors, { visibleOnly: true, win });
  return globalBusy.element !== null;
}

function extractResponseParts(
  responseEl: Element,
  win: Window,
  selectors: SelectorConfig,
  includeThoughts: boolean
): { answer: string; thoughts: string; hasFooter: boolean } {
  let thoughts = "";
  if (includeThoughts) {
    const thoughtBlocks = findAll(responseEl, selectors.thoughts, {
      visibleOnly: false,
      win
    }).elements;
    const thoughtParts = thoughtBlocks
      .map((el) => domToMarkdown(el, { includeThoughts: true }))
      .filter((part) => part.length > 0);
    thoughts = thoughtParts.join("\n\n").trim();
  }

  const contentHit = findFirst(responseEl, selectors.messageContent, {
    visibleOnly: false,
    win
  });
  const answerTarget = contentHit.element ?? responseEl;
  const answer = domToMarkdown(answerTarget, { includeThoughts: false });
  const hasFooter =
    findFirst(responseEl, selectors.responseFooter, { visibleOnly: true, win }).element !== null;

  return { answer, thoughts, hasFooter };
}

function triggerEnterSubmit(inputEl: Element, win: Window): void {
  const view = win as WindowWithConstructors;
  const KeyboardEvt = view.KeyboardEvent;
  const init: KeyboardEventInit = {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true
  };
  inputEl.dispatchEvent(new KeyboardEvt("keydown", init));
  inputEl.dispatchEvent(new KeyboardEvt("keypress", init));
  inputEl.dispatchEvent(new KeyboardEvt("keyup", init));
}

async function waitForCondition<T>(
  doc: Document,
  win: Window,
  check: () => T | null,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T | null> {
  const immediate = check();
  if (immediate !== null) {
    return immediate;
  }

  return new Promise<T | null>((resolve) => {
    let settled = false;
    let observer: MutationObserver | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (value: T | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      observer?.disconnect();
      if (pollTimer !== null) {
        clearInterval(pollTimer);
      }
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
      }
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };

    const onAbort = (): void => finish(null);
    if (signal) {
      if (signal.aborted) {
        finish(null);
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const evaluate = (): void => {
      const hit = check();
      if (hit !== null) {
        finish(hit);
      }
    };

    const view = win as WindowWithConstructors;
    const target = doc.body ?? doc.documentElement;
    if (target && typeof view.MutationObserver === "function") {
      const obs = new view.MutationObserver(evaluate);
      obs.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true
      });
      observer = obs;
    }

    pollTimer = setInterval(evaluate, 100);
    deadlineTimer = setTimeout(() => finish(null), timeoutMs);
  });
}

export interface AskDomOptions {
  prompt: string;
  model?: string;
  thinkingLevel?: string;
  includeThoughts?: boolean;
  timeoutMs?: number;
  inputWaitTimeoutMs?: number;
  sendWaitTimeoutMs?: number;
  menuWaitTimeoutMs?: number;
  quietWithFooterMs?: number;
  quietWithoutFooterMs?: number;
  progressIntervalMs?: number;
  signal?: AbortSignal;
}

export interface AskDomProgress {
  stage: ProgressStage;
  partialText?: string;
}

export interface AskDomResult {
  answer: string;
  thoughts?: string;
  chatUrl: string;
  durationMs: number;
  selectedModel?: string;
  selectedThinkingLevel?: string;
  thinkingLevelApplied?: boolean;
  modelNote?: string;
}

function createModelDomError(
  code: "AUTH_REQUIRED" | "CHALLENGE_DETECTED" | "SELECTOR_NOT_FOUND" | "MODEL_NOT_FOUND" | "CANCELLED",
  message: string,
  details?: Record<string, unknown>
): GeminiDomError {
  return new GeminiDomError(code, message, details ? { details } : undefined);
}

/**
 * List available models and thinking levels on the active Gemini page.
 */
export async function listModelsFromDom(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  options?: { menuWaitTimeoutMs?: number; signal?: AbortSignal }
): Promise<ListModelsDomResult> {
  return listGeminiModels(doc, win, selectors, {
    menuWaitTimeoutMs: options?.menuWaitTimeoutMs,
    signal: options?.signal,
    checkPageIssue: () => detectPageIssue(doc, win, selectors),
    createError: createModelDomError
  });
}

/**
 * Select a model and thinking level on the active Gemini page.
 */
export async function selectModelInDom(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  request: { model?: string; thinkingLevel?: string },
  options?: { menuWaitTimeoutMs?: number; signal?: AbortSignal }
): Promise<SelectModelDomResult> {
  return selectModelAndThinking(doc, win, selectors, request, {
    menuWaitTimeoutMs: options?.menuWaitTimeoutMs,
    signal: options?.signal,
    checkPageIssue: () => detectPageIssue(doc, win, selectors),
    createError: createModelDomError
  });
}

/**
 * Submit a prompt to Gemini Web and wait for the streamed response to finish.
 */
export async function askGemini(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  options: AskDomOptions,
  onProgress?: (progress: AskDomProgress) => void
): Promise<AskDomResult> {
  const startedAt = Date.now();
  const totalTimeoutMs = options.timeoutMs ?? 180_000;
  const inputWaitTimeoutMs = options.inputWaitTimeoutMs ?? 10_000;
  const sendWaitTimeoutMs = options.sendWaitTimeoutMs ?? 3_000;
  const quietWithFooterMs = options.quietWithFooterMs ?? 1_200;
  const quietWithoutFooterMs = options.quietWithoutFooterMs ?? 3_500;
  const progressIntervalMs = options.progressIntervalMs ?? 1_500;

  const initialIssue = detectPageIssue(doc, win, selectors);
  if (initialIssue) {
    throw new GeminiDomError(initialIssue.code, initialIssue.message);
  }

  const inputEl = await waitForCondition(
    doc,
    win,
    () => findFirst(doc, selectors.promptInput, { visibleOnly: true, win }).element,
    inputWaitTimeoutMs,
    options.signal
  );

  if (options.signal?.aborted) {
    throw new GeminiDomError("CANCELLED", "Request cancelled while waiting for prompt input.");
  }

  if (!inputEl) {
    const lateIssue = detectPageIssue(doc, win, selectors);
    if (lateIssue) {
      throw new GeminiDomError(lateIssue.code, lateIssue.message);
    }
    throw new GeminiDomError(
      "SELECTOR_NOT_FOUND",
      "Could not find the Gemini prompt input element."
    );
  }

  let selectedModel: string | undefined;
  let selectedThinkingLevel: string | undefined;
  let thinkingLevelApplied: boolean | undefined;
  let modelNote: string | undefined;

  if (options.model?.trim() || options.thinkingLevel?.trim()) {
    onProgress?.({ stage: "navigating" });
    const selection = await selectModelInDom(
      doc,
      win,
      selectors,
      {
        model: options.model,
        thinkingLevel: options.thinkingLevel
      },
      {
        menuWaitTimeoutMs: options.menuWaitTimeoutMs,
        signal: options.signal
      }
    );
    selectedModel = selection.selectedModel ?? undefined;
    selectedThinkingLevel = selection.selectedThinkingLevel ?? undefined;
    thinkingLevelApplied = selection.thinkingLevelApplied;
    modelNote = selection.note;
  }

  const activeInputEl =
    findFirst(doc, selectors.promptInput, { visibleOnly: true, win }).element ?? inputEl;

  const initialResponses = findAll(doc, selectors.modelResponse, {
    visibleOnly: false,
    win
  }).elements;
  const initialCount = initialResponses.length;
  const initialLastEl = initialResponses[initialCount - 1] ?? null;
  const initialLastAnswer = initialLastEl
    ? extractResponseParts(initialLastEl, win, selectors, false).answer
    : "";

  onProgress?.({ stage: "injecting" });
  setPromptText(activeInputEl, options.prompt, win);

  const sendBtn = await waitForCondition(
    doc,
    win,
    () => findSendButton(doc, win, selectors),
    sendWaitTimeoutMs,
    options.signal
  );

  if (options.signal?.aborted) {
    throw new GeminiDomError("CANCELLED", "Request cancelled before sending prompt.");
  }

  if (sendBtn) {
    (sendBtn as HTMLElement).click();
  } else {
    triggerEnterSubmit(activeInputEl, win);
  }

  onProgress?.({ stage: "submitted" });

  return new Promise<AskDomResult>((resolve, reject) => {
    let settled = false;
    let started = false;
    let lastText = "";
    let lastThoughts = "";
    let lastChangeAt = Date.now();
    let lastProgressAt = 0;
    let lastStage: ProgressStage = "submitted";
    let observer: MutationObserver | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = (): void => {
      observer?.disconnect();
      if (pollTimer !== null) {
        clearInterval(pollTimer);
      }
      if (totalTimer !== null) {
        clearTimeout(totalTimer);
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: GeminiDomError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (result: AskDomResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = (): void => {
      const stopBtn = findStopButton(doc, win, selectors);
      if (stopBtn) {
        (stopBtn as HTMLElement).click();
      }
      fail(
        new GeminiDomError("CANCELLED", "Gemini generation was cancelled.", {
          partialText: lastText || undefined
        })
      );
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const evaluate = (): void => {
      if (settled) {
        return;
      }

      const issue = detectPageIssue(doc, win, selectors);
      if (issue) {
        fail(
          new GeminiDomError(issue.code, issue.message, {
            partialText: lastText || undefined
          })
        );
        return;
      }

      const responses = findAll(doc, selectors.modelResponse, {
        visibleOnly: false,
        win
      }).elements;

      let currentResponse: Element | null = null;
      if (responses.length > initialCount) {
        currentResponse = responses[responses.length - 1] ?? null;
        started = true;
      } else if (responses.length > 0 && responses.length === initialCount) {
        const tail = responses[responses.length - 1] ?? null;
        if (tail && tail !== initialLastEl) {
          currentResponse = tail;
          started = true;
        } else if (tail) {
          const probe = extractResponseParts(tail, win, selectors, false);
          if (probe.answer !== initialLastAnswer) {
            currentResponse = tail;
            started = true;
          }
        }
      }

      const generating = isGenerating(doc, win, selectors, currentResponse);
      if (generating) {
        started = true;
      }

      const now = Date.now();

      if (started && currentResponse) {
        const parts = extractResponseParts(
          currentResponse,
          win,
          selectors,
          Boolean(options.includeThoughts)
        );

        if (parts.answer !== lastText || parts.thoughts !== lastThoughts) {
          lastText = parts.answer;
          lastThoughts = parts.thoughts;
          lastChangeAt = now;
        }

        const stage: ProgressStage = lastText.trim().length > 0 ? "streaming" : "thinking";
        if (stage !== lastStage || now - lastProgressAt >= progressIntervalMs) {
          lastStage = stage;
          lastProgressAt = now;
          onProgress?.({
            stage,
            ...(lastText ? { partialText: lastText } : {})
          });
        }

        const quietMs = parts.hasFooter ? quietWithFooterMs : quietWithoutFooterMs;
        if (!generating && lastText.trim().length > 0 && now - lastChangeAt >= quietMs) {
          succeed({
            answer: lastText,
            ...(options.includeThoughts && lastThoughts ? { thoughts: lastThoughts } : {}),
            chatUrl: win.location?.href ?? doc.URL ?? "https://gemini.google.com/app",
            durationMs: now - startedAt,
            ...(selectedModel !== undefined ? { selectedModel } : {}),
            ...(selectedThinkingLevel !== undefined ? { selectedThinkingLevel } : {}),
            ...(thinkingLevelApplied !== undefined ? { thinkingLevelApplied } : {}),
            ...(modelNote !== undefined ? { modelNote } : {})
          });
        }
      } else if (started && generating) {
        const stage: ProgressStage = "thinking";
        if (stage !== lastStage || now - lastProgressAt >= progressIntervalMs) {
          lastStage = stage;
          lastProgressAt = now;
          onProgress?.({ stage });
        }
      }
    };

    const view = win as WindowWithConstructors;
    const target = doc.body ?? doc.documentElement;
    if (target && typeof view.MutationObserver === "function") {
      const obs = new view.MutationObserver(evaluate);
      obs.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true
      });
      observer = obs;
    }

    pollTimer = setInterval(evaluate, 150);
    totalTimer = setTimeout(() => {
      fail(
        new GeminiDomError("TIMEOUT", `Gemini response timed out after ${totalTimeoutMs} ms.`, {
          partialText: lastText || undefined
        })
      );
    }, totalTimeoutMs);

    evaluate();
  });
}

function compareDomOrder(a: Element, b: Element): number {
  if (a === b) {
    return 0;
  }
  const pos = a.compareDocumentPosition(b);
  if (pos & 4) {
    return -1;
  }
  if (pos & 2) {
    return 1;
  }
  return 0;
}

/**
 * Read user queries and model responses from the active Gemini page.
 */
export function readChat(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  options?: { lastN?: number; includeThoughts?: boolean }
): ChatMessage[] {
  const issue = detectPageIssue(doc, win, selectors);
  if (issue) {
    throw new GeminiDomError(issue.code, issue.message);
  }

  const users = findAll(doc, selectors.userQuery, { visibleOnly: false, win }).elements;
  const models = findAll(doc, selectors.modelResponse, { visibleOnly: false, win }).elements;

  const combined: Array<{ role: "user" | "model"; el: Element }> = [
    ...users.map((el) => ({ role: "user" as const, el })),
    ...models.map((el) => ({ role: "model" as const, el }))
  ];

  combined.sort((a, b) => compareDomOrder(a.el, b.el));

  const messages: ChatMessage[] = [];
  for (const item of combined) {
    if (item.role === "user") {
      const md = domToMarkdown(item.el, { includeThoughts: false });
      const text = md || (item.el.textContent ?? "").trim();
      if (text) {
        messages.push({ role: "user", text });
      }
      continue;
    }

    const parts = extractResponseParts(
      item.el,
      win,
      selectors,
      Boolean(options?.includeThoughts)
    );
    if (parts.answer || parts.thoughts) {
      messages.push({
        role: "model",
        text: parts.answer,
        ...(options?.includeThoughts && parts.thoughts ? { thoughts: parts.thoughts } : {})
      });
    }
  }

  if (options?.lastN && options.lastN > 0 && messages.length > options.lastN) {
    return messages.slice(-options.lastN);
  }

  return messages;
}

/**
 * Stop an active Gemini generation by clicking the visible stop button.
 */
export function stopGeneration(
  doc: Document,
  win: Window,
  selectors: SelectorConfig
): { stopped: boolean } {
  const stopBtn = findStopButton(doc, win, selectors);
  if (!stopBtn) {
    return { stopped: false };
  }
  (stopBtn as HTMLElement).click();
  return { stopped: true };
}

/**
 * Click the New chat control when present on the page.
 */
export function clickNewChat(
  doc: Document,
  win: Window,
  selectors: SelectorConfig
): boolean {
  const hit = findFirst(doc, selectors.newChatButton, { visibleOnly: true, win });
  if (!hit.element) {
    return false;
  }
  (hit.element as HTMLElement).click();
  return true;
}

/**
 * Inspect selector matches and page state on the active Gemini page.
 */
export function inspectDom(
  doc: Document,
  win: Window,
  selectors: SelectorConfig
): DomInspectionResult {
  const issue = detectPageIssue(doc, win, selectors);
  const selectorReport = {} as Record<keyof SelectorConfig, SelectorDiagnostic>;

  for (const key of Object.keys(selectors) as Array<keyof SelectorConfig>) {
    const allHit = findAll(doc, selectors[key], { visibleOnly: false, win });
    const visibleHit = findAll(doc, selectors[key], { visibleOnly: true, win });
    selectorReport[key] = {
      matchedSelector: visibleHit.matchedSelector ?? allHit.matchedSelector,
      count: allHit.totalCount,
      visibleCount: visibleHit.elements.length
    };
  }

  const pickerBtn = findModelPickerButton(doc, win, selectors);
  const currentModel = pickerBtn ? getCleanElementText(pickerBtn).replace(/\n+/g, " ").trim() || null : null;

  const toolbarScope = querySelectorAllDeep(
    doc,
    "input-area-v2 button, bard-mode-switcher button, header button, nav button"
  );
  const buttonCandidates =
    toolbarScope.length > 0 ? toolbarScope : querySelectorAllDeep(doc, "button");
  const toolbarButtons: ToolbarButtonInfo[] = [];
  for (const btn of buttonCandidates) {
    if (!isVisible(btn, win)) {
      continue;
    }
    if (btn.closest("model-response, user-query")) {
      continue;
    }
    toolbarButtons.push({
      text: getCleanElementText(btn).replace(/\n+/g, " ").trim(),
      ariaLabel: btn.getAttribute("aria-label"),
      testId: btn.getAttribute("data-test-id"),
      className: btn.className || ""
    });
    if (toolbarButtons.length >= 20) {
      break;
    }
  }

  return {
    url: win.location?.href ?? doc.URL ?? "",
    title: doc.title ?? "",
    authRequired: issue?.code === "AUTH_REQUIRED",
    challengeDetected: issue?.code === "CHALLENGE_DETECTED",
    ...(issue ? { issueDetails: issue.message } : {}),
    currentModel,
    toolbarButtons,
    selectors: selectorReport
  };
}
