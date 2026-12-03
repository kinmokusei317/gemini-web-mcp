import type {
  GeminiModelOption,
  SelectorConfig,
  ThinkingLevelOption
} from "@agy-gemini-web/protocol";
import { findFirst, isVisible, querySelectorAllDeep } from "./query.js";

type WindowWithConstructors = Window & typeof globalThis;

export type CanonicalModelIntent = "auto" | "fast" | "thinking" | "pro" | "deep_think";
export type CanonicalThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "auto";

export interface ModelSelectionErrorFactory {
  (
    code: "AUTH_REQUIRED" | "CHALLENGE_DETECTED" | "SELECTOR_NOT_FOUND" | "MODEL_NOT_FOUND" | "CANCELLED",
    message: string,
    details?: Record<string, unknown>
  ): Error;
}

export interface ModelDomOptions {
  menuWaitTimeoutMs?: number;
  pickerWaitTimeoutMs?: number;
  signal?: AbortSignal;
  checkPageIssue?: () => { code: "AUTH_REQUIRED" | "CHALLENGE_DETECTED"; message: string } | null;
  createError?: ModelSelectionErrorFactory;
}

export interface ListModelsDomResult {
  chatUrl: string;
  currentModel: string | null;
  currentThinkingLevel: string | null;
  models: GeminiModelOption[];
  thinkingLevels: ThinkingLevelOption[];
  hasSeparateThinkingControl: boolean;
}

export interface SelectModelDomResult {
  chatUrl: string;
  selectedModel: string | null;
  selectedThinkingLevel: string | null;
  thinkingLevelApplied: boolean;
  availableModels: GeminiModelOption[];
  availableThinkingLevels: ThinkingLevelOption[];
  note?: string;
}

const EXCLUDED_TRIGGER_PATTERN =
  /(upload|attach|file|image|photo|mic|voice|account|profile|settings|sidebar|send|stop|copy|new chat|업로드|첨부|파일|이미지|마이크|음성|계정|프로필|설정|보내기|전송|중지|복사|새 채팅)/i;

/**
 * Containers that hold chat content, menus, or navigation. Buttons inside them are never
 * model, thinking, or Deep Think toolbar controls. Example: a chat title in the sidebar
 * can contain the words "Deep Think".
 */
const NON_TOOLBAR_CONTAINERS =
  "model-response, user-query, .mat-mdc-menu-panel, [role='menu'], nav, [role='navigation'], " +
  "side-navigation-v2, bard-sidenav, mat-sidenav, conversations-list, [role='dialog']";

const GENERIC_MODEL_TOKENS = new Set([
  "gemini",
  "google",
  "bard",
  "mode",
  "model",
  "모드",
  "모델",
  "with",
  "for"
]);

function defaultCreateError(
  _code: "AUTH_REQUIRED" | "CHALLENGE_DETECTED" | "SELECTOR_NOT_FOUND" | "MODEL_NOT_FOUND" | "CANCELLED",
  message: string
): Error {
  return new Error(message);
}

/**
 * Extract visible text from a UI element while skipping Material icons and hidden nodes.
 */
