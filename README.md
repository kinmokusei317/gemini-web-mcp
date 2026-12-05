# Gemini Web MCP

This project connects MCP clients to Gemini Web (`https://gemini.google.com`) through a local hub daemon and a Chromium Manifest V3 extension.

## Architecture

The workspace contains three packages:

1. `packages/protocol`: Shared TypeScript message types, error codes, and DOM selector definitions.
2. `packages/backend`: Local HTTP and WebSocket hub daemon, CLI, and MCP server (`stdio` and Streamable HTTP).
3. `packages/extension`: Chromium Manifest V3 extension for Aside Browser, Brave, Chrome, Edge, and Arc.

Data flows in this sequence:

1. Your MCP client starts `packages/backend/dist/mcp-stdio.js` over stdio.
2. The MCP stdio adapter connects to the local hub daemon on `127.0.0.1:43123` and starts the daemon when no daemon runs.
3. The browser extension maintains an authenticated WebSocket connection to `ws://127.0.0.1:43123/ws`.
4. The hub serializes write commands and forwards them to the active Gemini tab through the extension content script.
5. The content script converts the Gemini reply DOM to Markdown and returns the result through the hub to the MCP client.

## Security Boundaries

- The hub binds only to `127.0.0.1`.
- WebSocket upgrades require a `chrome-extension://` or `moz-extension://` origin and a valid local token.
- The local token lives in `~/.config/gemini-web-mcp/token` with file mode `0600`.
- HTTP API endpoints and `/mcp` require an `Authorization: Bearer <token>` header.
- The extension does not bypass login gates or verification challenges. When Gemini requests authentication or human verification, the bridge returns `AUTH_REQUIRED` or `CHALLENGE_DETECTED`.
- When Gemini does not start a new turn after submission, the bridge returns `SUBMIT_FAILED`. When Gemini shows an internal error reply, the bridge returns `GEMINI_ERROR`.

## Prerequisites

- Node.js 20 or newer
- `pnpm`
- Aside Browser, Brave, Chrome, Edge, or another Chromium browser signed in to `https://gemini.google.com`

## Installation and Build

Run these commands from the repository root:

```bash
pnpm install
pnpm build
pnpm setup
```

`pnpm setup` creates `~/.config/gemini-web-mcp/token` with mode `0600` and writes `local-config.json` into `packages/extension/public` and `packages/extension/dist`.

## Load the Browser Extension

1. Open `brave://extensions` or `chrome://extensions` in your browser.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select `packages/extension/dist` inside the repository.
5. Open `https://gemini.google.com` and verify your Google account session is active.
6. Click the extension icon to verify the status badge shows **Connected**.

## Register the MCP Server

Run this command to register the stdio MCP server in `agy`:

```bash
agy mcp add gemini-web node "$(pwd)/packages/backend/dist/mcp-stdio.js"
```

Verify the registration:

```bash
agy mcp list
```

## Available MCP Tools

- `gemini_ask`: Send a prompt to Gemini Web and return the Markdown answer. Accepts optional `model`, `thinkingLevel`, `newChat`, `chatUrl`, `tabId`, `openNewTab`, `focusTab`, `includeThoughts`, and `timeoutSeconds`.
- `gemini_new_chat`: Open a new chat session in Gemini Web. Accepts optional `model`, `thinkingLevel`, `tabId`, `openNewTab`, and `focusTab`.
- `gemini_list_models`: List available Gemini Web models and thinking controls on the active tab.
- `gemini_select_model`: Select a Gemini Web model and thinking level on the target tab.
- `gemini_read_chat`: Read messages from an open Gemini chat as Markdown.
- `gemini_stop`: Stop the active Gemini response generation and cancel the active bridge command.
- `gemini_status`: Return hub status, open Gemini tabs, and recent hub logs. Accepts optional `logLimit` (defaults to `10`).
- `gemini_inspect_dom`: Inspect DOM selector matches and page auth state.
- `gemini_task_start`: Start a Gemini Web home-screen **Task** in a fresh controlled tab, using the explicit Chat/Task control rather than a chat prompt. Accepts `prompt`, optional `focusTab`, and optional `timeoutSeconds`.
- `gemini_task_status`: Read-only task status lookup. Accepts `taskRef`, optional `tabId`, `openMissingTab`, and `timeoutSeconds`.
- `gemini_task_result`: Read-only task result lookup. It returns result text only after positive completion evidence for the exact task thread.

## Gemini Web Tasks (explicit Task mode)

The task tools are for Gemini Web's home-screen **Chat / Task** mode. They are not Google Tasks, scheduled actions, or a normal Chat prompt that merely asks Gemini to behave like a task.

### Task tool usage

Start a task:

