import type {
  BridgeError,
  BridgeErrorCode,
  ChatMessage,
  DomInspectionResult,
  ProgressStage,
  SelectorConfig,
  SelectorDiagnostic,
  ToolbarButtonInfo
} from "@gemini-web-mcp/protocol";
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
import { detectGeminiInputMode } from "./task-mode.js";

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
 * Containers that never hold the prompt send or stop controls.
 * A button inside one of them must not be used to submit a prompt.
 */
const NON_INPUT_CONTAINERS =
  "model-response, user-query, message-actions, nav, side-navigation-v2, bard-sidenav, " +
  "conversations-list, [role='menu'], [role='dialog'], .mat-mdc-menu-panel, .cdk-overlay-container";

/**
 * Labels of buttons that look like a send control but do another action.
 * Example: the Korean label "공유 및 내보내기" (share and export) contains "보내기" (send).
 */
const SEND_EXCLUDED_LABEL =
  /(내보내기|export|share|공유|feedback|피드백|microphone|마이크|음성|voice|upload|업로드|도구|tools|stop|중지)/i;

const INPUT_SCOPE_SELECTORS = [
  "input-area-v2",
  "input-container",
  ".input-area-container",
  ".input-area",
  "fieldset",
  "form"
];

/**
 * Return the smallest known container that holds the prompt editor and its send controls.
 * Fall back to the document when no known container wraps the editor.
 */
function getInputScope(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  inputEl?: Element | null
): Document | Element {
  const editor = inputEl ?? findFirst(doc, selectors.promptInput, { visibleOnly: true, win }).element;
  if (!editor) {
    return doc;
  }
  for (const selector of INPUT_SCOPE_SELECTORS) {
    const scope = editor.closest(selector);
    if (scope) {
      return scope;
    }
  }
  return doc;
}