export function getCleanElementText(el: Element): string {
  const parts: string[] = [];

  function walk(node: Node): void {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const childEl = node as Element;
    const tag = childEl.tagName.toUpperCase();
    if (tag === "MAT-ICON" || tag === "SVG" || tag === "SCRIPT" || tag === "STYLE") {
      return;
    }
    if ((childEl as HTMLElement).hidden || childEl.getAttribute("aria-hidden") === "true") {
      return;
    }
    for (const nested of childEl.childNodes) {
      walk(nested);
    }
    if (
      tag === "DIV" ||
      tag === "P" ||
      tag === "SPAN" ||
      tag === "LI" ||
      tag === "BR"
    ) {
      parts.push("\n");
    }
  }

  walk(el);
  return parts
    .join("")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

function getSingleLineLabel(el: Element): string {
  const text = getCleanElementText(el);
  return text.replace(/\n+/g, " ").replace(/\s+/g, " ").trim();
}

function isElementDisabled(el: Element): boolean {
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

const SELECTION_ARIA_ATTRS = ["aria-checked", "aria-selected", "aria-pressed"] as const;

function isOptionSelected(el: Element): boolean {
  let hasSelectionAttr = false;
  for (const attr of SELECTION_ARIA_ATTRS) {
    if (el.hasAttribute(attr)) {
      hasSelectionAttr = true;
      if (el.getAttribute(attr) === "true") {
        return true;
      }
    }
  }
  if (hasSelectionAttr) {
    return false;
  }
  if (el.classList.contains("selected")) {
    return true;
  }
  const icons = el.querySelectorAll("mat-icon");
  for (const icon of icons) {
    const iconText = (icon.textContent ?? "").trim().toLowerCase();
    const fontIcon = (icon.getAttribute("fonticon") ?? "").trim().toLowerCase();
    const matName = (icon.getAttribute("data-mat-icon-name") ?? "").trim().toLowerCase();
    if (iconText === "check" || fontIcon === "check" || matName === "check") {
      return true;
    }
  }
  return false;
}

function safeClosest(el: Element, selector: string): Element | null {
  try {
    return el.closest(selector);
  } catch {
    return null;
  }
}

function safeMatches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[_/()[\],:]+/g, " ")
    .replace(/-/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const MODEL_INTENT_KEYWORDS: Array<[CanonicalModelIntent, RegExp]> = [
  ["deep_think", /(deep ?think|딥 ?씽크|깊은 사고)/],
  ["auto", /(^auto$|^auto |auto mode|자동)/],
  ["fast", /(flash|fast|빠른|빠름|lite|everyday|daily|일상|hydrogen|하이드로젠|수소)/],
  ["thinking", /(thinking|사고|생각|reason|심층|분석|analysis|analy[sz]e|neon|네온)/],
  ["pro", /(\bpro\b|프로|ultra|code|coding|코드|complex|복잡|carbon|카본)/]
];

/**
 * Map a model string or label to a canonical Gemini Web model intent.
 * The keywords cover older labels (Fast, Thinking, Pro) and newer labels such as
 * "일상생활 지원 (4 Hydrogen)", "심층 분석 (4 Neon)", and "코드 및 복잡한 작업 (4 Carbon)".
 */
export function resolveModelIntent(value: string): CanonicalModelIntent | null {
  const norm = normalizeText(value);
  if (!norm) {
    return null;
  }
  for (const [intent, pattern] of MODEL_INTENT_KEYWORDS) {
    if (pattern.test(norm)) {
      return intent;
    }
  }
  return null;
}

function resolveOptionIntent(option: GeminiModelOption): CanonicalModelIntent | null {
  return resolveModelIntent(option.title) ?? resolveModelIntent(option.description ?? "");
}

/**
 * Alternative spellings for model tokens. Gemini Web transliterates some names in Korean.
 */
const TOKEN_ALIASES: Record<string, string[]> = {
  carbon: ["카본"],
  카본: ["carbon"],
  neon: ["네온"],
  네온: ["neon"],
  hydrogen: ["하이드로젠", "수소"],
  하이드로젠: ["hydrogen"],
  수소: ["hydrogen"]
};

function tokenMatches(token: string, haystack: string): boolean {
  if (haystack.includes(token)) {
    return true;
  }
  return (TOKEN_ALIASES[token] ?? []).some((alias) => haystack.includes(alias));
}

/**
 * Map a thinking-level string or UI label to a canonical thinking level.
 */
export function normalizeThinkingLevel(value: string): CanonicalThinkingLevel | null {
  const norm = normalizeText(value);
  if (!norm) {
    return null;
  }

  if (
    norm === "off" ||
    norm === "none" ||
    norm === "끄기" ||
    norm === "없음" ||
    norm.includes("no thinking")
  ) {
    return "off";
  }

  if (norm === "minimal" || norm === "최소") {
    return "minimal";
  }

  if (
    norm === "low" ||
    norm === "light" ||
    norm === "낮음" ||
    norm.includes("빠른") ||
    norm.includes("빠름") ||
    norm === "fast" ||
    norm.includes("flash")
  ) {
    return "low";
  }

  if (
    norm === "medium" ||
    norm === "med" ||
    norm === "standard" ||
    norm === "balanced" ||
    norm === "normal" ||
    norm === "default" ||
    norm === "보통" ||
    norm === "중간" ||
    norm === "기본" ||
    norm === "thinking" ||
    norm.includes("사고 모드")
  ) {
    return "medium";
  }

  if (
    norm === "xhigh" ||
    norm === "max" ||
    norm === "maximum" ||
    norm === "매우 높음" ||
    norm === "최대" ||
    norm === "최고" ||
    norm.includes("deep think") ||
    norm.includes("딥 씽크") ||
    norm.includes("깊은 사고")
  ) {
    return "xhigh";
  }

  if (
    norm === "high" ||
    norm === "extended" ||
    norm === "deep" ||
    norm === "높음" ||
    norm === "확장" ||
    norm === "pro" ||
    norm === "프로"
  ) {
    return "high";
  }

  if (norm === "auto" || norm === "자동") {
    return "auto";
  }

  return null;
}

function isLikelySpecificSwitcherSelector(selector: string): boolean {
  return (
    selector.includes("bard-mode") ||
    selector.includes("input-area-switch") ||
    selector.includes("gds-mode-switch")
  );
}

/**
 * Find the active Gemini Web model picker trigger button.
 */
export function findModelPickerButton(
  doc: Document,
  win: Window,
  selectors: SelectorConfig
): Element | null {
  for (const selector of selectors.modelPickerButton) {
    const matches = querySelectorAllDeep(doc, selector);
    const specific = isLikelySpecificSwitcherSelector(selector);
    for (const el of matches) {
      if (!isVisible(el, win) || isElementDisabled(el)) {
        continue;
      }
      if (el.closest(NON_TOOLBAR_CONTAINERS)) {
        continue;
      }
      if (!specific) {
        const label = `${el.getAttribute("aria-label") ?? ""} ${getSingleLineLabel(el)}`;
        if (EXCLUDED_TRIGGER_PATTERN.test(label)) {
          continue;
        }
      }
      return el;
    }
  }
  return null;
}

function findVisibleMenuPanel(
  doc: Document,
  win: Window,
  selectors: SelectorConfig
): Element | null {
  return findFirst(doc, selectors.modelMenuPanel, { visibleOnly: true, win }).element;
}

function findDeepThinkToggle(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  excludeEl?: Element | null
): Element | null {
  for (const selector of selectors.deepThinkToggle) {
    const matches = querySelectorAllDeep(doc, selector);
    for (const el of matches) {
      if (el === excludeEl || !isVisible(el, win) || isElementDisabled(el)) {
        continue;
      }
      if (el.closest(NON_TOOLBAR_CONTAINERS)) {
        continue;
      }
      return el;
    }
  }

  const buttons = querySelectorAllDeep(doc, "button");
  for (const el of buttons) {
    if (el === excludeEl || !isVisible(el, win) || isElementDisabled(el)) {
      continue;
    }
    if (el.closest(NON_TOOLBAR_CONTAINERS)) {
      continue;
    }
    const combined = `${el.getAttribute("aria-label") ?? ""} ${getSingleLineLabel(el)}`;
    if (/(deep think|deepthink|딥\s*씽크|깊은\s*사고)/i.test(combined)) {
      return el;
    }
  }

  return null;
}

function findThinkingLevelButton(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  modelPickerBtn: Element | null,
  deepThinkBtn: Element | null
): Element | null {
  for (const selector of selectors.thinkingLevelButton) {
    const matches = querySelectorAllDeep(doc, selector);
    for (const el of matches) {
      if (
        el === modelPickerBtn ||
        el === deepThinkBtn ||
        !isVisible(el, win) ||
        isElementDisabled(el)
      ) {
        continue;
      }
      if (el.closest(NON_TOOLBAR_CONTAINERS)) {
        continue;
      }
      const label = `${el.getAttribute("aria-label") ?? ""} ${getSingleLineLabel(el)}`;
      if (EXCLUDED_TRIGGER_PATTERN.test(label)) {
        continue;
      }
      return el;
    }
  }
  return null;
}

function findInlineThinkingOptionElements(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  excludeButton?: Element | null
): Element[] {
  const inlineSelectors = selectors.thinkingLevelOption.filter(
    (s) => !s.includes(".mat-mdc-menu-panel") && !s.includes('[role="listbox"]')
  );
  for (const selector of inlineSelectors) {
    const matches = querySelectorAllDeep(doc, selector).filter((el) => {
      if (el === excludeButton || !isVisible(el, win)) {
        return false;
      }
      if (el.hasAttribute("aria-haspopup")) {
        return false;
      }
      const testId = el.getAttribute("data-test-id") ?? "";
      if (/(button|trigger|picker)/i.test(testId)) {
        return false;
      }
      return !el.closest(".mat-mdc-menu-panel, [role='menu'], model-response, user-query");
    });
    if (matches.length > 0) {
      return matches;
    }
  }
  return [];
}

function stripMenuPanelPrefix(selector: string): string {
  return selector
    .replace(/^\.mat-mdc-menu-panel\s+/, "")
    .replace(/^\.cdk-overlay-pane\s+\[role="menu"\]\s+/, "")
    .replace(/^\[role="menu"\]\s+/, "")
    .replace(/^\[role="listbox"\]\s+/, "")
    .trim();
}

function collectThinkingDropdownOptions(
  panel: Element,
  win: Window,
  selectors: SelectorConfig
): Array<ParsedOptionEntry<ThinkingLevelOption>> {
  const optionSelectors = selectors.thinkingLevelOption
    .filter(
      (s) =>
        s.includes(".mat-mdc-menu-panel") ||
        s.includes("[role=") ||
        s.includes("thinking") ||
        s.includes("effort")
    )
    .map(stripMenuPanelPrefix)
    .filter((s) => s.length > 0);

  for (const selector of optionSelectors) {
    const hits = querySelectorAllDeep(panel, selector).filter((el) => isVisible(el, win));
    if (hits.length > 0) {
      return parseThinkingLevelEntries(hits);
    }
  }

  const fallback = querySelectorAllDeep(
    panel,
    'button, [role="menuitem"], [role="menuitemradio"], [role="option"]'
  ).filter((el) => isVisible(el, win));
  return parseThinkingLevelEntries(fallback);
}

interface ParsedOptionEntry<T> {
  element: Element;
  option: T;
}

function parseMenuOptionElement(el: Element): GeminiModelOption {
  const titleEl = el.querySelector(
    '[data-test-id*="title"], .mode-title, .title, .label, .gds-label-l, .mat-mdc-menu-item-text > span:first-child'
  );
  const descEl = el.querySelector(
    '[data-test-id*="description"], .mode-desc, .description, .subtitle, .sublabel, .gds-body-s'
  );

  let title = titleEl ? getSingleLineLabel(titleEl) : "";
  let description = descEl ? getSingleLineLabel(descEl) : "";

  if (!title) {
    const lines = getCleanElementText(el)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    title = lines[0] ?? "";
    if (!description && lines.length > 1) {
      description = lines.slice(1).join(" ");
    }
  }

  return {
    title,
    ...(description ? { description } : {}),
    selected: isOptionSelected(el),
    disabled: isElementDisabled(el)
  };
}

function collectModelMenuOptions(
  panel: Element,
  win: Window,
  selectors: SelectorConfig
): Array<ParsedOptionEntry<GeminiModelOption>> {
  const seen = new Set<Element>();
  const elements: Element[] = [];

  for (const rawSelector of selectors.modelOption) {
    const selector = stripMenuPanelPrefix(rawSelector);
    if (!selector) {
      continue;
    }
    const matches = querySelectorAllDeep(panel, selector).filter((el) => isVisible(el, win));
    if (matches.length > 0) {
      for (const match of matches) {
        if (!seen.has(match)) {
          seen.add(match);
          elements.push(match);
        }
      }
      break;
    }
  }

  if (elements.length === 0) {
    const fallback = querySelectorAllDeep(
      panel,
      'button, [role="menuitem"], [role="menuitemradio"], [role="option"]'
    ).filter((el) => isVisible(el, win));
    for (const el of fallback) {
      if (!seen.has(el)) {
        seen.add(el);
        elements.push(el);
      }
    }
  }

  const parsed: Array<ParsedOptionEntry<GeminiModelOption>> = [];
  const sectionSelector = selectors.thinkingLevelSection.join(", ");
  for (const element of elements) {
    if (sectionSelector && safeClosest(element, sectionSelector)) {
      continue;
    }
    if (sectionSelector && safeMatches(element, sectionSelector)) {
      continue;
    }
    const option = parseMenuOptionElement(element);
    if (option.title.length > 0) {
      parsed.push({ element, option });
    }
  }
  return parsed;
}

function parseThinkingLevelEntries(
  elements: Element[]
): Array<ParsedOptionEntry<ThinkingLevelOption>> {
  const entries: Array<ParsedOptionEntry<ThinkingLevelOption>> = [];
  for (const element of elements) {
    const labelEl = element.querySelector(".label, .mode-title, .title");
    const descEl = element.querySelector(".sublabel, .mode-desc, .description, .subtitle");
    const label = labelEl ? getSingleLineLabel(labelEl) : getSingleLineLabel(element);
    if (!label) {
      continue;
    }
    const description = descEl ? getSingleLineLabel(descEl) : "";
    const normalized = normalizeThinkingLevel(label);
    entries.push({
      element,
      option: {
        label,
        ...(description ? { description } : {}),
        ...(normalized ? { normalized } : {}),
        selected: isOptionSelected(element),
        disabled: isElementDisabled(element)
      }
    });
  }
  return entries;
}

async function waitForDomPredicate<T>(
  doc: Document,
  win: Window,
  predicate: () => T | null,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T | null> {
  const immediate = predicate();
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
      const hit = predicate();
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

    pollTimer = setInterval(evaluate, 30);
    deadlineTimer = setTimeout(() => finish(null), timeoutMs);
  });
}

function isGemMenuPanel(panel: Element): boolean {
  return panel.tagName.toUpperCase() === "GEM-MENU" || panel.hasAttribute("data-visible");
}

async function waitForModelPickerButton(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  options?: ModelDomOptions
): Promise<Element> {
  const makeError = options?.createError ?? defaultCreateError;
  const pickerButton = await waitForDomPredicate(
    doc,
    win,
    () => findModelPickerButton(doc, win, selectors),
    options?.pickerWaitTimeoutMs ?? 10_000,
    options?.signal
  );
  if (options?.signal?.aborted) {
    throw makeError(
      "CANCELLED",
      "Request cancelled while waiting for the Gemini model picker button."
    );
  }
  if (!pickerButton) {
    const lateIssue = options?.checkPageIssue?.();
    if (lateIssue) {
      throw makeError(lateIssue.code, lateIssue.message);
    }
    throw makeError("SELECTOR_NOT_FOUND", "Could not find the Gemini model picker button.");
  }
  return pickerButton;
}

/**
 * Close any open model or thinking overlay menu cleanly.
 */
export async function closeActiveMenu(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  triggerButton?: Element | null
): Promise<void> {
  const view = win as WindowWithConstructors;
  const panel = findVisibleMenuPanel(doc, win, selectors);
  if (!panel) {
    return;
  }

  if (
    isGemMenuPanel(panel) &&
    triggerButton &&
    triggerButton.isConnected &&
    triggerButton.getAttribute("aria-expanded") !== "false"
  ) {
    (triggerButton as HTMLElement).click();
    const closedByTrigger = await waitForDomPredicate(
      doc,
      win,
      () => (findVisibleMenuPanel(doc, win, selectors) ? null : true),
      250
    );
    if (closedByTrigger) {
      return;
    }
  }

  const target = (doc.activeElement as Element | null) ?? doc.body ?? doc.documentElement;
  if (target) {
    const escapeInit: KeyboardEventInit = {
      key: "Escape",
      code: "Escape",
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true
    };
    target.dispatchEvent(new view.KeyboardEvent("keydown", escapeInit));
    target.dispatchEvent(new view.KeyboardEvent("keyup", escapeInit));
  }

  const closedByEsc = await waitForDomPredicate(
    doc,
    win,
    () => (findVisibleMenuPanel(doc, win, selectors) ? null : true),
    200
  );
  if (closedByEsc) {
    return;
  }

  const backdrop = querySelectorAllDeep(doc, ".cdk-overlay-backdrop").find((el) =>
    isVisible(el, win)
  );
  if (backdrop) {
    (backdrop as HTMLElement).click();
    const closedByBackdrop = await waitForDomPredicate(
      doc,
      win,
      () => (findVisibleMenuPanel(doc, win, selectors) ? null : true),
      200
    );
    if (closedByBackdrop) {
      return;
    }
  }

  if (triggerButton && triggerButton.getAttribute("aria-expanded") === "true") {
    (triggerButton as HTMLElement).click();
    await waitForDomPredicate(
      doc,
      win,
      () => (findVisibleMenuPanel(doc, win, selectors) ? null : true),
      200
    );
  }
}

async function openMenuAndCollectModelOptions(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  triggerButton: Element,
  options?: ModelDomOptions
): Promise<{
  panel: Element;
  entries: Array<ParsedOptionEntry<GeminiModelOption>>;
}> {
  const timeoutMs = options?.menuWaitTimeoutMs ?? 1_500;
  const makeError = options?.createError ?? defaultCreateError;

  const waitForMenuWithOptions = (waitMs: number): Promise<Element | null> =>
    waitForDomPredicate(
      doc,
      win,
      () => {
        const visiblePanel = findVisibleMenuPanel(doc, win, selectors);
        if (!visiblePanel) {
          return null;
        }
        const entries = collectModelMenuOptions(visiblePanel, win, selectors);
        return entries.length > 0 ? visiblePanel : null;
      },
      waitMs,
      options?.signal
    );

  let panel = findVisibleMenuPanel(doc, win, selectors);
  if (!panel) {
    const deadline = Date.now() + timeoutMs;
    const stepWaitMs = Math.min(400, Math.max(150, Math.floor(timeoutMs / 3)));
    for (let attempt = 0; attempt < 3 && !panel && !options?.signal?.aborted; attempt += 1) {
      if (findVisibleMenuPanel(doc, win, selectors)) {
        panel = await waitForMenuWithOptions(Math.max(150, deadline - Date.now()));
        break;
      }
      (triggerButton as HTMLElement).click();
      const remainingMs = Math.max(150, deadline - Date.now());
      const waitMs = attempt < 2 ? Math.min(stepWaitMs, remainingMs) : remainingMs;
      panel = await waitForMenuWithOptions(waitMs);
    }
  }

  if (options?.signal?.aborted) {
    throw makeError("CANCELLED", "Request cancelled while opening model menu.");
  }

  if (!panel) {
    panel = findVisibleMenuPanel(doc, win, selectors);
  }

  if (!panel) {
    throw makeError(
      "SELECTOR_NOT_FOUND",
      "Model selector menu did not open after clicking the model button."
    );
  }

  const entries = collectModelMenuOptions(panel, win, selectors);
  return { panel, entries };
}

function scoreModelCandidate(
  query: string,
  candidate: GeminiModelOption,
  thinkingLevel?: string
): number {
  const qRaw = query.trim().toLowerCase();
  const qNorm = normalizeText(query);
  const titleRaw = candidate.title.trim().toLowerCase();
  const titleNorm = normalizeText(candidate.title);
  const descNorm = normalizeText(candidate.description ?? "");

  if (!qNorm || !titleNorm) {
    return 0;
  }

  let score = 0;

  if (titleRaw === qRaw) {
    score += 1000;
  } else if (titleNorm === qNorm) {
    score += 800;
  }

  const qIntent = resolveModelIntent(query);
  const titleIntent = resolveOptionIntent(candidate);

  if (qIntent && titleIntent === qIntent) {
    score += 500;
  } else if (qIntent && qIntent !== "deep_think" && titleIntent === "deep_think") {
    score -= 400;
  }

  const qTokens = qNorm
    .split(" ")
    .filter((token) => token.length > 0 && !GENERIC_MODEL_TOKENS.has(token));
  if (qTokens.length > 0) {
    let matchedTitleTokens = 0;
    let matchedDescTokens = 0;
    for (const token of qTokens) {
      if (tokenMatches(token, titleNorm)) {
        matchedTitleTokens += 1;
      } else if (tokenMatches(token, descNorm)) {
        matchedDescTokens += 1;
      }
    }
    if (matchedTitleTokens === qTokens.length) {
      score += 250;
    } else if (matchedTitleTokens + matchedDescTokens === qTokens.length) {
      // Example: "neon" or "4 Neon" matches the description line "4 Neon".
      score += 220;
    } else {
      score += matchedTitleTokens * 120 + matchedDescTokens * 40;
    }
  }

  if (descNorm && (descNorm === qNorm || descNorm.includes(qNorm))) {
    score += 200;
  }

  if (titleRaw.includes(qRaw) || titleNorm.includes(qNorm)) {
    score += 300;
  }

  if (thinkingLevel) {
    const targetLevel = normalizeThinkingLevel(thinkingLevel);
    const optText = `${candidate.title} ${candidate.description ?? ""}`;
    const optLevel = normalizeThinkingLevel(optText);
    if (targetLevel && optLevel === targetLevel) {
      score += 40;
    }
  }

  return score;
}

function pickBestModelEntry(
  query: string,
  entries: Array<ParsedOptionEntry<GeminiModelOption>>,
  thinkingLevel?: string
): {
  bestEnabled: ParsedOptionEntry<GeminiModelOption> | null;
  matchedDisabled: ParsedOptionEntry<GeminiModelOption> | null;
} {
  let bestEnabled: { entry: ParsedOptionEntry<GeminiModelOption>; score: number } | null = null;
  let matchedDisabled: { entry: ParsedOptionEntry<GeminiModelOption>; score: number } | null = null;

  for (const entry of entries) {
    const score = scoreModelCandidate(query, entry.option, thinkingLevel);
    if (score < 100) {
      continue;
    }
    if (entry.option.disabled) {
      if (!matchedDisabled || score > matchedDisabled.score) {
        matchedDisabled = { entry, score };
      }
      continue;
    }
    if (!bestEnabled || score > bestEnabled.score) {
      bestEnabled = { entry, score };
    }
  }

  return {
    bestEnabled: bestEnabled?.entry ?? null,
    matchedDisabled: matchedDisabled?.entry ?? null
  };
}

const THINKING_RANK: Partial<Record<CanonicalThinkingLevel, number>> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5
};

