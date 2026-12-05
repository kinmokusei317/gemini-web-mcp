import type {
  AskPayload,
  BridgeError,
  CommandMessage,
  ExtensionToHubMessage,
  GeminiTabInfo,
  HubToExtensionMessage,
  InspectDomPayload,
  ListModelsPayload,
  NewChatPayload,
  ReadChatPayload,
  SelectModelPayload,
  SelectorConfig,
  StopPayload,
  TaskStartPayload,
  TaskStatusPayload,
  TaskResultPayload
} from "@gemini-web-mcp/protocol";
import { geminiTaskRefMatchesUrl, parseGeminiTaskRef } from "@gemini-web-mcp/protocol";
import type {
  AskContentData,
  ConnectionState,
  ContentProgressEvent,
  ContentRequest,
  ContentResponse,
  InspectDomContentData,
  ListModelsContentData,
  NewChatClickContentData,
  PopupRequest,
  PopupResponse,
  PopupState,
  ReadChatContentData,
  SelectModelContentData,
  StopContentData,
  TaskResultContentData,
  TaskStartContentData,
  TaskStatusContentData
} from "./types.js";

const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:43123/ws";
const GEMINI_APP_URL = "https://gemini.google.com/app";
const GEMINI_MATCH_PATTERN = "https://gemini.google.com/*";
const KEEPALIVE_ALARM = "gemini-web-mcp-keepalive";
const MAX_LOGS = 40;

interface StoredSettings {
  bridgeUrl?: string;
  token?: string;
  clientId?: string;
  selectorOverrides?: Partial<SelectorConfig>;
}

let ws: WebSocket | null = null;
let connectionState: ConnectionState = "disconnected";
let statusMessage = "Not connected.";
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let keepaliveInterval: ReturnType<typeof setInterval> | null = null;
let replacedByPeer = false;
let cachedTabs: GeminiTabInfo[] = [];
const activityLogs: string[] = [];
const activeCommands = new Map<string, { tabId: number }>();
const cancelledRequests = new Set<string>();

function addLog(line: string): void {
  const stamped = `${new Date().toLocaleTimeString("en-GB", { hour12: false })} ${line}`;
  activityLogs.push(stamped);
  if (activityLogs.length > MAX_LOGS) {
    activityLogs.splice(0, activityLogs.length - MAX_LOGS);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendToHub(message: ExtensionToHubMessage): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(message));
  }
}

async function loadSettings(): Promise<{
  bridgeUrl: string;
  token: string;
  clientId: string;
  selectorOverrides?: Partial<SelectorConfig>;
}> {
  const stored = (await chrome.storage.local.get([
    "bridgeUrl",
    "token",
    "clientId",
    "selectorOverrides"
  ])) as StoredSettings;

  let bridgeUrl = stored.bridgeUrl?.trim() || DEFAULT_BRIDGE_URL;
  let token = stored.token?.trim() || "";
  let clientId = stored.clientId?.trim() || "";

  if (!clientId) {
    clientId = crypto.randomUUID();
    await chrome.storage.local.set({ clientId });
  }

  if (!token) {
    try {
      const configUrl = chrome.runtime.getURL("local-config.json");
      const resp = await fetch(configUrl);
      if (resp.ok) {
        const parsed = (await resp.json()) as { bridgeUrl?: string; token?: string };
        if (parsed.token && parsed.token.trim().length > 0) {
          token = parsed.token.trim();
          if (!stored.bridgeUrl && parsed.bridgeUrl) {
            bridgeUrl = parsed.bridgeUrl.trim();
          }
          await chrome.storage.local.set({ bridgeUrl, token });
          addLog("Loaded auth token from local-config.json.");
        }
      }
    } catch {
      // Ignore missing local-config.json when user configures token manually.
    }
  }

  return {
    bridgeUrl,
    token,
    clientId,
    selectorOverrides: stored.selectorOverrides
  };
}

async function listGeminiTabs(): Promise<GeminiTabInfo[]> {
  const tabs = await chrome.tabs.query({ url: GEMINI_MATCH_PATTERN });
  const mapped: GeminiTabInfo[] = tabs
    .filter((tab): tab is chrome.tabs.Tab & { id: number } => typeof tab.id === "number")
    .map((tab) => ({
      tabId: tab.id,
      url: tab.url ?? GEMINI_APP_URL,
      title: tab.title ?? "Gemini",
      active: Boolean(tab.active),
      discarded: Boolean(tab.discarded),
      status: tab.status
    }));
  cachedTabs = mapped;
  return mapped;
}

