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
  StopPayload
} from "@agy-gemini-web/protocol";
import type {
  AskContentData,
  ConnectionState,
  ContentProgressEvent,
  ContentRequest,
  ContentResponse,
  InspectDomContentData,
  ListModelsContentData,
  PopupRequest,
  PopupResponse,
  PopupState,
  ReadChatContentData,
  SelectModelContentData,
  StopContentData
} from "./types.js";

const DEFAULT_BRIDGE_URL = "ws://127.0.0.1:43123/ws";
const GEMINI_APP_URL = "https://gemini.google.com/app";
const GEMINI_MATCH_PATTERN = "https://gemini.google.com/*";
const KEEPALIVE_ALARM = "agy-gemini-keepalive";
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
let cachedTabs: GeminiTabInfo[] = [];
const activityLogs: string[] = [];
const activeCommands = new Map<string, { tabId: number }>();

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

async function waitForTabReady(tabId: number, timeoutMs = 25_000): Promise<chrome.tabs.Tab> {
  const existing = await chrome.tabs.get(tabId);
  if (existing.url?.startsWith("https://accounts.google.com")) {
    throw {
      code: "AUTH_REQUIRED",
      message: "Google sign-in page opened. Sign in to Gemini in your browser."
    } satisfies BridgeError;
  }
  if (existing.status === "complete" && existing.url?.startsWith("https://gemini.google.com")) {
    return existing;
  }

  return new Promise<chrome.tabs.Tab>((resolve, reject) => {
    let settled = false;

    const cleanup = (): void => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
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

    const onUpdated = (
      updatedTabId: number,
      _changeInfo: chrome.tabs.OnUpdatedInfo,
      tab: chrome.tabs.Tab
    ): void => {
      if (updatedTabId !== tabId) {
        return;
      }
      if (tab.url?.startsWith("https://accounts.google.com")) {
        fail({
          code: "AUTH_REQUIRED",
          message: "Google sign-in page opened. Sign in to Gemini in your browser."
        });
        return;
      }
      if (tab.status === "complete") {
        done(tab);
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

function isGeminiBaseAppUrl(url: string | undefined): boolean {
  if (!url) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.hostname === "gemini.google.com" && (parsed.pathname === "/app" || parsed.pathname === "/");
  } catch {
    return false;
  }
}

async function resolveTargetTab(options: {
  tabId?: number;
  chatUrl?: string;
  newChat?: boolean;
  openNewTab?: boolean;
  focusTab?: boolean;
  selectorOverrides?: Partial<SelectorConfig>;
}): Promise<chrome.tabs.Tab & { id: number }> {
  let tab: chrome.tabs.Tab;
  let created = false;

  const targetUrl = options.chatUrl ?? GEMINI_APP_URL;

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
    const allGeminiTabs = await chrome.tabs.query({ url: GEMINI_MATCH_PATTERN });
    const exactMatch = options.chatUrl
      ? allGeminiTabs.find((t) => t.url === options.chatUrl)
      : undefined;
    const activeMatch = allGeminiTabs.find((t) => t.active);
    const chosen = exactMatch ?? activeMatch ?? allGeminiTabs[0];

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
  } else if (created) {
    tab = await waitForTabReady(tabId);
  }

  if (options.chatUrl && tab.url !== options.chatUrl) {
    await chrome.tabs.update(tabId, { url: options.chatUrl });
    tab = await waitForTabReady(tabId);
  } else if (options.newChat && !created) {
    if (!isGeminiBaseAppUrl(tab.url)) {
      await chrome.tabs.update(tabId, { url: GEMINI_APP_URL });
      tab = await waitForTabReady(tabId);
    } else {
      await sendTabCommand(tabId, {
        type: "NEW_CHAT_CLICK",
        selectorOverrides: options.selectorOverrides
      }).catch(() => {});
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
          selectorOverrides
        });
        activeCommands.set(msg.requestId, { tabId: tab.id });
        try {
          const data = await sendTabCommand<AskContentData>(tab.id, {
            type: "ASK",
            requestId: msg.requestId,
            prompt: payload.prompt,
            model: payload.model,
            thinkingLevel: payload.thinkingLevel,
            timeoutMs: msg.timeoutMs ?? 180_000,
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
        addLog("Connected to local AGY hub.");
        return;

      case "ping":
        sendToHub({ type: "pong", ts: Date.now() });
        return;

      case "command":
        void handleHubCommand(msg);
        return;

      case "cancel": {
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
          await chrome.tabs.create({ url: GEMINI_APP_URL, active: true });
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
      void connectToHub();
    } else {
      sendToHub({ type: "pong", ts: Date.now() });
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  void connectToHub();
});

chrome.runtime.onStartup.addListener(() => {
  void connectToHub();
});

void connectToHub();