function pickThinkingEntry(
  requestedLevel: string,
  entries: Array<ParsedOptionEntry<ThinkingLevelOption>>,
  pickOptions?: { allowNearest?: boolean }
): {
  bestEnabled: ParsedOptionEntry<ThinkingLevelOption> | null;
  matchedDisabled: ParsedOptionEntry<ThinkingLevelOption> | null;
  approximated: boolean;
} {
  const reqRaw = requestedLevel.trim().toLowerCase();
  const reqNorm = normalizeThinkingLevel(requestedLevel);
  let bestEnabled: { entry: ParsedOptionEntry<ThinkingLevelOption>; score: number } | null = null;
  let matchedDisabled: { entry: ParsedOptionEntry<ThinkingLevelOption>; score: number } | null =
    null;

  for (const entry of entries) {
    const labelRaw = entry.option.label.trim().toLowerCase();
    const labelNorm = entry.option.normalized ?? normalizeThinkingLevel(entry.option.label);

    let score = 0;
    if (labelRaw === reqRaw) {
      score = 1000;
    } else if (reqNorm && labelNorm === reqNorm) {
      score = 600;
    } else if (reqRaw.length > 0 && labelRaw.includes(reqRaw)) {
      score = 300;
    }

    if (score === 0) {
      continue;
    }

    if (entry.option.disabled) {
      if (!matchedDisabled || score > matchedDisabled.score) {
        matchedDisabled = { entry, score };
      }
      continue;
    }

    if (!bestEnabled || score > bestEnabled.score) {
      bestEnabled = { entry, score };
    }
  }

  if (!bestEnabled && pickOptions?.allowNearest && reqNorm && THINKING_RANK[reqNorm] !== undefined) {
    // Example: "max" maps to "High" and "off" maps to "Low" when the page offers only three levels.
    const wanted = THINKING_RANK[reqNorm] as number;
    let nearest: { entry: ParsedOptionEntry<ThinkingLevelOption>; distance: number; rank: number } | null =
      null;
    for (const entry of entries) {
      if (entry.option.disabled) {
        continue;
      }
      const norm = (entry.option.normalized ?? normalizeThinkingLevel(entry.option.label)) as
        | CanonicalThinkingLevel
        | null;
      const rank = norm ? THINKING_RANK[norm] : undefined;
      if (rank === undefined) {
        continue;
      }
      const distance = Math.abs(rank - wanted);
      if (!nearest || distance < nearest.distance || (distance === nearest.distance && rank > nearest.rank)) {
        nearest = { entry, distance, rank };
      }
    }
    if (nearest) {
      return { bestEnabled: nearest.entry, matchedDisabled: null, approximated: true };
    }
  }

  return {
    bestEnabled: bestEnabled?.entry ?? null,
    matchedDisabled: matchedDisabled?.entry ?? null,
    approximated: false
  };
}