async function waitForTabReady(
  tabId: number,
  options?: { expectUrl?: string; timeoutMs?: number }
): Promise<chrome.tabs.Tab> {
  const timeoutMs = options?.timeoutMs ?? 25_000;
  const expectUrl = options?.expectUrl;
  const startedAt = Date.now();

  // After chrome.tabs.update(), the tab can still report the old URL with status "complete".
  // Accept the tab only when it shows the expected page, or after a short grace period
  // for pages that redirect to another path.
  const isReady = (tab: chrome.tabs.Tab): boolean => {
    if (tab.status !== "complete" || !tab.url?.startsWith("https://gemini.google.com")) {
      return false;
    }
    if (!expectUrl) {
      return true;
    }
    if (tab.pendingUrl) {
      return false;
    }
    return sameGeminiPage(tab.url, expectUrl) || Date.now() - startedAt > 4_000;
  };

  const existing = await chrome.tabs.get(tabId);
  if (existing.url?.startsWith("https://accounts.google.com")) {
    throw {
      code: "AUTH_REQUIRED",
      message: "Google sign-in page opened. Sign in to Gemini in your browser."
    } satisfies BridgeError;
  }
  if (isReady(existing)) {
    return existing;
  }

  return new Promise<chrome.tabs.Tab>((resolve, reject) => {
    let settled = false;

    const cleanup = (): void => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
      clearInterval(poll);
    };

    const fail = (err: BridgeError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const done = (tab: chrome.tabs.Tab): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(tab);
    };

    const check = (tab: chrome.tabs.Tab): void => {
      if (tab.url?.startsWith("https://accounts.google.com")) {
        fail({
          code: "AUTH_REQUIRED",
          message: "Google sign-in page opened. Sign in to Gemini in your browser."
        });
        return;
      }
      if (isReady(tab)) {
        done(tab);
      }
    };

    const onUpdated = (
      updatedTabId: number,
      _changeInfo: chrome.tabs.OnUpdatedInfo,
      tab: chrome.tabs.Tab
    ): void => {
      if (updatedTabId === tabId) {
        check(tab);
      }
    };

    const onRemoved = (removedTabId: number): void => {
      if (removedTabId === tabId) {
        fail({
          code: "TAB_ERROR",
          message: "The target Gemini tab was closed before it finished loading."
        });
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    // Poll as well: onUpdated does not fire again when the tab is already complete.
    const poll = setInterval(() => {
      void chrome.tabs
        .get(tabId)
        .then(check)
        .catch(() => {});
    }, 500);

    const timer = setTimeout(() => {
      fail({
        code: "TIMEOUT",
        message: "Timed out waiting for the Gemini tab to finish loading."
      });
    }, timeoutMs);
  });
}

async function ensureContentScript(tabId: number): Promise<void> {
  try {
    const pingResp = (await chrome.tabs.sendMessage(tabId, {
      type: "PING"
    } satisfies ContentRequest)) as ContentResponse | undefined;
    if (pingResp?.ok) {
      return;
    }
  } catch {
    // Inject content script below when the existing tab predates extension startup.
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"]
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw {
      code: "TAB_ERROR",
      message: `Failed to inject Gemini content script: ${msg}`
    } satisfies BridgeError;
  }

  await sleep(100);
  try {
    const retryResp = (await chrome.tabs.sendMessage(tabId, {
      type: "PING"
    } satisfies ContentRequest)) as ContentResponse | undefined;
    if (retryResp?.ok) {
      return;
    }
  } catch {
    // Fall through to error.
  }

  throw {
    code: "TAB_ERROR",
    message: "The Gemini content script did not respond after injection."
  } satisfies BridgeError;
}

async function sendTabCommand<T>(tabId: number, request: ContentRequest): Promise<T> {
  await ensureContentScript(tabId);
  const response = (await chrome.tabs.sendMessage(tabId, request)) as ContentResponse<T> | undefined;
  if (!response) {
    throw {
      code: "TAB_ERROR",
      message: "Received an empty response from the Gemini content script."
    } satisfies BridgeError;
  }
  if (!response.ok) {
    throw response.error;
  }
  return response.data;
}

/**
 * Dispatch a mutating task-start message exactly once after the script has been
 * verified. Transport failure is ambiguous because Chrome cannot prove whether
 * the receiver observed the message before the message channel rejected.
 */
async function sendTaskStartCommandOnce<T>(tabId: number, request: ContentRequest): Promise<T> {
  let response: ContentResponse<T> | undefined;
  try {
    response = (await chrome.tabs.sendMessage(tabId, request)) as ContentResponse<T> | undefined;
  } catch (err) {
    throw {
      code: "TASK_AMBIGUOUS",
      message:
        "The single Task start message outcome is uncertain after dispatch. The task was not retried automatically; inspect the controlled tab and Gemini sidebar before any manual retry.",
      details: {
        manualCheck:
          "Check whether a new task thread was created in the controlled tab or Gemini sidebar. If none exists, manually confirm Task mode before retrying.",
        transportError: err instanceof Error ? err.message : String(err)
      }
    } satisfies BridgeError;
  }
  if (!response) {
    throw {
      code: "TASK_AMBIGUOUS",
      message:
        "The single Task start message produced an empty response. The task was not retried automatically; inspect the controlled tab and Gemini sidebar before any manual retry.",
      details: {
        manualCheck:
          "Check whether a new task thread was created in the controlled tab or Gemini sidebar. If none exists, manually confirm Task mode before retrying."
      }
    } satisfies BridgeError;
  }
  if (!response.ok) {
    throw response.error;
  }
  return response.data;
}

function parseUrl(url: string | undefined): URL | null {
  if (!url) {
    return null;
  }
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Return the Google account path prefix of a Gemini URL, for example "/u/1".
 * Return an empty string for the default account.
 */
export function accountPrefix(url: string | undefined): string {
  const parsed = parseUrl(url);
  const match = parsed ? /^\/u\/(\d+)(?=\/|$)/.exec(parsed.pathname) : null;
  return match ? `/u/${match[1]}` : "";
}

/**
 * Return the empty-chat URL for the same Google account as the reference URL.
 */
export function geminiAppUrlFor(referenceUrl: string | undefined): string {
  return `https://gemini.google.com${accountPrefix(referenceUrl)}/app`;
}

/**
 * Return the conversation ID from a Gemini chat URL such as /u/1/app/3852ab10cebdd0c5.
 */
export function chatIdFromUrl(url: string | undefined): string | null {
  const parsed = parseUrl(url);
  if (!parsed || parsed.hostname !== "gemini.google.com") {
    return null;
  }
  const match = /\/app\/([^/?#]+)/.exec(parsed.pathname);
  return match?.[1] ?? null;
}

/**
 * Compare two Gemini URLs by account and path. Ignore the query string and the hash.
 */
export function sameGeminiPage(a: string | undefined, b: string | undefined): boolean {
  const pa = parseUrl(a);
  const pb = parseUrl(b);
  if (!pa || !pb) {
    return false;
  }
  const strip = (pathname: string): string => pathname.replace(/\/+$/, "");
  return pa.hostname === pb.hostname && strip(pa.pathname) === strip(pb.pathname);
}

function isGeminiBaseAppUrl(url: string | undefined): boolean {
  const parsed = parseUrl(url);
  if (!parsed) {
    return false;
  }
  return parsed.hostname === "gemini.google.com" && /^(\/u\/\d+)?\/(app\/?)?$/.test(parsed.pathname);
}

async function createFreshTaskTab(
  focusTab?: boolean
): Promise<chrome.tabs.Tab & { id: number; accountPath: string; targetUrl: string }> {
  const allGeminiTabs = await chrome.tabs.query({ url: GEMINI_MATCH_PATTERN });
  const activeMatch =
    allGeminiTabs.find((t) => t.active && t.highlighted) ??
    allGeminiTabs.find((t) => t.active) ??
    allGeminiTabs[0];
  const accountPath = accountPrefix(activeMatch?.url);
  const targetUrl = geminiAppUrlFor(activeMatch?.url);
  const created = await chrome.tabs.create({
    url: targetUrl,
    active: Boolean(focusTab)
  });
  if (typeof created.id !== "number") {
    throw {
      code: "TAB_ERROR",
      message: "Could not create a controlled Gemini task tab."
    } satisfies BridgeError;
  }
  const ready = await waitForTabReady(created.id);
  if (typeof ready.id !== "number") {
    throw {
      code: "TAB_ERROR",
      message: "Controlled Gemini task tab has no valid numeric ID."
    } satisfies BridgeError;
  }
  if (accountPrefix(ready.url) !== accountPath) {
    throw {
      code: "TASK_REF_INVALID",
      message: "The controlled task tab did not stay in the selected Gemini browser account. No task was submitted.",
      details: { expectedAccountPath: accountPath, actualUrl: ready.url ?? "" }
    } satisfies BridgeError;
  }
  return { ...ready, id: ready.id, accountPath, targetUrl };
}

async function resolveTaskReferenceTab(options: {
  taskRef: string;
  tabId?: number;
  openMissingTab?: boolean;
}): Promise<chrome.tabs.Tab & { id: number }> {
  const parsed = parseGeminiTaskRef(options.taskRef);
  if (!parsed) {
    throw {
      code: "TASK_REF_INVALID",
      message:
        "Task reference must be an exact HTTPS Gemini thread URL such as https://gemini.google.com/u/1/app/<thread-id>."
    } satisfies BridgeError;
  }

  let tab: chrome.tabs.Tab | undefined;
  if (options.tabId !== undefined) {
    try {
      tab = await chrome.tabs.get(options.tabId);
    } catch {
      throw {
        code: "TAB_ERROR",
        message: `Browser tab ${options.tabId} was not found.`
      } satisfies BridgeError;
    }
    if (typeof tab.id !== "number") {
      throw {
        code: "TAB_ERROR",
        message: "Requested task tab has no valid numeric ID."
      } satisfies BridgeError;
    }
    const requestedTabId = tab.id;
    if (tab.status === "loading") {
      tab = await waitForTabReady(requestedTabId);
    }
    const actualUrl = tab.pendingUrl ?? tab.url;
    if (!geminiTaskRefMatchesUrl(parsed.canonicalUrl, actualUrl)) {
      throw {
        code: "TASK_REF_INVALID",
        message: "The requested tab does not contain the exact task thread and account from taskRef.",
        details: { expected: parsed.canonicalUrl, actual: actualUrl ?? "" }
      } satisfies BridgeError;
    }
    return { ...tab, id: requestedTabId };
  }

  const allGeminiTabs = await chrome.tabs.query({ url: GEMINI_MATCH_PATTERN });
  const exactMatches = allGeminiTabs.filter((candidate) =>
    geminiTaskRefMatchesUrl(parsed.canonicalUrl, candidate.pendingUrl ?? candidate.url)
  );
  tab =
    exactMatches.find((candidate) => candidate.active && candidate.highlighted) ??
    exactMatches.find((candidate) => candidate.active) ??
    exactMatches[0];

  if (!tab) {
    if (options.openMissingTab === false) {
      throw {
        code: "TAB_ERROR",
        message: "No open tab contains the exact task thread. Open it in Gemini or pass its tabId."
      } satisfies BridgeError;
    }
    tab = await chrome.tabs.create({ url: parsed.canonicalUrl, active: false });
  }

  if (typeof tab.id !== "number") {
    throw {
      code: "TAB_ERROR",
      message: "Resolved task tab has no valid numeric ID."
    } satisfies BridgeError;
  }
  const resolvedTabId = tab.id;
  if (tab.status === "loading") {
    tab = await waitForTabReady(resolvedTabId);
  }
  const finalUrl = tab.pendingUrl ?? tab.url;
  if (!geminiTaskRefMatchesUrl(parsed.canonicalUrl, finalUrl)) {
    throw {
      code: "TASK_REF_INVALID",
      message:
        "Gemini did not open the exact requested task thread and account. The ref was not treated as valid.",
      details: { expected: parsed.canonicalUrl, actual: finalUrl ?? "" }
    } satisfies BridgeError;
  }
  return { ...tab, id: resolvedTabId };
}

async function navigateTab(
  tabId: number,
  url: string,
  isCancelled?: () => boolean
): Promise<chrome.tabs.Tab> {
  if (isCancelled?.()) {
    throw {
      code: "CANCELLED",
      message: "Request cancelled before navigation."
    } satisfies BridgeError;
  }

  try {
    await chrome.tabs.update(tabId, { url });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/navigation rejected|cannot be edited right now/i.test(msg)) {
      throw err;
    }
    await sleep(300);
    if (isCancelled?.()) {
      throw {
        code: "CANCELLED",
        message: "Request cancelled before navigation."
      } satisfies BridgeError;
    }
    const latest = await chrome.tabs.get(tabId);
    if (sameGeminiPage(latest.pendingUrl ?? latest.url, url)) {
      return waitForTabReady(tabId, { expectUrl: url });
    }
    await chrome.tabs.update(tabId, { url });
  }

  return waitForTabReady(tabId, { expectUrl: url });
}

async function resolveTargetTab(options: {
  tabId?: number;
  chatUrl?: string;
  newChat?: boolean;
  openNewTab?: boolean;
  focusTab?: boolean;
  selectorOverrides?: Partial<SelectorConfig>;
  isCancelled?: () => boolean;
}): Promise<chrome.tabs.Tab & { id: number }> {
  let tab: chrome.tabs.Tab;
  let created = false;

  const allGeminiTabs = await chrome.tabs.query({ url: GEMINI_MATCH_PATTERN });
  const activeMatch =
    allGeminiTabs.find((t) => t.active && t.highlighted) ??
    allGeminiTabs.find((t) => t.active) ??
    allGeminiTabs[0];
  // Keep the Google account of the open Gemini tab. A plain /app URL opens the default account.
  const targetUrl = options.chatUrl ?? geminiAppUrlFor(activeMatch?.url);

  if (options.tabId !== undefined) {
    try {
      tab = await chrome.tabs.get(options.tabId);
    } catch {
      throw {
        code: "TAB_ERROR",
        message: `Browser tab ${options.tabId} was not found.`
      } satisfies BridgeError;
    }
  } else if (options.openNewTab) {
    tab = await chrome.tabs.create({
      url: targetUrl,
      active: Boolean(options.focusTab)
    });
    created = true;
  } else {
    let exactMatch: chrome.tabs.Tab | undefined;
    if (options.chatUrl) {
      const wantedId = chatIdFromUrl(options.chatUrl);
      exactMatch =
        allGeminiTabs.find((t) => sameGeminiPage(t.url, options.chatUrl)) ??
        (wantedId ? allGeminiTabs.find((t) => chatIdFromUrl(t.url) === wantedId) : undefined);
    }
    const chosen = exactMatch ?? activeMatch;

    if (chosen) {
      tab = chosen;
    } else {
      tab = await chrome.tabs.create({
        url: targetUrl,
        active: Boolean(options.focusTab)
      });
      created = true;
    }
  }

  if (typeof tab.id !== "number") {
    throw {
      code: "TAB_ERROR",
      message: "Resolved Gemini tab has no valid numeric ID."
    } satisfies BridgeError;
  }

  const tabId = tab.id;

  if (options.focusTab) {
    await chrome.tabs.update(tabId, { active: true });
    if (typeof tab.windowId === "number") {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
  }

  if (tab.discarded) {
    await chrome.tabs.reload(tabId);
    tab = await waitForTabReady(tabId);
  } else if (created || tab.status === "loading") {
    tab = await waitForTabReady(tabId);
  }

  if (options.isCancelled?.()) {
    throw {
      code: "CANCELLED",
      message: "Request cancelled before execution."
    } satisfies BridgeError;
  }

  const sameChat =
    options.chatUrl !== undefined &&
    (sameGeminiPage(tab.url, options.chatUrl) ||
      (chatIdFromUrl(options.chatUrl) !== null && chatIdFromUrl(tab.url) === chatIdFromUrl(options.chatUrl)));

  if (options.chatUrl && !sameChat) {
    tab = await navigateTab(tabId, options.chatUrl, options.isCancelled);
  } else if (options.newChat && !created) {
    let ready = false;
    if (tab.url?.startsWith("https://gemini.google.com")) {
      try {
        const res = await sendTabCommand<NewChatClickContentData>(tabId, {
          type: "NEW_CHAT_CLICK",
          selectorOverrides: options.selectorOverrides
        });
        ready = res.ready;
      } catch {
        ready = false;
      }
    }
    if (options.isCancelled?.()) {
      throw {
        code: "CANCELLED",
        message: "Request cancelled before execution."
      } satisfies BridgeError;
    }
    if (!ready) {
      const appUrl = geminiAppUrlFor(tab.url);
      tab = await navigateTab(tabId, appUrl, options.isCancelled);
    } else {
      tab = await chrome.tabs.get(tabId);
    }
  }

  return { ...tab, id: tabId };
}

async function handleHubCommand(msg: CommandMessage): Promise<void> {
  const settings = await loadSettings();
  const selectorOverrides = settings.selectorOverrides;

  try {
    switch (msg.action) {
      case "list_tabs": {
        const tabs = await listGeminiTabs();
        sendToHub({ type: "command_result", requestId: msg.requestId, ok: true, result: { tabs } });
        return;
      }

      case "task_start": {
        const payload = msg.payload as TaskStartPayload;
        if (!payload.prompt?.trim()) {
          throw {
            code: "INTERNAL_ERROR",
            message: "Task prompt text must not be empty."
          } satisfies BridgeError;
        }
        if (cancelledRequests.has(msg.requestId)) {
          cancelledRequests.delete(msg.requestId);
          throw {
            code: "CANCELLED",
            message: "Request cancelled before execution."
          } satisfies BridgeError;
        }
        sendToHub({
          type: "command_progress",
          requestId: msg.requestId,
          stage: "navigating",
          ts: Date.now()
        });
        const tab = await createFreshTaskTab(payload.focusTab);
        const expectedAccountPath = tab.accountPath;
        await ensureContentScript(tab.id);
        if (cancelledRequests.has(msg.requestId)) {
          cancelledRequests.delete(msg.requestId);
          throw {
            code: "CANCELLED",
            message: "Request cancelled before task execution."
          } satisfies BridgeError;
        }
        const readyTab = await chrome.tabs.get(tab.id);
        const readyUrl = readyTab.pendingUrl ?? readyTab.url;
        if (
          accountPrefix(readyUrl) !== expectedAccountPath ||
          !sameGeminiPage(readyUrl, tab.targetUrl)
        ) {
          throw {
            code: "TASK_REF_INVALID",
            message:
              "The controlled tab navigated away from the originally selected Gemini account home before task execution. No task was submitted.",
            details: { expected: tab.targetUrl, actual: readyUrl ?? "" }
          } satisfies BridgeError;
        }
        activeCommands.set(msg.requestId, { tabId: tab.id });
        try {
          const data = await sendTaskStartCommandOnce<TaskStartContentData>(tab.id, {
            type: "TASK_START",
            requestId: msg.requestId,
            prompt: payload.prompt,
            timeoutMs: payload.timeoutMs,
            selectorOverrides
          });
          if (data.taskRef) {
            const parsedRef = parseGeminiTaskRef(data.taskRef);
            if (!parsedRef) {
              throw {
                code: "INTERNAL_ERROR",
                message: "Content script returned an invalid Gemini task reference.",
                details: { taskRef: data.taskRef }
              } satisfies BridgeError;
            }
            if (parsedRef.accountPath !== expectedAccountPath) {
              throw {
                code: "TASK_REF_INVALID",
                message: "The assigned task thread does not belong to the controlled browser account scope.",
                details: {
                  expectedAccountPath,
                  actualAccountPath: parsedRef.accountPath,
                  taskRef: parsedRef.canonicalUrl
                }
              } satisfies BridgeError;
            }
          }
          if (data.submission === "acknowledged" && !data.taskRef) {
            throw {
              code: "INTERNAL_ERROR",
              message: "Task submission was acknowledged without a validated thread reference."
            } satisfies BridgeError;
          }
          addLog(`Task start in tab ${tab.id}: submission=${data.submission} state=${data.state}.`);
          sendToHub({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              ...data,
              tabId: tab.id
            }
          });
        } finally {
          activeCommands.delete(msg.requestId);
          cancelledRequests.delete(msg.requestId);
        }
        return;
      }

      case "task_status":
      case "task_result": {
        const payload = msg.payload as TaskStatusPayload | TaskResultPayload;
        const tab = await resolveTaskReferenceTab({
          taskRef: payload.taskRef,
          ...(payload.tabId !== undefined ? { tabId: payload.tabId } : {}),
          openMissingTab: payload.openMissingTab
        });
        if (msg.action === "task_status") {
          const data = await sendTabCommand<TaskStatusContentData>(tab.id, {
            type: "TASK_STATUS",
            taskRef: payload.taskRef,
            timeoutMs: payload.timeoutMs,
            selectorOverrides
          });
          sendToHub({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              ...data,
              tabId: tab.id
            }
          });
        } else {
          const data = await sendTabCommand<TaskResultContentData>(tab.id, {
            type: "TASK_RESULT",
            taskRef: payload.taskRef,
            timeoutMs: payload.timeoutMs,
            selectorOverrides
          });
          sendToHub({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              ...data,
              tabId: tab.id
            }
          });
        }
        return;
      }

      case "new_chat": {
        const payload = msg.payload as NewChatPayload;
        const tab = await resolveTargetTab({
          tabId: payload.tabId,
          newChat: true,
          openNewTab: payload.openNewTab,
          focusTab: payload.focusTab,
          selectorOverrides
        });
        await ensureContentScript(tab.id);
        let selectionFields: Record<string, unknown> = {};
        if (payload.model?.trim() || payload.thinkingLevel?.trim()) {
          const selection = await sendTabCommand<SelectModelContentData>(tab.id, {
            type: "SELECT_MODEL",
            model: payload.model,
            thinkingLevel: payload.thinkingLevel,
            selectorOverrides
          });
          selectionFields = {
            ...(selection.selectedModel ? { selectedModel: selection.selectedModel } : {}),
            ...(selection.selectedThinkingLevel
              ? { selectedThinkingLevel: selection.selectedThinkingLevel }
              : {}),
            thinkingLevelApplied: selection.thinkingLevelApplied,
            ...(selection.note ? { modelNote: selection.note } : {})
          };
        }
        const latestTab = await chrome.tabs.get(tab.id);
        addLog(`Opened new Gemini chat in tab ${tab.id}.`);
        sendToHub({
          type: "command_result",
          requestId: msg.requestId,
          ok: true,
          result: {
            chatUrl: latestTab.url ?? GEMINI_APP_URL,
            tabId: tab.id,
            ...selectionFields
          }
        });
        return;
      }

      case "ask": {
        const payload = msg.payload as AskPayload;
        if (payload.newChat && payload.chatUrl) {
          throw {
            code: "INTERNAL_ERROR",
            message: "Do not pass both newChat=true and chatUrl."
          } satisfies BridgeError;
        }
        const commandStartedAt = Date.now();
        if (cancelledRequests.has(msg.requestId)) {
          cancelledRequests.delete(msg.requestId);
          throw {
            code: "CANCELLED",
            message: "Request cancelled before execution."
          } satisfies BridgeError;
        }
        sendToHub({
          type: "command_progress",
          requestId: msg.requestId,
          stage: "navigating",
          ts: Date.now()
        });
        const tab = await resolveTargetTab({
          tabId: payload.tabId,
          chatUrl: payload.chatUrl,
          newChat: payload.newChat,
          openNewTab: payload.openNewTab,
          focusTab: payload.focusTab,
          selectorOverrides,
          isCancelled: () => cancelledRequests.has(msg.requestId)
        });
        if (cancelledRequests.has(msg.requestId)) {
          cancelledRequests.delete(msg.requestId);
          throw {
            code: "CANCELLED",
            message: "Request cancelled before execution."
          } satisfies BridgeError;
        }
        activeCommands.set(msg.requestId, { tabId: tab.id });
        try {
          const elapsedMs = Date.now() - commandStartedAt;
          // Finish slightly before the hub deadline so the content script can return
          // its own error code and the partial answer.
          const remainingTimeoutMs = Math.max(5_000, (msg.timeoutMs ?? 180_000) - elapsedMs - 2_000);
          const data = await sendTabCommand<AskContentData>(tab.id, {
            type: "ASK",
            requestId: msg.requestId,
            prompt: payload.prompt,
            model: payload.model,
            thinkingLevel: payload.thinkingLevel,
            timeoutMs: remainingTimeoutMs,
            includeThoughts: payload.includeThoughts,
            selectorOverrides
          });
          addLog(`Answered prompt in tab ${tab.id} (${data.durationMs} ms).`);
          sendToHub({
            type: "command_result",
            requestId: msg.requestId,
            ok: true,
            result: {
              ...data,
              tabId: tab.id
            }
          });
        } finally {
          activeCommands.delete(msg.requestId);
          cancelledRequests.delete(msg.requestId);
        }
        return;
      }

      case "read_chat": {
        const payload = msg.payload as ReadChatPayload;
        const tab = await resolveTargetTab({
          tabId: payload.tabId,
          chatUrl: payload.chatUrl
        });
        const data = await sendTabCommand<ReadChatContentData>(tab.id, {
          type: "READ_CHAT",
          lastN: payload.lastN,
          includeThoughts: payload.includeThoughts,
          selectorOverrides
        });
        sendToHub({
          type: "command_result",
          requestId: msg.requestId,
          ok: true,
          result: {
            ...data,
            tabId: tab.id
          }
        });
        return;
      }

      case "stop": {
        const payload = msg.payload as StopPayload;
        const tab = await resolveTargetTab({
          tabId: payload.tabId,
          chatUrl: payload.chatUrl
        });
        const data = await sendTabCommand<StopContentData>(tab.id, {
          type: "STOP",
          selectorOverrides
        });
        addLog(`Stop command in tab ${tab.id}: stopped=${data.stopped}.`);
        sendToHub({
          type: "command_result",
          requestId: msg.requestId,
          ok: true,
          result: {
            ...data,
            tabId: tab.id
          }
        });
        return;
      }

      case "list_models": {
        const payload = msg.payload as ListModelsPayload;
        const tab = await resolveTargetTab({
          tabId: payload.tabId,
          chatUrl: payload.chatUrl
        });
        const data = await sendTabCommand<ListModelsContentData>(tab.id, {
          type: "LIST_MODELS",
          selectorOverrides
        });
        sendToHub({
          type: "command_result",
          requestId: msg.requestId,
          ok: true,
          result: {
            ...data,
            tabId: tab.id
          }
        });
        return;
      }

      case "select_model": {
        const payload = msg.payload as SelectModelPayload;
        const tab = await resolveTargetTab({
          tabId: payload.tabId,
          chatUrl: payload.chatUrl
        });
        const data = await sendTabCommand<SelectModelContentData>(tab.id, {
          type: "SELECT_MODEL",
          model: payload.model,
          thinkingLevel: payload.thinkingLevel,
          selectorOverrides
        });
        addLog(
          `Selected Gemini model="${data.selectedModel ?? "-"}" thinking="${data.selectedThinkingLevel ?? "-"}" in tab ${tab.id}.`
        );
        sendToHub({
          type: "command_result",
          requestId: msg.requestId,
          ok: true,
          result: {
            ...data,
            tabId: tab.id
          }
        });
        return;
      }

      case "inspect_dom": {
        const payload = msg.payload as InspectDomPayload;
        const tab = await resolveTargetTab({
          tabId: payload.tabId,
          chatUrl: payload.chatUrl
        });
        const data = await sendTabCommand<InspectDomContentData>(tab.id, {
          type: "INSPECT_DOM",
          selectorOverrides
        });
        sendToHub({
          type: "command_result",
          requestId: msg.requestId,
          ok: true,
          result: {
            ...data.inspection,
            tabId: tab.id
          }
        });
        return;
      }
    }
  } catch (err) {
    const bridgeErr: BridgeError =
      typeof err === "object" && err !== null && "code" in err && "message" in err
        ? (err as BridgeError)
        : {
            code: "INTERNAL_ERROR",
            message: err instanceof Error ? err.message : String(err)
          };
    addLog(`Command ${msg.action} failed [${bridgeErr.code}]: ${bridgeErr.message}`);
    sendToHub({
      type: "command_result",
      requestId: msg.requestId,
      ok: false,
      error: bridgeErr
    });
  }
}

function stopKeepalive(): void {
  if (keepaliveInterval !== null) {
    clearInterval(keepaliveInterval);
    keepaliveInterval = null;
  }
}

function scheduleReconnect(): void {
  if (reconnectTimer !== null) {
    return;
  }
  const delayMs = Math.min(15_000, 1000 * Math.pow(2, reconnectAttempt));
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectToHub();
  }, delayMs);
}

