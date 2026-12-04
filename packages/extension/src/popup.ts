import type { DomInspectionResult } from "@gemini-web-mcp/protocol";
import type { PopupRequest, PopupResponse, PopupState } from "./types.js";

const statusBadge = document.getElementById("statusBadge") as HTMLSpanElement;
const tabCount = document.getElementById("tabCount") as HTMLElement;
const clientIdEl = document.getElementById("clientId") as HTMLElement;
const statusDetail = document.getElementById("statusDetail") as HTMLParagraphElement;
const bridgeUrlInput = document.getElementById("bridgeUrl") as HTMLInputElement;
const tokenInput = document.getElementById("token") as HTMLInputElement;
const toggleTokenBtn = document.getElementById("toggleToken") as HTMLButtonElement;
const saveBtn = document.getElementById("saveBtn") as HTMLButtonElement;
const openGeminiBtn = document.getElementById("openGeminiBtn") as HTMLButtonElement;
const inspectBtn = document.getElementById("inspectBtn") as HTMLButtonElement;
const inspectOutput = document.getElementById("inspectOutput") as HTMLPreElement;
const activityLog = document.getElementById("activityLog") as HTMLUListElement;

async function sendPopupRequest<T>(req: PopupRequest): Promise<T> {
  const resp = (await chrome.runtime.sendMessage(req)) as PopupResponse<T>;
  if (!resp?.ok) {
    throw new Error(resp?.error || "Background request failed.");
  }
  return resp.data;
}

function renderState(state: PopupState, populateInputs = false): void {
  statusBadge.className = "badge";
  if (state.connectionState === "connected") {
    statusBadge.classList.add("badge-connected");
    statusBadge.textContent = "Connected";
  } else if (state.connectionState === "connecting") {
    statusBadge.classList.add("badge-connecting");
    statusBadge.textContent = "Connecting";
  } else if (state.connectionState === "missing_token") {
    statusBadge.classList.add("badge-disconnected");
    statusBadge.textContent = "Missing Token";
  } else {
    statusBadge.classList.add("badge-disconnected");
    statusBadge.textContent = "Disconnected";
  }

  tabCount.textContent = String(state.tabs.length);
  clientIdEl.textContent = state.clientId ? state.clientId.slice(0, 8) : "-";
  statusDetail.textContent = state.statusMessage;

  if (populateInputs) {
    bridgeUrlInput.value = state.bridgeUrl;
    tokenInput.value = state.token;
  }

  activityLog.replaceChildren();
  const recent = [...state.logs].reverse();
  if (recent.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No bridge events yet.";
    activityLog.appendChild(li);
  } else {
    for (const line of recent) {
      const li = document.createElement("li");
      li.textContent = line;
      activityLog.appendChild(li);
    }
  }
}

async function refreshState(populateInputs = false): Promise<void> {
  try {
    const state = await sendPopupRequest<PopupState>({ type: "GET_POPUP_STATE" });
    renderState(state, populateInputs);
  } catch (err) {
    statusDetail.textContent = err instanceof Error ? err.message : String(err);
  }
}

toggleTokenBtn.addEventListener("click", () => {
  const hidden = tokenInput.type === "password";
  tokenInput.type = hidden ? "text" : "password";
  toggleTokenBtn.textContent = hidden ? "Hide" : "Show";
});

saveBtn.addEventListener("click", async () => {
  saveBtn.disabled = true;
  try {
    await sendPopupRequest({
      type: "SAVE_SETTINGS",
      bridgeUrl: bridgeUrlInput.value,
      token: tokenInput.value
    });
    setTimeout(() => {
      void refreshState(false);
    }, 350);
  } catch (err) {
    statusDetail.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    saveBtn.disabled = false;
  }
});

openGeminiBtn.addEventListener("click", async () => {
  await sendPopupRequest({ type: "OPEN_GEMINI" });
  setTimeout(() => {
    void refreshState(false);
  }, 350);
});

inspectBtn.addEventListener("click", async () => {
  inspectBtn.disabled = true;
  inspectOutput.textContent = "Running DOM inspection...";
  try {
    const result = await sendPopupRequest<DomInspectionResult & { tabId: number }>({
      type: "INSPECT_ACTIVE_TAB"
    });
    const lines = [
      `Tab ID: ${result.tabId}`,
      `URL: ${result.url}`,
      `Auth required: ${result.authRequired}`,
      `Challenge detected: ${result.challengeDetected}`
    ];
    if (result.issueDetails) {
      lines.push(`Issue: ${result.issueDetails}`);
    }
    lines.push("", "Selectors:");
    for (const [key, diag] of Object.entries(result.selectors)) {
      lines.push(
        `- ${key}: ${diag.matchedSelector ?? "MISSING"} (visible=${diag.visibleCount}, total=${diag.count})`
      );
    }
    inspectOutput.textContent = lines.join("\n");
  } catch (err) {
    inspectOutput.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    inspectBtn.disabled = false;
  }
});

void refreshState(true);
setInterval(() => {
  void refreshState(false);
}, 2000);