const THINKING_SECTION_LABEL = /(사고 수준|사고 깊이|추론 강도|추론 수준|thinking level|thinking|reasoning|effort)/i;

/**
 * Find a thinking-level section inside the mode menu.
 * Newer Gemini Web builds show "사고 수준" (Thinking level) as an expandable item
 * below the model options in the same menu.
 */
function findThinkingSection(panel: Element, win: Window, selectors: SelectorConfig): Element | null {
  for (const selector of selectors.thinkingLevelSection) {
    const hit = querySelectorAllDeep(panel, selector).find((el) => isVisible(el, win));
    if (hit) {
      return hit;
    }
  }
  const candidates = querySelectorAllDeep(panel, '[role="menuitem"]').filter((el) => isVisible(el, win));
  for (const el of candidates) {
    const labelEl = el.querySelector(".label") ?? el;
    const label = getSingleLineLabel(labelEl);
    const expandable = el.hasAttribute("aria-expanded") || el.querySelector('[role="menuitemradio"]') !== null;
    if (expandable && THINKING_SECTION_LABEL.test(label)) {
      return el;
    }
  }
  return null;
}

function getSectionOptionElements(section: Element, win: Window): Element[] {
  return querySelectorAllDeep(section, '[role="menuitemradio"], [role="option"], [role="radio"]').filter(
    (el) => el !== section && isVisible(el, win)
  );
}

