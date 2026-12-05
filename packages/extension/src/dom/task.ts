import type {
  GeminiTaskEvidence,
  GeminiTaskState,
  SelectorConfig,
  TaskResultResult,
  TaskStartResult,
  TaskStatusResult
} from "@gemini-web-mcp/protocol";
import { geminiTaskRefMatchesUrl, parseGeminiTaskRef, type ParsedGeminiTaskRef } from "@gemini-web-mcp/protocol";
import {
  GeminiDomError,
  detectPageIssue,
  readChat,
  setPromptText,
  waitForCondition
} from "./gemini.js";
import { detectGeminiInputMode, findTaskPromptEditors } from "./task-mode.js";
import { isVisible, querySelectorAllDeep } from "./query.js";

export interface TaskDomOptions {
  prompt: string;
  timeoutMs?: number;
  modeWaitTimeoutMs?: number;
  threadWaitTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface TaskReadDomOptions {
  taskRef: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function normalizedText(el: Element): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function isDisabled(el: Element): boolean {
  return (
    (el as HTMLButtonElement).disabled === true ||
    el.hasAttribute("disabled") ||
    el.getAttribute("aria-disabled") === "true"
  );
}

function inputScopeFor(editor: Element): Element | null {
  return (
    editor.closest("input-area-v2") ??
    editor.closest("input-container") ??
    editor.closest(".input-area-container") ??
    editor.closest("form")
  );
}

function findExactTaskSubmitButtons(doc: Document, win: Window, editor: Element): Element[] {
  const scope = inputScopeFor(editor);
  if (!scope) {
    return [];
  }
  const buttons = querySelectorAllDeep(scope, "button, [role='button']");
  return buttons.filter((el) => {
    if (!isVisible(el, win) || isDisabled(el)) {
      return false;
    }
    if (el.closest("model-response, user-query, message-actions, nav, bard-sidenav, side-navigation-v2")) {
      return false;
    }
    const text = normalizedText(el);
    const aria = (el.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim();
    return text === "Submit" || aria === "Submit";
  });
}

function requireTaskRefInCurrentPage(win: Window, taskRef: string): ParsedGeminiTaskRef {
  const parsed = parseGeminiTaskRef(taskRef);
  if (!parsed) {
    throw new GeminiDomError(
      "TASK_REF_INVALID",
      "Task reference must be an exact HTTPS Gemini thread URL such as https://gemini.google.com/u/1/app/<thread-id>."
    );
  }
  const currentUrl = win.location?.href ?? "";
  if (!geminiTaskRefMatchesUrl(parsed.canonicalUrl, currentUrl)) {
    throw new GeminiDomError(
      "TASK_REF_INVALID",
      "The current Gemini tab does not match the requested task thread and account.",
      {
        details: {
          expected: parsed.canonicalUrl,
          actual: currentUrl
        }
      }
    );
  }
  return parsed;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new GeminiDomError("CANCELLED", "Task bridge request cancelled.");
  }
}

export async function startGeminiTask(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  options: TaskDomOptions
): Promise<Omit<TaskStartResult, "tabId">> {
  const startedAt = Date.now();
  const modeWaitTimeoutMs = options.modeWaitTimeoutMs ?? 8_000;
  const threadWaitTimeoutMs = options.threadWaitTimeoutMs ?? 8_000;
  if (!options.prompt.trim()) {
    throw new GeminiDomError("INTERNAL_ERROR", "Task prompt text must not be empty.");
  }

  const issue = detectPageIssue(doc, win, selectors);
  if (issue) {
    throw new GeminiDomError(issue.code, issue.message);
  }

  const initialMode = await waitForCondition(
    doc,
    win,
    () => {
      const mode = detectGeminiInputMode(doc, win);
      return mode.mode === "chat" || mode.mode === "task" ? mode : null;
    },
    modeWaitTimeoutMs,
    options.signal
  );
  assertNotAborted(options.signal);

  if (!initialMode) {
    const mode = detectGeminiInputMode(doc, win);
    if (mode.mode === "ambiguous") {
      throw new GeminiDomError("TASK_AMBIGUOUS", mode.reason);
    }
    throw new GeminiDomError(
      "TASK_UNSUPPORTED",
      "Gemini Task mode is unavailable or does not match the observed signed-out Chat/Task control shape. No task was submitted.",
      { details: { reason: mode.reason } }
    );
  }

  if (initialMode.mode === "chat") {
    const taskButton = initialMode.taskButton;
    if (!taskButton) {
      throw new GeminiDomError(
        "TASK_UNSUPPORTED",
        "Chat mode is active but the observed Task button is unavailable. No task was submitted."
      );
    }
    (taskButton as HTMLElement).click();
  }

  const selectedMode = await waitForCondition(
    doc,
    win,
    () => {
      const mode = detectGeminiInputMode(doc, win);
      return mode.mode === "task" && mode.taskEditor ? mode : null;
    },
    modeWaitTimeoutMs,
    options.signal
  );
  assertNotAborted(options.signal);

  if (!selectedMode?.taskEditor) {
    const mode = detectGeminiInputMode(doc, win);
    if (mode.mode === "ambiguous") {
      throw new GeminiDomError("TASK_AMBIGUOUS", mode.reason);
    }
    throw new GeminiDomError(
      "TASK_UNSUPPORTED",
      "Could not positively verify Gemini Task mode. No task prompt was submitted.",
      { details: { reason: mode.reason } }
    );
  }

  const editor = selectedMode.taskEditor;
  if (!inputScopeFor(editor)) {
    throw new GeminiDomError(
      "TASK_UNSUPPORTED",
      "The exact task editor is not inside a recognized Gemini composer container. No task was submitted."
    );
  }

  setPromptText(editor, options.prompt, win);

  const submitButton = await waitForCondition(
    doc,
    win,
    () => {
      const enabledButtons = findExactTaskSubmitButtons(doc, win, editor);
      return enabledButtons.length === 1 ? enabledButtons[0] : null;
    },
    Math.min(options.timeoutMs ?? 5_000, 5_000),
    options.signal
  );
  assertNotAborted(options.signal);
  if (!submitButton) {
    const buttonCount = findExactTaskSubmitButtons(doc, win, editor).length;
    if (buttonCount > 1) {
      throw new GeminiDomError(
        "TASK_AMBIGUOUS",
        "Multiple visible enabled task Submit controls matched the conservative exact-label rule. No task was submitted."
      );
    }
    throw new GeminiDomError(
      "TASK_UNSUPPORTED",
      "Could not positively identify one enabled task Submit control inside the composer. No task was submitted."
    );
  }

  const finalSubmitButtons = findExactTaskSubmitButtons(doc, win, editor);
  if (finalSubmitButtons.length !== 1 || finalSubmitButtons[0] !== submitButton) {
    throw new GeminiDomError(
      "TASK_AMBIGUOUS",
      "The unique enabled task Submit control changed or became ambiguous before the single click. No task was submitted."
    );
  }

  const beforeSubmitMode = detectGeminiInputMode(doc, win);
  if (beforeSubmitMode.mode !== "task" || beforeSubmitMode.taskEditor !== editor) {
    throw new GeminiDomError(
      "TASK_MODE_ACTIVE",
      "Gemini was not positively verified in Task mode immediately before submission. The task was not submitted.",
      { details: { mode: beforeSubmitMode.mode, reason: beforeSubmitMode.reason } }
    );
  }
  if (!findTaskPromptEditors(doc, win).includes(editor)) {
    throw new GeminiDomError(
      "TASK_MODE_ACTIVE",
      "The prompt editor stopped matching the exact task editor before submission. The task was not submitted."
    );
  }

  assertNotAborted(options.signal);
  (submitButton as HTMLElement).click();

  const assigned = await waitForCondition(
    doc,
    win,
    () => parseGeminiTaskRef(win.location?.href ?? ""),
    threadWaitTimeoutMs,
    options.signal
  );

  const evidence: GeminiTaskEvidence[] = [
    {
      kind: "mode_control",
      scope: "home input segmented control",
      source: "operator_observed_signed_out",
      detail: "Exact-text Chat/Task gem-segmented-button control; observed Task wrapper data-value=40.",
      label: "Task"
    },
    {
      kind: "task_editor",
      scope: "home input editor",
      source: "operator_observed_signed_out",
      detail: "Exact rich-textarea contenteditable textbox with data-placeholder 'Describe task'.",
      label: "Describe task"
    }
  ];
  const durationMs = Date.now() - startedAt;
  const currentUrl = win.location?.href ?? doc.URL ?? "";

  if (assigned) {
    evidence.push({
      kind: "thread_assignment",
      scope: "browser location",
      source: "bridge_inferred",
      detail: "The controlled tab navigated to an exact Gemini /app/<thread-id> URL after one submit click.",
      state: "queued"
    });
    return {
      submission: "acknowledged",
      state: "queued",
      taskRef: assigned.canonicalUrl,
      threadId: assigned.threadId,
      url: currentUrl,
      durationMs,
      evidence
    };
  }

  return {
    submission: "ambiguous",
    state: "unknown",
    url: currentUrl,
    durationMs,
    evidence,
    manualCheck:
      "One Submit click was made, but no validated Gemini task thread URL appeared. This may or may not have submitted the task. Do not retry automatically; inspect the controlled browser tab and the Gemini sidebar first. If no new task thread exists, manually confirm Task mode is still selected before any retry."
  };
}

interface LabelMapping {
  label: string;
  state: GeminiTaskState;
  source: GeminiTaskEvidence["source"];
  detail: string;
}

const STATUS_LABELS: LabelMapping[] = [
  {
    label: "In progress",
    state: "running",
    source: "public_documented_label",
    detail: "Google Help documents 'In progress' as a task progress status."
  },
  {
    label: "Needs attention",
    state: "needs_confirmation",
    source: "public_documented_label",
    detail:
      "Google Help documents 'Needs attention' as a task progress status; the bridge maps it to needs_confirmation because it does not distinguish confirmation from other operator input."
  },
  {
    label: "Ready",
    state: "completed",
    source: "public_documented_label",
    detail:
      "Google Help documents 'Ready' as a task progress status but does not define it further; the bridge treats it as completion evidence only when scoped to the exact task thread."
  },
  {
    label: "Queued",
    state: "queued",
    source: "synthetic_unvalidated",
    detail: "Synthetic fixture label; no public Gemini DOM evidence has validated this selector or state text."
  },
  {
    label: "Failed",
    state: "failed",
    source: "synthetic_unvalidated",
    detail: "Synthetic fixture label; no public Gemini DOM evidence has validated this selector or state text."
  }
];

function hasTaskStatusMarkerContext(el: Element): boolean {
  let current: Element | null = el;
  for (let depth = 0; current && depth < 5; depth += 1, current = current.parentElement) {
    const className = typeof (current as HTMLElement).className === "string" ? (current as HTMLElement).className : "";
    const markerText = [
      className,
      current.getAttribute("data-testid") ?? "",
      current.getAttribute("data-test-id") ?? "",
      current.getAttribute("data-test") ?? ""
    ].join(" ");
    if (
      /task[-_ ]?(progress|status)/i.test(markerText) ||
      /(progress|status)[-_ ]?(chip|indicator|icon|badge)/i.test(markerText) ||
      /status[-_ ]?icon/i.test(markerText)
    ) {
      return true;
    }
    if (current.matches("bard-sidenav, side-navigation-v2, nav, aside, [role='navigation'], main")) {
      break;
    }
  }
  return false;
}

function exactLabelForElement(el: Element): string | null {
  const aria = (el.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim();
  const title = (el.getAttribute("title") ?? "").replace(/\s+/g, " ").trim();
  const text = normalizedText(el);
  for (const value of [aria, title, text]) {
    if (STATUS_LABELS.some((mapping) => mapping.label === value)) {
      return value;
    }
  }
  return null;
}

function addEvidence(
  target: GeminiTaskEvidence[],
  seen: Set<string>,
  evidence: GeminiTaskEvidence
): void {
  const key = `${evidence.kind}|${evidence.scope}|${evidence.label ?? ""}|${evidence.state ?? ""}`;
  if (!seen.has(key)) {
    seen.add(key);
    target.push(evidence);
  }
}

function collectSidebarEvidence(
  doc: Document,
  win: Window,
  taskRef: string,
  evidence: GeminiTaskEvidence[],
  seen: Set<string>
): GeminiTaskState[] {
  const states: GeminiTaskState[] = [];
  const scopes = querySelectorAllDeep(doc, "bard-sidenav, side-navigation-v2, nav, aside, [role='navigation']");
  for (const scope of scopes) {
    for (const anchor of querySelectorAllDeep(scope, "a[href]")) {
      const href = anchor.getAttribute("href");
      if (!href) {
        continue;
      }
      let absolute: string;
      try {
        absolute = new URL(href, win.location?.href ?? doc.URL).toString();
      } catch {
        continue;
      }
      if (!geminiTaskRefMatchesUrl(taskRef, absolute)) {
        continue;
      }
      const row = anchor.closest("li, [role='listitem'], .thread-row") ?? anchor.parentElement ?? anchor;
      for (const el of querySelectorAllDeep(row, "*")) {
        if (!isVisible(el, win)) {
          continue;
        }
        if (!hasTaskStatusMarkerContext(el)) {
          continue;
        }
        const label = exactLabelForElement(el);
        const mapping = STATUS_LABELS.find((item) => item.label === label);
        if (!mapping) {
          continue;
        }
        states.push(mapping.state);
        addEvidence(evidence, seen, {
          kind: "status_label",
          scope: "sidebar exact task thread row",
          source: mapping.source,
          state: mapping.state,
          label: mapping.label,
          detail: `${mapping.detail} Exact label found on a progress/status-marked element in the sidebar row whose link matches the requested task thread.`
        });
      }
    }
  }
  return states;
}


function collectThreadChromeEvidence(
  doc: Document,
  win: Window,
  evidence: GeminiTaskEvidence[],
  seen: Set<string>
): GeminiTaskState[] {
  const states: GeminiTaskState[] = [];
  const boundary = querySelectorAllDeep(doc, "user-query, model-response")[0] ?? null;
  const candidates = querySelectorAllDeep(doc, "main *, header *, body > *");
  for (const el of candidates) {
    if (!isVisible(el, win)) {
      continue;
    }
    if (
      el.closest(
        "model-response, user-query, message-content, input-area-v2, rich-textarea, bard-sidenav, side-navigation-v2, nav, aside, [role='navigation']"
      )
    ) {
      continue;
    }
    if (boundary && !(el.compareDocumentPosition(boundary) & 4)) {
      continue;
    }
    if (!hasTaskStatusMarkerContext(el)) {
      continue;
    }
    const label = exactLabelForElement(el);
    const mapping = STATUS_LABELS.find((item) => item.label === label);
    if (!mapping) {
      continue;
    }
    states.push(mapping.state);
    addEvidence(evidence, seen, {
      kind: "status_label",
      scope: "task thread chrome before conversation content",
      source: mapping.source,
      state: mapping.state,
      label: mapping.label,
      detail: `${mapping.detail} Exact label found on a task progress/status-marked element in visible thread chrome outside response text.`
    });
  }
  return states;
}

export async function readGeminiTaskStatus(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  options: TaskReadDomOptions
): Promise<Omit<TaskStatusResult, "tabId">> {
  const parsed = requireTaskRefInCurrentPage(win, options.taskRef);
  const issue = detectPageIssue(doc, win, selectors);
  if (issue) {
    throw new GeminiDomError(issue.code, issue.message);
  }
  assertNotAborted(options.signal);

  const contentWaitTimeoutMs = Math.min(options.timeoutMs ?? 5_000, 10_000);
  await waitForCondition(
    doc,
    win,
    () => {
      if (querySelectorAllDeep(doc, "user-query, model-response").length > 0) {
        return true;
      }
      const probeEvidence: GeminiTaskEvidence[] = [];
      const probeSeen = new Set<string>();
      const states = [
        ...collectSidebarEvidence(doc, win, parsed.canonicalUrl, probeEvidence, probeSeen),
        ...collectThreadChromeEvidence(doc, win, probeEvidence, probeSeen)
      ];
      return states.length > 0 ? true : null;
    },
    contentWaitTimeoutMs,
    options.signal
  );
  assertNotAborted(options.signal);

  const evidence: GeminiTaskEvidence[] = [];
  const seen = new Set<string>();
  const states = [
    ...collectSidebarEvidence(doc, win, parsed.canonicalUrl, evidence, seen),
    ...collectThreadChromeEvidence(doc, win, evidence, seen)
  ];
  const uniqueStates = Array.from(new Set(states));
  const conversationExists = querySelectorAllDeep(doc, "user-query, model-response").length > 0;

  if (uniqueStates.length === 1) {
    const state = uniqueStates[0] ?? "unknown";
    const statusEvidence = evidence.find((item) => item.state === state);
    return {
      taskRef: parsed.canonicalUrl,
      threadId: parsed.threadId,
      state,
      url: win.location?.href ?? doc.URL ?? "",
      evidence,
      ...(statusEvidence?.label ? { statusLabel: statusEvidence.label } : {})
    };
  }

  if (uniqueStates.length > 1) {
    addEvidence(evidence, seen, {
      kind: "conflict",
      scope: "task chrome",
      source: "bridge_inferred",
      state: "unknown",
      detail: `Conflicting scoped task status labels were visible: ${uniqueStates.join(", ")}.`
    });
    return {
      taskRef: parsed.canonicalUrl,
      threadId: parsed.threadId,
      state: "unknown",
      url: win.location?.href ?? doc.URL ?? "",
      evidence,
      diagnostic: "Conflicting task status evidence; no state was inferred."
    };
  }

  const state: GeminiTaskState = conversationExists ? "unknown" : "unavailable";
  return {
    taskRef: parsed.canonicalUrl,
    threadId: parsed.threadId,
    state,
    url: win.location?.href ?? doc.URL ?? "",
    evidence,
    diagnostic: conversationExists
      ? "The exact task thread is open, but no scoped task status label was visible. Response text is not used for state inference."
      : "The exact task thread is open, but task thread content and scoped status chrome are unavailable."
  };
}

export async function readGeminiTaskResult(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  options: TaskReadDomOptions
): Promise<Omit<TaskResultResult, "tabId">> {
  const status = await readGeminiTaskStatus(doc, win, selectors, options);
  if (status.state !== "completed") {
    return {
      ...status,
      resultStatus: "withheld_not_complete"
    };
  }

  const messages = readChat(doc, win, selectors);
  const finalModel = [...messages].reverse().find((message) => message.role === "model" && message.text.trim());
  if (!finalModel) {
    return {
      ...status,
      resultStatus: "unavailable",
      diagnostic:
        "The task has positive completion evidence, but no final model message could be extracted with the supported thread DOM."
    };
  }

  return {
    ...status,
    resultStatus: "returned",
    result: finalModel.text
  };
}