async function connectToHub(forceReconnect = false): Promise<void> {
  if (forceReconnect) {
    replacedByPeer = false;
  }

  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  if (forceReconnect && ws) {
    ws.close(1000, "Manual reconnect");
    ws = null;
  }

  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const settings = await loadSettings();
  if (!settings.token) {
    connectionState = "missing_token";
    statusMessage = "Auth token missing. Run setup or paste token below.";
    return;
  }

  connectionState = "connecting";
  statusMessage = `Connecting to ${settings.bridgeUrl}...`;

  let socket: WebSocket;
  try {
    socket = new WebSocket(settings.bridgeUrl);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    connectionState = "disconnected";
    statusMessage = `Invalid bridge URL: ${msg}`;
    scheduleReconnect();
    return;
  }

  ws = socket;

  socket.addEventListener("open", async () => {
    if (ws !== socket) {
      return;
    }
    const tabs = await listGeminiTabs().catch(() => []);
    sendToHub({
      type: "hello",
      token: settings.token,
      extensionVersion: chrome.runtime.getManifest().version,
      clientId: settings.clientId,
      tabs
    });

    stopKeepalive();
    keepaliveInterval = setInterval(() => {
      if (ws === socket && socket.readyState === WebSocket.OPEN) {
        sendToHub({ type: "pong", ts: Date.now() });
      }
    }, 15_000);
  });

  socket.addEventListener("message", (event) => {
    if (ws !== socket) {
      return;
    }
    let msg: HubToExtensionMessage;
    try {
      msg = JSON.parse(String(event.data)) as HubToExtensionMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case "hello_ack":
        connectionState = "connected";
        statusMessage = `Connected to hub v${msg.serverVersion}.`;
        reconnectAttempt = 0;
        addLog("Connected to local hub.");
        return;

      case "ping":
        sendToHub({ type: "pong", ts: Date.now() });
        return;

      case "command":
        void handleHubCommand(msg);
        return;

      case "cancel": {
        cancelledRequests.add(msg.requestId);
        const active = activeCommands.get(msg.requestId);
        if (active) {
          void chrome.tabs
            .sendMessage(active.tabId, {
              type: "CANCEL",
              requestId: msg.requestId
            } satisfies ContentRequest)
            .catch(() => {});
        }
        return;
      }
    }
  });

  socket.addEventListener("close", (event) => {
    if (ws !== socket) {
      return;
    }
    ws = null;
    stopKeepalive();
    if (event.code === 4001) {
      connectionState = "disconnected";
      statusMessage = "Rejected by hub: invalid auth token.";
      addLog("Hub rejected connection with invalid token.");
      return;
    }
    if (event.code === 4002) {
      replacedByPeer = true;
      connectionState = "disconnected";
      statusMessage =
        "Standby: another browser session owns the hub. Click Save & Reconnect to switch here.";
      addLog("Hub switched to another browser session. Paused auto-reconnect.");
      return;
    }
    connectionState = "disconnected";
    statusMessage = `Disconnected (code ${event.code || 1006}). Retrying soon.`;
    scheduleReconnect();
  });

  socket.addEventListener("error", () => {
    if (ws !== socket) {
      return;
    }
    connectionState = "disconnected";
    statusMessage = "Cannot reach local hub daemon.";
  });
}