function sectionHeader(section: Element): Element {
  for (const child of Array.from(section.children)) {
    const tag = child.tagName.toUpperCase();
    if (tag === "GEM-MENU-ITEM-CONTENT" || child.classList.contains("menu-item-content")) {
      return child;
    }
  }
  return section;
}

async function expandThinkingSection(
  doc: Document,
  win: Window,
  section: Element,
  options?: ModelDomOptions
): Promise<{ elements: Element[]; expandedByUs: boolean }> {
  const existing = getSectionOptionElements(section, win);
  if (existing.length > 0) {
    return { elements: existing, expandedByUs: false };
  }
  (sectionHeader(section) as HTMLElement).click();
  const found = await waitForDomPredicate(
    doc,
    win,
    () => {
      const els = getSectionOptionElements(section, win);
      return els.length > 0 ? els : null;
    },
    options?.menuWaitTimeoutMs ?? 1_500,
    options?.signal
  );
  return { elements: found ?? [], expandedByUs: true };
}

async function readEmbeddedThinkingLevels(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  panel: Element,
  options?: ModelDomOptions
): Promise<Array<ParsedOptionEntry<ThinkingLevelOption>> | null> {
  const section = findThinkingSection(panel, win, selectors);
  if (!section) {
    return null;
  }
  const { elements, expandedByUs } = await expandThinkingSection(doc, win, section, options);
  const entries = parseThinkingLevelEntries(elements);
  if (expandedByUs && section.isConnected) {
    // Restore the collapsed state that the user chose.
    (sectionHeader(section) as HTMLElement).click();
  }
  return entries;
}