```json
{
  "name": "gemini_task_start",
  "arguments": {
    "prompt": "Research nearby weekend service appointments and prepare a summary.",
    "focusTab": false
  }
}
```

A successful acknowledged start returns JSON including `taskRef`, `threadId`, `tabId`, `state`, `submission`, and `evidence`. Use the exact `taskRef` for later calls:

```json
{
  "name": "gemini_task_status",
  "arguments": {
    "taskRef": "https://gemini.google.com/u/1/app/<thread-id>"
  }
}
```

```json
{
  "name": "gemini_task_result",
  "arguments": {
    "taskRef": "https://gemini.google.com/u/1/app/<thread-id>"
  }
}
```

Task states are normalized as `queued`, `running`, `completed`, `needs_confirmation`, `failed`, `unknown`, or `unavailable`. `unknown` means the exact thread is present but the visible evidence is insufficient or conflicting. `unavailable` means the bridge cannot inspect usable task thread content or chrome. These are explicit outcomes, not success fallbacks.

`gemini_task_result` never treats response text alone as completion. If the state is not `completed`, it returns `resultStatus: "withheld_not_complete"` and omits `result`. If completion is positive but the final response cannot be extracted with the supported thread DOM, it returns `resultStatus: "unavailable"`.

### Submission safety behavior

`gemini_task_start`:

1. Opens a fresh controlled Gemini tab. The Google account scope is inherited from the active open Gemini tab (for example `/u/1`); if no Gemini tab is open, the default `/app` account scope is used. The bridge does not sign in or choose another account.
2. Selects the exact observed English **Task** control only when it matches the signed-out `gem-segmented-button` evidence described below.
3. Requires the exact task editor evidence, types the prompt, and verifies Task mode again immediately before submission.
4. Clicks one exact visible **Submit** control exactly once. It does not press Enter as a fallback, retry, re-send, or fall back to Chat, including after an ambiguous acknowledgement.
5. Returns a canonical `taskRef` only if the controlled tab reaches an exact HTTPS `gemini.google.com` `/app/<thread-id>` URL in the same account scope.

If no validated thread URL appears after the single click, the start result is `submission: "ambiguous"` and `state: "unknown"`, without a `taskRef`. That means the task may or may not have been submitted. Do not retry automatically. Inspect the controlled browser tab and the Gemini sidebar first; if no new task thread exists, manually confirm that Task mode is still selected before any retry.

`gemini_task_status` and `gemini_task_result` are read-only. They never send instructions, stop a task, or click confirmation, payment, permission, browser-takeover, or other action controls. By default they open the exact `taskRef` in a background tab when no matching tab exists; pass `openMissingTab: false` to disable that behavior. References must be exact HTTPS Gemini thread URLs such as `https://gemini.google.com/app/<thread-id>` or `https://gemini.google.com/u/1/app/<thread-id>`. Bare IDs, HTTP URLs, other hosts, other routes, wrong-account tabs, and different thread IDs are rejected.

Existing `gemini_ask` chat calls now refuse to submit when the exact task editor or conflicting Chat/Task evidence is positively detected. Normal Chat behavior, FIFO serialization of mutating commands, and existing tab routing are preserved. This protection is necessarily tied to the currently recognized English Task-mode DOM shape; unrecognized future variants can still require operator caution.

### Evidence versus assumptions

Established public evidence used by this implementation:

- Google's announcement says Gemini tasks are accessed by switching from Chat to Task and shows task-oriented input copy. Source: <https://blog.google/innovation-and-ai/products/gemini-app/tasks-in-gemini-free-new-features/>
- Google Help for desktop says to go to `gemini.google.com`, click **Task** below the text box, describe the task, and click **Submit**. It says task threads can be opened from the sidebar, a progress chip appears at the top of the thread, and the work panel can contain Completed step, Current step, and Planned step. Sources: <https://support.google.com/gemini/answer/17094507?hl=en> and <https://support.google.com/gemini/answer/16596215?hl=en>
- Google Help documents sidebar task status labels **Ready**, **Needs attention**, and **In progress**. Source: <https://support.google.com/gemini/answer/17094196?hl=en&co=GENIE.Platform%3DDesktop>
- The operator's signed-out public observation of `https://gemini.google.com/app` in English reported sibling `gem-segmented-button` wrappers with exact-text `Chat` and `Task` buttons, `aria-pressed` state, Task wrapper `data-value="40"`, and a fresh `rich-textarea` editor matching `div[contenteditable="true"][role="textbox"][data-placeholder="Describe task"]` after clicking Task. In one signed-out observation the toggle disappeared.
- A direct unauthenticated HTML fetch of `/app?hl=en` during this implementation did not contain those controls as server-rendered markup. That absence is not evidence that they never appear; Gemini renders most of the app client-side.