async function handlePopupRequest(req: PopupRequest): Promise<PopupResponse> {
  try {
    switch (req.type) {
      case "GET_POPUP_STATE": {
        const settings = await loadSettings();
        const tabs = await listGeminiTabs();
        const data: PopupState = {
          connectionState,
          statusMessage,
          bridgeUrl: settings.bridgeUrl,
          token: settings.token,
          clientId: settings.clientId,
          tabs,
          logs: [...activityLogs]
        };
        return { ok: true, data };
      }

      case "SAVE_SETTINGS": {
        const bridgeUrl = req.bridgeUrl.trim() || DEFAULT_BRIDGE_URL;
        const token = req.token.trim();
        await chrome.storage.local.set({ bridgeUrl, token });
        reconnectAttempt = 0;
        addLog("Saved settings and reconnecting.");
        await connectToHub(true);
        return { ok: true, data: { saved: true } };
      }

      case "OPEN_GEMINI": {
        const tabs = await listGeminiTabs();
        if (tabs[0]) {
          await chrome.tabs.update(tabs[0].tabId, { active: true });
        } else {
          await chrome.tabs.create({ url: geminiAppUrlFor(undefined), active: true });
        }
        return { ok: true, data: { opened: true } };
      }

      case "INSPECT_ACTIVE_TAB": {
        const tab = await resolveTargetTab({});
        const settings = await loadSettings();
        const data = await sendTabCommand<InspectDomContentData>(tab.id, {
          type: "INSPECT_DOM",
          selectorOverrides: settings.selectorOverrides
        });
        return { ok: true, data: { ...data.inspection, tabId: tab.id } };
      }
    }
  } catch (err) {
    const message =
      typeof err === "object" && err !== null && "message" in err
        ? String((err as { message: unknown }).message)
        : String(err);
    return { ok: false, error: message };
  }
}