async function trySelectEmbeddedThinking(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  requestedThinking: string,
  options?: ModelDomOptions
): Promise<{ label: string; available: ThinkingLevelOption[]; note?: string } | null> {
  const makeError = options?.createError ?? defaultCreateError;
  const picker = findModelPickerButton(doc, win, selectors);
  if (!picker) {
    return null;
  }
  const { panel } = await openMenuAndCollectModelOptions(doc, win, selectors, picker, options);
  const section = findThinkingSection(panel, win, selectors);
  if (!section) {
    await closeActiveMenu(doc, win, selectors, picker);
    return null;
  }

  const { elements } = await expandThinkingSection(doc, win, section, options);
  const entries = parseThinkingLevelEntries(elements);
  const available = entries.map((e) => e.option);
  const match = pickThinkingEntry(requestedThinking, entries, { allowNearest: true });
  if (!match.bestEnabled) {
    await closeActiveMenu(doc, win, selectors, picker);
    const reason = match.matchedDisabled
      ? `Thinking level "${match.matchedDisabled.option.label}" is disabled.`
      : `Thinking level "${requestedThinking}" was not found.`;
    throw makeError("MODEL_NOT_FOUND", reason, { availableThinkingLevels: available });
  }

  const chosen = match.bestEnabled;
  if (chosen.option.selected) {
    await closeActiveMenu(doc, win, selectors, picker);
  } else {
    await clickMenuOptionAndClose(doc, win, selectors, chosen.element, picker, options);
  }

  const label = chosen.option.label;
  return {
    label,
    available: available.map((o) => ({ ...o, selected: o.label === label })),
    ...(match.approximated
      ? {
          note: `Thinking level "${requestedThinking}" is not offered. Selected the closest level "${label}".`
        }
      : {})
  };
}

function pickIntegratedModelQueryForThinking(
  requestedLevel: string,
  entries: Array<ParsedOptionEntry<GeminiModelOption>>
): ParsedOptionEntry<GeminiModelOption> | null {
  const canonical = normalizeThinkingLevel(requestedLevel);
  if (!canonical) {
    return null;
  }

  const preferenceOrder: Record<CanonicalThinkingLevel, CanonicalModelIntent[]> = {
    off: ["fast", "thinking"],
    minimal: ["fast", "thinking"],
    low: ["fast", "thinking"],
    medium: ["thinking", "pro"],
    high: ["pro", "thinking"],
    xhigh: ["deep_think", "pro", "thinking"],
    auto: ["thinking", "pro", "fast"]
  };

  const prefs = preferenceOrder[canonical];
  for (const intent of prefs) {
    const match = entries.find(
      (entry) => !entry.option.disabled && resolveOptionIntent(entry.option) === intent
    );
    if (match) {
      return match;
    }
  }

  return null;
}

async function readThinkingControlState(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  modelPickerBtn: Element | null,
  options?: ModelDomOptions
): Promise<{
  thinkingLevels: ThinkingLevelOption[];
  currentThinkingLevel: string | null;
  hasSeparateThinkingControl: boolean;
  inlineEntries: Array<ParsedOptionEntry<ThinkingLevelOption>>;
  thinkingButton: Element | null;
  deepThinkButton: Element | null;
}> {
  const deepThinkButton = findDeepThinkToggle(doc, win, selectors, modelPickerBtn);
  const thinkingButton = findThinkingLevelButton(
    doc,
    win,
    selectors,
    modelPickerBtn,
    deepThinkButton
  );
  const inlineEls = findInlineThinkingOptionElements(doc, win, selectors, thinkingButton);

  if (inlineEls.length > 0) {
    const inlineEntries = parseThinkingLevelEntries(inlineEls);
    const active = inlineEntries.find((entry) => entry.option.selected);
    return {
      thinkingLevels: inlineEntries.map((entry) => entry.option),
      currentThinkingLevel: active?.option.label ?? null,
      hasSeparateThinkingControl: true,
      inlineEntries,
      thinkingButton,
      deepThinkButton
    };
  }

  if (thinkingButton) {
    const currentLabel = getSingleLineLabel(thinkingButton) || null;
    (thinkingButton as HTMLElement).click();
    const timeoutMs = options?.menuWaitTimeoutMs ?? 1_500;
    const panel = await waitForDomPredicate(
      doc,
      win,
      () => findVisibleMenuPanel(doc, win, selectors),
      timeoutMs,
      options?.signal
    );

    let dropdownEntries: Array<ParsedOptionEntry<ThinkingLevelOption>> = [];
    if (panel) {
      dropdownEntries = collectThinkingDropdownOptions(panel, win, selectors);
      await closeActiveMenu(doc, win, selectors, thinkingButton);
    }

    const active = dropdownEntries.find((entry) => entry.option.selected);
    return {
      thinkingLevels: dropdownEntries.map((entry) => entry.option),
      currentThinkingLevel: active?.option.label ?? currentLabel,
      hasSeparateThinkingControl: true,
      inlineEntries: [],
      thinkingButton,
      deepThinkButton
    };
  }

  if (deepThinkButton) {
    const pressed = deepThinkButton.getAttribute("aria-pressed") === "true";
    const label = getSingleLineLabel(deepThinkButton) || "Deep Think";
    return {
      thinkingLevels: [
        {
          label,
          normalized: "xhigh",
          selected: pressed,
          disabled: isElementDisabled(deepThinkButton)
        }
      ],
      currentThinkingLevel: pressed ? label : null,
      hasSeparateThinkingControl: true,
      inlineEntries: [],
      thinkingButton: null,
      deepThinkButton
    };
  }

  return {
    thinkingLevels: [],
    currentThinkingLevel: null,
    hasSeparateThinkingControl: false,
    inlineEntries: [],
    thinkingButton: null,
    deepThinkButton: null
  };
}

