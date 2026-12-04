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