function isStopLikeButton(el: Element, selectors: SelectorConfig): boolean {
  if (matchesAnySelector(el, selectors.stopButton) || el.classList.contains("stop")) {
    return true;
  }
  const wrapper = el.parentElement;
  if (wrapper && wrapper.tagName.toUpperCase() === "GEM-ICON-BUTTON" && wrapper.classList.contains("stop")) {
    return true;
  }
  return false;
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

function isValidSendCandidate(el: Element, selectors: SelectorConfig): boolean {
  if (el.closest(NON_INPUT_CONTAINERS)) {
    return false;
  }
  if (isStopLikeButton(el, selectors)) {
    return false;
  }
  const label = `${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`;
  return !SEND_EXCLUDED_LABEL.test(label);
}

function isValidStopCandidate(el: Element): boolean {
  return !el.closest(NON_INPUT_CONTAINERS);
}

function findSendButton(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  scope?: Document | Element
): Element | null {
  const root = scope ?? getInputScope(doc, win, selectors);
  for (const selector of selectors.sendButton) {
    const matches = querySelectorAllDeep(root, selector);
    for (const el of matches) {
      if (!isVisible(el, win) || isButtonDisabled(el)) {
        continue;
      }
      if (!isValidSendCandidate(el, selectors)) {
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
  const root = getInputScope(doc, win, selectors);
  for (const selector of selectors.stopButton) {
    for (const el of querySelectorAllDeep(root, selector)) {
      if (!isVisible(el, win) || isButtonDisabled(el)) {
        continue;
      }
      if (!isValidStopCandidate(el)) {
        continue;
      }
      return el;
    }
  }
  return null;
}

function isMarkdownBusyNode(el: Element): boolean {
  try {
    return el.matches("message-content, .markdown") || el.closest("message-content, .markdown") !== null;
  } catch {
    return el.closest("message-content, .markdown") !== null;
  }
}

function hasNonStopBusySignal(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  latestResponse: Element | null
): boolean {
  if (latestResponse) {
    for (const selector of selectors.busyIndicator) {
      for (const el of querySelectorAllDeep(latestResponse, selector)) {
        if (!isVisible(el, win)) {
          continue;
        }
        if (selector === '[aria-busy="true"]' && isMarkdownBusyNode(el)) {
          continue;
        }
        return true;
      }
    }
    return false;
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

function hasHardGeneratingSignal(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  latestResponse: Element | null
): boolean {
  return Boolean(findStopButton(doc, win, selectors)) || hasNonStopBusySignal(doc, win, selectors, latestResponse);
}

function hasSoftMarkdownBusy(latestResponse: Element | null, win: Window): boolean {
  if (!latestResponse) {
    return false;
  }
  for (const el of querySelectorAllDeep(latestResponse, '[aria-busy="true"]')) {
    if (isVisible(el, win) && isMarkdownBusyNode(el)) {
      return true;
    }
  }
  return false;
}

function hasFrozenMarkdownAnimation(latestResponse: Element | null, win: Window): boolean {
  return (
    latestResponse !== null &&
    hasSoftMarkdownBusy(latestResponse, win) &&
    querySelectorAllDeep(latestResponse, ".markdown.animate, .animating").length > 0
  );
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

export async function waitForCondition<T>(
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
  /** Time to wait for Gemini to show the new turn after the send click. */
  submitVerifyTimeoutMs?: number;
  /** Time to wait for an earlier generation to finish before typing. */
  busyWaitTimeoutMs?: number;
  /** Time to wait for a saved chat to render its history. */
  historyWaitTimeoutMs?: number;
  menuWaitTimeoutMs?: number;
  pickerWaitTimeoutMs?: number;
  quietWithFooterMs?: number;
  quietWithoutFooterMs?: number;
  quietWithFrozenStopMs?: number;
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
  activeMode?: string;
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
  options?: { menuWaitTimeoutMs?: number; pickerWaitTimeoutMs?: number; signal?: AbortSignal }
): Promise<ListModelsDomResult> {
  return listGeminiModels(doc, win, selectors, {
    menuWaitTimeoutMs: options?.menuWaitTimeoutMs,
    pickerWaitTimeoutMs: options?.pickerWaitTimeoutMs,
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
  options?: { menuWaitTimeoutMs?: number; pickerWaitTimeoutMs?: number; signal?: AbortSignal }
): Promise<SelectModelDomResult> {
  return selectModelAndThinking(doc, win, selectors, request, {
    menuWaitTimeoutMs: options?.menuWaitTimeoutMs,
    pickerWaitTimeoutMs: options?.pickerWaitTimeoutMs,
    signal: options?.signal,
    checkPageIssue: () => detectPageIssue(doc, win, selectors),
    createError: createModelDomError
  });
}

/**
 * Normalize prompt or query text for loose equality checks.
 */
function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Extract the plain text of one user query element.
 * Gemini renders the visible lines with aria-hidden="true" and adds a
 * screen-reader heading that starts with a label such as "You said" or "말씀하신 내용".
 */
export function extractUserQueryText(el: Element): string {
  const lines = Array.from(el.querySelectorAll(".query-text-line"));
  if (lines.length > 0) {
    return lines
      .map((line) => (line.textContent ?? "").replace(/\u00a0/g, " ").trimEnd())
      .join("\n")
      .trim();
  }

  const queryText = el.querySelector(".query-text");
  const source = queryText ?? el;
  const clone = source.cloneNode(true) as Element;
  for (const hidden of Array.from(clone.querySelectorAll(".cdk-visually-hidden, .screen-reader-user-query-label"))) {
    hidden.remove();
  }
  const md = domToMarkdown(clone, { includeThoughts: false });
  const text = md || (clone.textContent ?? "").trim();
  return text.replace(/^(you said|말씀하신 내용)\s*/i, "").trim();
}

interface ConversationSnapshot {
  users: Element[];
  models: Element[];
}

function readConversation(doc: Document, win: Window, selectors: SelectorConfig): ConversationSnapshot {
  return {
    users: findAll(doc, selectors.userQuery, { visibleOnly: false, win }).elements,
    models: findAll(doc, selectors.modelResponse, { visibleOnly: false, win }).elements
  };
}

function getPromptInputText(inputEl: Element): string {
  if (inputEl.tagName.toUpperCase() === "TEXTAREA") {
    return (inputEl as HTMLTextAreaElement).value ?? "";
  }
  return inputEl.textContent ?? "";
}

/**
 * Return the first model response that follows the given user query in document order.
 */
function findResponseAfter(userEl: Element, models: Element[]): Element | null {
  for (const model of models) {
    // DOCUMENT_POSITION_FOLLOWING = 4
    if (userEl.compareDocumentPosition(model) & 4) {
      return model;
    }
  }
  return null;
}

/**
 * Known Gemini Web error replies. Gemini shows these texts in place of an answer
 * when the backend request fails. The bridge reports them as GEMINI_ERROR.
 */
const GEMINI_ERROR_PATTERNS: RegExp[] = [
  /^죄송합니다\.?\s*문제가 발생했습니다/,
  /^문제가 발생했습니다/,
  /^something went wrong/i,
  /^sorry, something went wrong/i,
  /^an error occurred/i
];

export function detectGeminiErrorReply(answer: string): boolean {
  const head = answer.trim().slice(0, 120);
  if (head.length === 0 || answer.trim().length > 240) {
    return false;
  }
  return GEMINI_ERROR_PATTERNS.some((pattern) => pattern.test(head));
}

/**
 * Wait until a saved chat finishes rendering its history.
 * A chat URL such as /app/<id> renders earlier turns after the tab load completes.
 * Without this wait, the history can appear after the baseline and look like a new turn.
 */
async function waitForChatHistory(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  let pathname = "";
  try {
    pathname = new URL(win.location?.href ?? doc.URL).pathname;
  } catch {
    return;
  }
  if (!/\/app\/[^/]+/.test(pathname)) {
    return;
  }
  await waitForCondition(
    doc,
    win,
    () => {
      const snapshot = readConversation(doc, win, selectors);
      return snapshot.users.length > 0 || snapshot.models.length > 0 ? true : null;
    },
    timeoutMs,
    signal
  );
}

/**
 * Read the mode label on the Gemini Web mode picker, for example "Gemini Neon" or "카본 높음".
 */
function readActiveModeLabel(doc: Document, win: Window, selectors: SelectorConfig): string | undefined {
  const picker = findModelPickerButton(doc, win, selectors);
  if (!picker) {
    return undefined;
  }
  const label = getCleanElementText(picker).replace(/\s+/g, " ").trim();
  return label || undefined;
}

function assertChatInputMode(doc: Document, win: Window): void {
  const mode = detectGeminiInputMode(doc, win);
  if (mode.mode === "task") {
    throw new GeminiDomError(
      "TASK_MODE_ACTIVE",
      "Gemini is positively in Task mode. Refusing to submit a Chat prompt into the task composer.",
      { details: { reason: mode.reason } }
    );
  }
  if (mode.mode === "ambiguous") {
    throw new GeminiDomError(
      "TASK_AMBIGUOUS",
      "Gemini Chat/Task mode evidence is ambiguous. Refusing to submit a Chat prompt.",
      { details: { reason: mode.reason } }
    );
  }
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
  const submitVerifyTimeoutMs = options.submitVerifyTimeoutMs ?? 6_000;
  const busyWaitTimeoutMs = options.busyWaitTimeoutMs ?? 15_000;
  const historyWaitTimeoutMs = options.historyWaitTimeoutMs ?? 8_000;
  const quietWithFooterMs = options.quietWithFooterMs ?? 1_200;
  const quietWithoutFooterMs = options.quietWithoutFooterMs ?? 3_500;
  const quietWithFrozenStopMs = options.quietWithFrozenStopMs ?? 10_000;
  const progressIntervalMs = options.progressIntervalMs ?? 1_500;
  const deadline = startedAt + totalTimeoutMs;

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

  assertChatInputMode(doc, win);

  await waitForChatHistory(doc, win, selectors, historyWaitTimeoutMs, options.signal);

  // Do not type into the editor while Gemini still streams an earlier answer.
  // The send button is replaced by the stop button during generation.
  if (findStopButton(doc, win, selectors)) {
    const idle = await waitForCondition(
      doc,
      win,
      () => (findStopButton(doc, win, selectors) ? null : true),
      Math.min(busyWaitTimeoutMs, Math.max(0, deadline - Date.now())),
      options.signal
    );
    if (options.signal?.aborted) {
      throw new GeminiDomError("CANCELLED", "Request cancelled while waiting for an earlier response.");
    }
    if (!idle) {
      throw new GeminiDomError(
        "SUBMIT_FAILED",
        "Gemini is still generating an earlier response. Stop it with gemini_stop or wait, then retry."
      );
    }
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
        pickerWaitTimeoutMs: options.pickerWaitTimeoutMs,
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

  const baseline = readConversation(doc, win, selectors);
  const baselineUserCount = baseline.users.length;
  const baselineLastUser = baseline.users[baseline.users.length - 1] ?? null;
  const baselineModelCount = baseline.models.length;
  const baselineLastModel = baseline.models[baseline.models.length - 1] ?? null;
  const baselineLastAnswer = baselineLastModel
    ? extractResponseParts(baselineLastModel, win, selectors, false).answer
    : "";
  const promptKey = normalizeForMatch(options.prompt).slice(0, 40);

  onProgress?.({ stage: "injecting" });
  setPromptText(activeInputEl, options.prompt, win);

  const inputScope = getInputScope(doc, win, selectors, activeInputEl);
  const sendBtn = await waitForCondition(
    doc,
    win,
    () => findSendButton(doc, win, selectors, inputScope),
    sendWaitTimeoutMs,
    options.signal
  );

  if (options.signal?.aborted) {
    throw new GeminiDomError("CANCELLED", "Request cancelled before sending prompt.");
  }

  assertChatInputMode(doc, win);

  /**
   * Return the user query of the new turn, true when the turn started without a
   * detectable user query element, or null when Gemini did not accept the prompt yet.
   */
  const detectNewTurn = (): Element | true | null => {
    const snapshot = readConversation(doc, win, selectors);
    const lastUser = snapshot.users[snapshot.users.length - 1] ?? null;
    if (lastUser && (snapshot.users.length > baselineUserCount || lastUser !== baselineLastUser)) {
      const text = normalizeForMatch(extractUserQueryText(lastUser));
      if (!promptKey || text.includes(promptKey.slice(0, 20)) || findStopButton(doc, win, selectors)) {
        return lastUser;
      }
    }
    if (snapshot.users.length === 0 && baselineUserCount === 0) {
      if (findStopButton(doc, win, selectors)) {
        return true;
      }
      const lastModel = snapshot.models[snapshot.models.length - 1] ?? null;
      if (snapshot.models.length > baselineModelCount || (lastModel && lastModel !== baselineLastModel)) {
        return true;
      }
    }
    if (findStopButton(doc, win, selectors)) {
      return true;
    }
    if (normalizeForMatch(getPromptInputText(activeInputEl)) === "" && promptKey) {
      return true;
    }
    return null;
  };

  const submitAttempts: string[] = [];
  let turnUser: Element | null = null;
  const tryVerify = async (timeoutMs: number): Promise<boolean> => {
    const hit = await waitForCondition(doc, win, detectNewTurn, timeoutMs, options.signal);
    if (hit !== null && hit !== true) {
      turnUser = hit;
    }
    return hit !== null;
  };

  let submitted = false;
  if (sendBtn) {
    assertChatInputMode(doc, win);
    submitAttempts.push(`click:${sendBtn.getAttribute("aria-label") ?? sendBtn.tagName.toLowerCase()}`);
    (sendBtn as HTMLElement).click();
    submitted = await tryVerify(submitVerifyTimeoutMs);
  }
  if (!submitted && !options.signal?.aborted) {
    const stillHasText = normalizeForMatch(getPromptInputText(activeInputEl)).length > 0;
    if (stillHasText) {
      assertChatInputMode(doc, win);
      submitAttempts.push("enter");
      triggerEnterSubmit(activeInputEl, win);
      submitted = await tryVerify(submitVerifyTimeoutMs);
    }
  }

  if (options.signal?.aborted) {
    throw new GeminiDomError("CANCELLED", "Request cancelled while submitting the prompt.");
  }

  if (!submitted) {
    const issue = detectPageIssue(doc, win, selectors);
    if (issue) {
      throw new GeminiDomError(issue.code, issue.message);
    }
    throw new GeminiDomError(
      "SUBMIT_FAILED",
      "Gemini did not accept the prompt. The send button click and the Enter key did not start a new turn.",
      { details: { attempts: submitAttempts, sendButtonFound: Boolean(sendBtn) } }
    );
  }

  onProgress?.({ stage: "submitted" });

  return new Promise<AskDomResult>((resolve, reject) => {
    let settled = false;
    let lastText = "";
    let lastThoughts = "";
    let lastChangeAt = Date.now();
    let lastHardBusyAt = startedAt;
    let lastProgressAt = 0;
    let lastIssueCheckAt = 0;
    let lastStage: ProgressStage = "submitted";
    const overlayThoughts: string[] = [];
    let observer: MutationObserver | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    let scheduled: ReturnType<typeof setTimeout> | null = null;
    let targetResponse: Element | null = null;

    const cleanup = (): void => {
      observer?.disconnect();
      if (pollTimer !== null) {
        clearInterval(pollTimer);
      }
      if (totalTimer !== null) {
        clearTimeout(totalTimer);
      }
      if (scheduled !== null) {
        clearTimeout(scheduled);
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

    const locateTarget = (): Element | null => {
      const snapshot = readConversation(doc, win, selectors);
      if (turnUser === null) {
        const lastUser = snapshot.users[snapshot.users.length - 1] ?? null;
        if (lastUser && (snapshot.users.length > baselineUserCount || lastUser !== baselineLastUser)) {
          turnUser = lastUser;
        }
      }
      if (turnUser && turnUser.isConnected) {
        return findResponseAfter(turnUser, snapshot.models);
      }
      if (turnUser && !turnUser.isConnected) {
        // Gemini re-rendered the conversation. Track the newest user query again.
        turnUser = snapshot.users[snapshot.users.length - 1] ?? null;
        return turnUser ? findResponseAfter(turnUser, snapshot.models) : null;
      }
      // Fallback when the page shows no user query elements.
      const tail = snapshot.models[snapshot.models.length - 1] ?? null;
      if (!tail) {
        return null;
      }
      if (snapshot.models.length > baselineModelCount || tail !== baselineLastModel) {
        return tail;
      }
      const probe = extractResponseParts(tail, win, selectors, false);
      return probe.answer !== baselineLastAnswer ? tail : null;
    };

    const evaluate = (): void => {
      scheduled = null;
      if (settled) {
        return;
      }

      const now = Date.now();
      if (now - lastIssueCheckAt >= 1_000) {
        lastIssueCheckAt = now;
        const issue = detectPageIssue(doc, win, selectors);
        if (issue) {
          fail(
            new GeminiDomError(issue.code, issue.message, {
              partialText: lastText || undefined
            })
          );
          return;
        }
      }

      if (!targetResponse || !targetResponse.isConnected) {
        targetResponse = locateTarget();
      }

      const stopVisible = findStopButton(doc, win, selectors) !== null;
      const nonStopBusy = hasNonStopBusySignal(doc, win, selectors, targetResponse);
      const hardGenerating = stopVisible || nonStopBusy;
      const softBusy = hasSoftMarkdownBusy(targetResponse, win);
      const frozenAnimation = hasFrozenMarkdownAnimation(targetResponse, win);
      if (hardGenerating) {
        lastHardBusyAt = now;
      }

      if (targetResponse) {
        const parts = extractResponseParts(
          targetResponse,
          win,
          selectors,
          Boolean(options.includeThoughts)
        );

        if (options.includeThoughts) {
          for (const el of querySelectorAllDeep(
            targetResponse,
            '[data-test-id="thinking-overlay-content"]'
          )) {
            const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
            if (text && overlayThoughts[overlayThoughts.length - 1] !== text) {
              overlayThoughts.push(text);
            }
          }
        }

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
        const readyToComplete =
          lastText.trim().length > 0 &&
          ((!hardGenerating && !softBusy && now - lastChangeAt >= quietMs) ||
            (!hardGenerating &&
              softBusy &&
              now - lastChangeAt >= quietWithoutFooterMs &&
              now - lastHardBusyAt >= quietWithoutFooterMs) ||
            (stopVisible &&
              !nonStopBusy &&
              frozenAnimation &&
              now - lastChangeAt >= quietWithFrozenStopMs));

        if (readyToComplete) {
          if (detectGeminiErrorReply(lastText)) {
            fail(
              new GeminiDomError("GEMINI_ERROR", `Gemini Web returned an error reply: ${lastText.trim()}`, {
                details: {
                  chatUrl: win.location?.href ?? doc.URL
                }
              })
            );
            return;
          }
          const finalThoughts = lastThoughts || overlayThoughts.join("\n");
          const activeMode = readActiveModeLabel(doc, win, selectors);
          succeed({
            answer: lastText,
            ...(options.includeThoughts && finalThoughts ? { thoughts: finalThoughts } : {}),
            chatUrl: win.location?.href ?? doc.URL ?? "https://gemini.google.com/app",
            durationMs: now - startedAt,
            ...(selectedModel !== undefined ? { selectedModel } : {}),
            ...(selectedThinkingLevel !== undefined ? { selectedThinkingLevel } : {}),
            ...(thinkingLevelApplied !== undefined ? { thinkingLevelApplied } : {}),
            ...(modelNote !== undefined ? { modelNote } : {}),
            ...(activeMode !== undefined ? { activeMode } : {})
          });
        }
      } else if (now - lastProgressAt >= progressIntervalMs) {
        // Gemini can think for minutes before it renders the response element.
        lastStage = "thinking";
        lastProgressAt = now;
        onProgress?.({ stage: "thinking" });
      }
    };

    // Coalesce bursts of DOM mutations during streaming into one evaluation.
    const scheduleEvaluate = (): void => {
      if (scheduled === null && !settled) {
        scheduled = setTimeout(evaluate, 100);
      }
    };

    const view = win as WindowWithConstructors;
    const target = doc.body ?? doc.documentElement;
    if (target && typeof view.MutationObserver === "function") {
      const obs = new view.MutationObserver(scheduleEvaluate);
      obs.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true
      });
      observer = obs;
    }

    pollTimer = setInterval(evaluate, 250);
    const remainingMs = Math.max(1_000, deadline - Date.now());
    totalTimer = setTimeout(() => {
      const hardGenerating = hasHardGeneratingSignal(doc, win, selectors, targetResponse);
      const softMarkdownBusy = hasSoftMarkdownBusy(targetResponse, win);
      fail(
        new GeminiDomError("TIMEOUT", `Gemini response timed out after ${totalTimeoutMs} ms.`, {
          partialText: lastText || undefined,
          details: {
            responseStarted: targetResponse !== null,
            generating: hardGenerating || softMarkdownBusy,
            hardGenerating,
            softMarkdownBusy,
            chatUrl: win.location?.href ?? doc.URL
          }
        })
      );
    }, remainingMs);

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
      const text = extractUserQueryText(item.el);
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
 * Wait for saved chat messages to mount if empty, then read messages as Markdown.
 */
export async function readChatWhenReady(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  options?: {
    lastN?: number;
    includeThoughts?: boolean;
    historyWaitTimeoutMs?: number;
    signal?: AbortSignal;
  }
): Promise<ChatMessage[]> {
  const issue = detectPageIssue(doc, win, selectors);
  if (issue) {
    throw new GeminiDomError(issue.code, issue.message);
  }
  const initial = readConversation(doc, win, selectors);
  if (initial.users.length === 0 && initial.models.length === 0) {
    await waitForChatHistory(
      doc,
      win,
      selectors,
      options?.historyWaitTimeoutMs ?? 5_000,
      options?.signal
    );
  }
  return readChat(doc, win, selectors, options);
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
  for (const selector of selectors.newChatButton) {
    for (const el of querySelectorAllDeep(doc, selector)) {
      if (!isVisible(el, win) || isButtonDisabled(el)) {
        continue;
      }
      if (el.closest("model-response, user-query")) {
        continue;
      }
      (el as HTMLElement).click();
      return true;
    }
  }
  return false;
}

/**
 * Return true when the page shows an empty chat at a base app URL such as /app or /u/1/app.
 */
export function isEmptyChatPage(doc: Document, win: Window, selectors: SelectorConfig): boolean {
  let pathname = "";
  try {
    pathname = new URL(win.location?.href ?? doc.URL).pathname;
  } catch {
    return false;
  }
  if (!/^(\/u\/\d+)?\/app\/?$/.test(pathname)) {
    return false;
  }
  const snapshot = readConversation(doc, win, selectors);
  return snapshot.users.length === 0 && snapshot.models.length === 0;
}

/**
 * Click New chat and wait until Gemini shows an empty chat.
 */
export async function startNewChat(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  timeoutMs = 2_000
): Promise<{ clicked: boolean; ready: boolean }> {
  if (isEmptyChatPage(doc, win, selectors)) {
    return { clicked: false, ready: true };
  }
  const clicked = clickNewChat(doc, win, selectors);
  if (!clicked) {
    return { clicked: false, ready: false };
  }
  const ready = await waitForCondition(
    doc,
    win,
    () => (isEmptyChatPage(doc, win, selectors) ? true : null),
    timeoutMs
  );
  return { clicked: true, ready: ready === true };
}

function diagnoseScopedButton(
  scope: Document | Element,
  win: Window,
  selectors: SelectorConfig,
  key: "sendButton" | "stopButton"
): SelectorDiagnostic {
  const filter = (el: Element): boolean =>
    key === "sendButton" ? isValidSendCandidate(el, selectors) : isValidStopCandidate(el);
  let allMatchedSelector: string | null = null;
  let allCount = 0;
  let visibleMatchedSelector: string | null = null;
  let visibleCount = 0;

  for (const selector of selectors[key]) {
    const matches = querySelectorAllDeep(scope, selector).filter(filter);
    if (matches.length === 0) {
      continue;
    }
    if (allMatchedSelector === null) {
      allMatchedSelector = selector;
      allCount = matches.length;
    }
    const visible = matches.filter((el) => isVisible(el, win) && !isButtonDisabled(el));
    if (visible.length > 0) {
      visibleMatchedSelector = selector;
      visibleCount = visible.length;
      break;
    }
  }

  return {
    matchedSelector: visibleMatchedSelector ?? allMatchedSelector,
    count: allCount,
    visibleCount
  };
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
  const inputScope = getInputScope(doc, win, selectors);

  for (const key of Object.keys(selectors) as Array<keyof SelectorConfig>) {
    if (key === "sendButton" || key === "stopButton") {
      selectorReport[key] = diagnoseScopedButton(inputScope, win, selectors, key);
      continue;
    }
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