/**
 * List available Gemini Web models and thinking-level controls on the active page.
 */
export async function listGeminiModels(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  options?: ModelDomOptions
): Promise<ListModelsDomResult> {
  const makeError = options?.createError ?? defaultCreateError;
  const issue = options?.checkPageIssue?.();
  if (issue) {
    throw makeError(issue.code, issue.message);
  }

  const chatUrl = win.location?.href ?? doc.URL ?? "https://gemini.google.com/app";
  const pickerButton = await waitForModelPickerButton(doc, win, selectors, options);

  const triggerLabel = getSingleLineLabel(pickerButton) || null;
  const { panel, entries } = await openMenuAndCollectModelOptions(
    doc,
    win,
    selectors,
    pickerButton,
    options
  );
  const embeddedThinking = await readEmbeddedThinkingLevels(doc, win, selectors, panel, options);
  await closeActiveMenu(doc, win, selectors, pickerButton);

  const models = entries.map((entry) => entry.option);
  const selectedModel = models.find((m) => m.selected)?.title ?? triggerLabel;

  if (embeddedThinking && embeddedThinking.length > 0) {
    const levels = embeddedThinking.map((entry) => entry.option);
    return {
      chatUrl,
      currentModel: selectedModel,
      currentThinkingLevel: levels.find((level) => level.selected)?.label ?? null,
      models,
      thinkingLevels: levels,
      hasSeparateThinkingControl: true
    };
  }

  const thinkingState = await readThinkingControlState(
    doc,
    win,
    selectors,
    pickerButton,
    options
  );

  return {
    chatUrl,
    currentModel: selectedModel,
    currentThinkingLevel: thinkingState.currentThinkingLevel,
    models,
    thinkingLevels: thinkingState.thinkingLevels,
    hasSeparateThinkingControl: thinkingState.hasSeparateThinkingControl
  };
}

async function clickMenuOptionAndClose(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  optionEl: Element,
  triggerButton: Element,
  options?: ModelDomOptions
): Promise<void> {
  (optionEl as HTMLElement).click();
  await waitForDomPredicate(
    doc,
    win,
    () => (findVisibleMenuPanel(doc, win, selectors) ? null : true),
    options?.menuWaitTimeoutMs ?? 1_500,
    options?.signal
  );
  await closeActiveMenu(doc, win, selectors, triggerButton);
}

/**
 * Select a Gemini Web model and thinking level on the active page.
 */