Implementation assumptions and conservative constraints:

- Only the exact English signed-out control/editor shape above is supported for automated start. Localized labels, changed `data-value` values, missing `aria-pressed`, or a different task placeholder produce `TASK_UNSUPPORTED` or `TASK_AMBIGUOUS` rather than a guess.
- No signed-in post-submit DOM was observed. Therefore the `/app/<thread-id>` task reference shape is a conservative implementation constraint based on Gemini thread routing, not established public Task fact. If real Tasks use another route, this bridge reports unsupported/unknown instead of treating it as valid.
- Sidebar/status scraping uses only exact labels scoped to the exact task thread's sidebar row or visible thread chrome before conversation content. It does not infer state from response prose or broad buttons.
- Google Help documents the label **Ready** but does not define it further. This implementation treats exact thread-scoped **Ready** as positive completion evidence; that mapping remains a documented assumption requiring signed-in validation.
- **Needs attention** is mapped to `needs_confirmation`, although Google Help does not distinguish confirmation from other required operator input.
- `Queued` and `Failed` fixture labels are synthetic and clearly marked `synthetic_unvalidated` in returned evidence. They exist to test the typed lifecycle, not to claim observed Gemini UI.
- Status lookups do not click the progress chip, so collapsed work-panel details that are not already visible cannot be inspected.
- Final-result extraction currently reuses the existing chat `user-query`/`model-response` Markdown extraction after positive completion evidence. Compatibility with real signed-in task threads is untested.
- If a user adds more instructions to the task thread, the returned result is the latest extractable model message in that exact thread, not necessarily a response tied only to the initial submission.

### Login, rollout, and validation status

Google Help says tasks require an eligible signed-in personal Google Account, age 18 or over, History/Keep Activity on, and feature availability. Work/school accounts and some regions are currently excluded. The extension never bypasses login, consent, verification, payment, permission, or browser-takeover gates.

The implementation in this checkout is validated with local signed-out DOM fixtures, synthetic lifecycle fixtures, hub/MCP integration tests, typechecks, and builds. It has **not** been validated against a live signed-in Gemini Task rollout. The operator must independently validate the first real start/status/result flow, including the actual post-submit route, progress-chip DOM, terminal status semantics, localized UI behavior, and result extraction.

## Model and Thinking-Level Selection

Pass `model` (`auto`, `fast`, `thinking`, `pro`, `deep-think`, `Hydrogen`, `Neon`, `Carbon`, or a shown Gemini Web label) and `thinkingLevel` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto`) to `gemini_ask`, `gemini_new_chat`, or `gemini_select_model`.

You can also set default environment variables for the hub daemon:

- `GEMINI_WEB_DEFAULT_MODEL`: Default model applied when `gemini_ask` omits `model`.
- `GEMINI_WEB_DEFAULT_THINKING_LEVEL`: Default thinking level applied when `gemini_ask` omits `thinkingLevel`.

Gemini Web can expose an embedded `사고 수준` (thinking level) section inside the mode menu with `low`, `medium`, and `high` options. When a mode offers those three options, `off` and `minimal` map to `low`, and `xhigh` and `max` map to `high`. When the page starts in `자동 모드` (Auto mode) and you pass only `thinkingLevel`, the bridge switches to a compatible mode first and applies that level. When the page provides only an integrated mode menu without a thinking control, `thinkingLevel` maps to the closest integrated mode when you omit `model`.

## CLI Usage

The backend package includes the `gemini-web-mcp` CLI:

```bash
node packages/backend/dist/cli.js status
node packages/backend/dist/cli.js models
node packages/backend/dist/cli.js select-model --model pro --thinking-level high
node packages/backend/dist/cli.js new-chat --model fast --thinking-level low --new-tab --focus
node packages/backend/dist/cli.js ask "Summarize this topic." --new --model pro --thinking-level high --thoughts --focus
node packages/backend/dist/cli.js read --last 4 --thoughts
node packages/backend/dist/cli.js stop --tab 123
node packages/backend/dist/cli.js inspect --url "https://gemini.google.com/app/example"
node packages/backend/dist/cli.js task-start "Prepare a weekend errands plan" --focus
node packages/backend/dist/cli.js task-status --url "https://gemini.google.com/u/1/app/<thread-id>"
node packages/backend/dist/cli.js task-result --url "https://gemini.google.com/u/1/app/<thread-id>"
node packages/backend/dist/cli.js daemon stop
```

## Verification

Run typechecks and tests across all packages:

```bash
pnpm typecheck
pnpm test
```

---

<a href="https://www.buymeacoffee.com/lungo" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="50"></a>