chrome.runtime.onMessage.addListener((rawMessage: unknown, _sender, sendResponse) => {
  if (!rawMessage || typeof rawMessage !== "object" || !("type" in rawMessage)) {
    return false;
  }

  const msg = rawMessage as ContentProgressEvent | PopupRequest;
  if (msg.type === "CONTENT_PROGRESS") {
    sendToHub({
      type: "command_progress",
      requestId: msg.requestId,
      stage: msg.stage,
      partialText: msg.partialText,
      ts: Date.now()
    });
    return false;
  }

  if (
    msg.type === "GET_POPUP_STATE" ||
    msg.type === "SAVE_SETTINGS" ||
    msg.type === "OPEN_GEMINI" ||
    msg.type === "INSPECT_ACTIVE_TAB"
  ) {
    void handlePopupRequest(msg).then(sendResponse);
    return true;
  }

  return false;
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (
    (changeInfo.status === "complete" || changeInfo.url) &&
    tab.url?.startsWith("https://gemini.google.com")
  ) {
    void listGeminiTabs().then((tabs) => {
      sendToHub({ type: "tabs_update", tabs });
    });
  }
});

chrome.tabs.onRemoved.addListener(() => {
  void listGeminiTabs().then((tabs) => {
    sendToHub({ type: "tabs_update", tabs });
  });
});

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (!replacedByPeer) {
        void connectToHub();
      }
    } else {
      sendToHub({ type: "pong", ts: Date.now() });
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  replacedByPeer = false;
  void connectToHub();
});

chrome.runtime.onStartup.addListener(() => {
  replacedByPeer = false;
  void connectToHub();
});

void connectToHub();