export async function selectModelAndThinking(
  doc: Document,
  win: Window,
  selectors: SelectorConfig,
  request: { model?: string; thinkingLevel?: string },
  options?: ModelDomOptions
): Promise<SelectModelDomResult> {
  const makeError = options?.createError ?? defaultCreateError;
  const issue = options?.checkPageIssue?.();
  if (issue) {
    throw makeError(issue.code, issue.message);
  }

  const requestedModel = request.model?.trim() || undefined;
  const requestedThinking = request.thinkingLevel?.trim() || undefined;
  if (!requestedModel && !requestedThinking) {
    throw makeError("MODEL_NOT_FOUND", "Provide a model or thinkingLevel to select.");
  }

  const chatUrl = win.location?.href ?? doc.URL ?? "https://gemini.google.com/app";
  const pickerButton = await waitForModelPickerButton(doc, win, selectors, options);

  let selectedModel: string | null = getSingleLineLabel(pickerButton) || null;
  let availableModels: GeminiModelOption[] = [];
  let selectedThinkingLevel: string | null = null;
  let thinkingLevelApplied = false;
  let note: string | undefined;

  if (requestedModel) {
    const { entries: modelEntries } = await openMenuAndCollectModelOptions(
      doc,
      win,
      selectors,
      pickerButton,
      options
    );
    availableModels = modelEntries.map((entry) => entry.option);

    const match = pickBestModelEntry(requestedModel, modelEntries, requestedThinking);
    if (!match.bestEnabled) {
      await closeActiveMenu(doc, win, selectors, pickerButton);
      const reason = match.matchedDisabled
        ? `Model "${match.matchedDisabled.option.title}" is disabled on this account.`
        : `Model "${requestedModel}" was not found in the Gemini model menu.`;
      throw makeError("MODEL_NOT_FOUND", reason, { availableModels });
    }

    await clickMenuOptionAndClose(
      doc,
      win,
      selectors,
      match.bestEnabled.element,
      pickerButton,
      options
    );

    selectedModel =
      match.bestEnabled.option.title || getSingleLineLabel(pickerButton) || null;
    availableModels = availableModels.map((m) => ({ ...m, selected: m.title === selectedModel }));
  }

  if (requestedThinking) {
    const deepThinkButton = findDeepThinkToggle(doc, win, selectors, pickerButton);
    const thinkingButton = findThinkingLevelButton(
      doc,
      win,
      selectors,
      pickerButton,
      deepThinkButton
    );
    const inlineEls = findInlineThinkingOptionElements(doc, win, selectors, thinkingButton);

    if (inlineEls.length > 0) {
      const inlineEntries = parseThinkingLevelEntries(inlineEls);
      const match = pickThinkingEntry(requestedThinking, inlineEntries);
      if (!match.bestEnabled) {
        const availableThinkingLevels = inlineEntries.map((e) => e.option);
        const reason = match.matchedDisabled
          ? `Thinking level "${match.matchedDisabled.option.label}" is disabled.`
          : `Thinking level "${requestedThinking}" was not found.`;
        throw makeError("MODEL_NOT_FOUND", reason, { availableThinkingLevels });
      }
      if (!match.bestEnabled.option.selected) {
        (match.bestEnabled.element as HTMLElement).click();
      }
      selectedThinkingLevel = match.bestEnabled.option.label;
      thinkingLevelApplied = true;
      return {
        chatUrl,
        selectedModel,
        selectedThinkingLevel,
        thinkingLevelApplied,
        availableModels,
        availableThinkingLevels: inlineEntries.map((e) => e.option)
      };
    }

    if (thinkingButton) {
      (thinkingButton as HTMLElement).click();
      const panel = await waitForDomPredicate(
        doc,
        win,
        () => findVisibleMenuPanel(doc, win, selectors),
        options?.menuWaitTimeoutMs ?? 1_500,
        options?.signal
      );
      if (!panel) {
        throw makeError(
          "SELECTOR_NOT_FOUND",
          "Thinking level menu did not open after clicking the thinking control."
        );
      }

      const dropdownEntries = collectThinkingDropdownOptions(panel, win, selectors);
      const match = pickThinkingEntry(requestedThinking, dropdownEntries);
      if (!match.bestEnabled) {
        await closeActiveMenu(doc, win, selectors, thinkingButton);
        const availableThinkingLevels = dropdownEntries.map((e) => e.option);
        const reason = match.matchedDisabled
          ? `Thinking level "${match.matchedDisabled.option.label}" is disabled.`
          : `Thinking level "${requestedThinking}" was not found.`;
        throw makeError("MODEL_NOT_FOUND", reason, { availableThinkingLevels });
      }

      await clickMenuOptionAndClose(
        doc,
        win,
        selectors,
        match.bestEnabled.element,
        thinkingButton,
        options
      );

      selectedThinkingLevel = match.bestEnabled.option.label;
      thinkingLevelApplied = true;
      return {
        chatUrl,
        selectedModel,
        selectedThinkingLevel,
        thinkingLevelApplied,
        availableModels,
        availableThinkingLevels: dropdownEntries.map((e) => e.option)
      };
    }

    if (deepThinkButton) {
      const targetNorm = normalizeThinkingLevel(requestedThinking);
      const isPressed = deepThinkButton.getAttribute("aria-pressed") === "true";
      const label = getSingleLineLabel(deepThinkButton) || "Deep Think";

      if (targetNorm === "xhigh") {
        if (!isPressed) {
          (deepThinkButton as HTMLElement).click();
        }
        selectedThinkingLevel = label;
        thinkingLevelApplied = true;
        return {
          chatUrl,
          selectedModel,
          selectedThinkingLevel,
          thinkingLevelApplied,
          availableModels,
          availableThinkingLevels: [
            { label, normalized: "xhigh", selected: true, disabled: false }
          ]
        };
      }

      if (targetNorm === "off" || targetNorm === "minimal" || targetNorm === "low") {
        if (isPressed) {
          (deepThinkButton as HTMLElement).click();
        }
        selectedThinkingLevel = "off";
        thinkingLevelApplied = true;
        return {
          chatUrl,
          selectedModel,
          selectedThinkingLevel,
          thinkingLevelApplied,
          availableModels,
          availableThinkingLevels: [
            { label, normalized: "xhigh", selected: false, disabled: false }
          ]
        };
      }
    }

    // Thinking-level section inside the mode menu (Gemini Web layout from late 2026).
    const embedded = await trySelectEmbeddedThinking(doc, win, selectors, requestedThinking, options);
    if (embedded) {
      return {
        chatUrl,
        selectedModel,
        selectedThinkingLevel: embedded.label,
        thinkingLevelApplied: true,
        availableModels,
        availableThinkingLevels: embedded.available,
        ...(embedded.note ? { note: embedded.note } : {})
      };
    }

    // Integrated mode-menu fallback when no dedicated thinking control is present.
    if (!requestedModel) {
      const { entries: freshEntries } = await openMenuAndCollectModelOptions(
        doc,
        win,
        selectors,
        pickerButton,
        options
      );
      availableModels = freshEntries.map((e) => e.option);
      const mapped = pickIntegratedModelQueryForThinking(requestedThinking, freshEntries);
      if (!mapped) {
        await closeActiveMenu(doc, win, selectors, pickerButton);
        throw makeError(
          "MODEL_NOT_FOUND",
          `No integrated Gemini mode matches thinking level "${requestedThinking}".`,
          { availableModels }
        );
      }

      await clickMenuOptionAndClose(
        doc,
        win,
        selectors,
        mapped.element,
        pickerButton,
        options
      );

      selectedModel = mapped.option.title;
      availableModels = availableModels.map((m) => ({ ...m, selected: m.title === selectedModel }));

      // Check whether the newly selected mode exposes an embedded thinking-level section.
      const embeddedAfterSwitch = await trySelectEmbeddedThinking(
        doc,
        win,
        selectors,
        requestedThinking,
        options
      );
      if (embeddedAfterSwitch) {
        return {
          chatUrl,
          selectedModel,
          selectedThinkingLevel: embeddedAfterSwitch.label,
          thinkingLevelApplied: true,
          availableModels,
          availableThinkingLevels: embeddedAfterSwitch.available,
          note:
            embeddedAfterSwitch.note ??
            `Switched to Gemini mode "${selectedModel}" and selected thinking level "${embeddedAfterSwitch.label}".`
        };
      }

      selectedThinkingLevel = mapped.option.title;
      thinkingLevelApplied = true;
      note = `Mapped thinking level "${requestedThinking}" to integrated Gemini mode "${mapped.option.title}".`;
      return {
        chatUrl,
        selectedModel,
        selectedThinkingLevel,
        thinkingLevelApplied,
        availableModels,
        availableThinkingLevels: [],
        note
      };
    }

    // Caller supplied both model and thinkingLevel, and Gemini Web has no separate control.
    const reqNorm = normalizeThinkingLevel(requestedThinking);
    const modelNorm = selectedModel ? normalizeThinkingLevel(selectedModel) : null;
    if (reqNorm && modelNorm && reqNorm === modelNorm) {
      selectedThinkingLevel = selectedModel;
      thinkingLevelApplied = true;
    } else {
      selectedThinkingLevel = null;
      thinkingLevelApplied = false;
      note =
        "This Gemini Web page exposes no separate thinking-level control for the selected model.";
    }
  }

  return {
    chatUrl,
    selectedModel,
    selectedThinkingLevel,
    thinkingLevelApplied,
    availableModels,
    availableThinkingLevels: [],
    ...(note ? { note } : {})
  };
}
