import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { APP_VERSION } from "./config.js";
import type { HubStatus } from "@gemini-web-mcp/protocol";
import { HubCommandError, type GeminiExecutor } from "./executor.js";

function formatToolError(err: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  if (err instanceof HubCommandError) {
    const hints: Record<string, string> = {
      EXTENSION_DISCONNECTED:
        "Open Brave or Chrome, check that the Gemini Web MCP extension is active, and open https://gemini.google.com.",
      AUTH_REQUIRED:
        "Open https://gemini.google.com in your browser and sign in to your Google account.",
      CHALLENGE_DETECTED:
        "Complete the verification challenge in your browser window, then run the command again.",
      SELECTOR_NOT_FOUND:
        "Run gemini_inspect_dom to inspect selector matches on the active Gemini page.",
      MODEL_NOT_FOUND:
        "Run gemini_list_models to list available models and thinking levels on this page.",
      SUBMIT_FAILED:
        "Gemini did not start a new turn. Run gemini_read_chat to check the chat, run gemini_stop if an older answer is still streaming, then retry.",
      GEMINI_ERROR:
        "Gemini Web reported an internal error. Retry the prompt, or start a new chat with newChat=true, or select another model.",
      TIMEOUT: "Wait or increase timeoutSeconds, or run gemini_read_chat to read partial output.",
      CANCELLED: "The caller cancelled the request.",
      TAB_ERROR: "Open https://gemini.google.com in a browser tab and retry.",
      TASK_UNSUPPORTED:
        "Gemini Task mode or its conservative Submit control was not positively recognized. No automatic retry is safe; inspect the controlled tab manually.",
      TASK_AMBIGUOUS:
        "Task UI evidence was ambiguous. Do not retry automatically; inspect Gemini in the browser before deciding whether a task was already submitted.",
      TASK_REF_INVALID:
        "Pass the exact taskRef URL returned by gemini_task_start, including the correct /u/<account> prefix when present.",
      TASK_MODE_ACTIVE:
        "Gemini is in Task mode. Use gemini_task_start for tasks or manually switch the tab back to Chat before gemini_ask.",
      INTERNAL_ERROR: "Check the daemon logs in ~/.config/gemini-web-mcp/daemon.log."
    };

    const parts = [
      `Error [${err.code}]: ${err.message}`,
      `Action: ${hints[err.code] ?? "Inspect bridge status with gemini_status."}`
    ];

    if (err.details) {
      parts.push(`\nDetails:\n${JSON.stringify(err.details, null, 2)}`);
    }

    if (err.partialText) {
      parts.push(`\nPartial response:\n${err.partialText}`);
    }

    return {
      isError: true,
      content: [{ type: "text", text: parts.join("\n") }]
    };
  }

  const msg = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: `Error [INTERNAL_ERROR]: ${msg}` }]
  };
}

const MODEL_DESCRIPTION =
  "Gemini Web mode to select before the prompt. Use an alias (auto, fast, thinking, pro), " +
  "a model name from the menu (for example \"Neon\" or \"Carbon\"), or a menu label from gemini_list_models. " +
  "Omit to keep the current mode.";

const THINKING_DESCRIPTION =
  "Thinking level (reasoning effort) to select: low, medium, or high. " +
  "Other values map to the closest level that the page offers: off and minimal map to low, xhigh and max map to high. " +
  "Omit to keep the current level.";

function formatStatus(status: HubStatus, logLimit: number): HubStatus {
  const limit = Math.max(0, Math.floor(logLimit));
  return {
    ...status,
    logs: limit === 0 ? [] : status.logs.slice(-limit)
  };
}

/**
 * Register all Gemini Web MCP tools on a McpServer instance.
 */
export function registerGeminiTools(server: McpServer, executor: GeminiExecutor): void {
  server.registerTool(
    "gemini_ask",
    {
      description:
        "Send a prompt to the Gemini web app in the user's browser and return the answer as Markdown. " +
        "By default the prompt continues the chat that is open in the Gemini tab. " +
        "Set newChat=true for an unrelated question. To continue a specific conversation in later calls, " +
        "pass the Chat URL from the previous answer footer as chatUrl.",
      inputSchema: z.object({
        prompt: z.string().min(1).describe("Prompt text to send to Gemini."),
        model: z.string().optional().describe(MODEL_DESCRIPTION),
        thinkingLevel: z.string().optional().describe(THINKING_DESCRIPTION),
        newChat: z
          .boolean()
          .optional()
          .describe("Start a new empty chat before you send the prompt. Default: false (continue the open chat)."),
        chatUrl: z
          .string()
          .optional()
          .describe("Gemini chat URL to continue, for example the Chat URL of an earlier answer."),
        tabId: z.number().int().optional().describe("Target browser tab ID."),
        timeoutSeconds: z
          .number()
          .positive()
          .optional()
          .describe("Maximum wait time in seconds. Defaults to 180."),
        includeThoughts: z
          .boolean()
          .optional()
          .describe("Include Gemini thinking text when available."),
        openNewTab: z
          .boolean()
          .optional()
          .describe("Open a new browser tab for this request."),
        focusTab: z.boolean().optional().describe("Focus the target Gemini tab.")
      })
    },
    async (args) => {
      try {
        const result = await executor.ask({
          prompt: args.prompt,
          model: args.model,
          thinkingLevel: args.thinkingLevel,
          newChat: args.newChat,
          chatUrl: args.chatUrl,
          tabId: args.tabId,
          timeoutMs: args.timeoutSeconds ? Math.round(args.timeoutSeconds * 1000) : undefined,
          includeThoughts: args.includeThoughts,
          openNewTab: args.openNewTab,
          focusTab: args.focusTab
        });

        const sections: string[] = [];
        if (args.includeThoughts && result.thoughts) {
          sections.push(`## Thoughts\n\n${result.thoughts}`);
        }
        sections.push(result.answer);
        const footerLines = [
          "---",
          `Chat URL: ${result.chatUrl}`,
          `Tab ID: ${result.tabId}`,
          `Duration: ${result.durationMs} ms`
        ];
        if (result.selectedModel) {
          footerLines.push(`Model: ${result.selectedModel}`);
        }
        if (result.activeMode) {
          footerLines.push(`Active Mode: ${result.activeMode}`);
        }
        if (result.selectedThinkingLevel !== undefined) {
          footerLines.push(
            `Thinking Level: ${result.selectedThinkingLevel} (applied=${Boolean(result.thinkingLevelApplied)})`
          );
        } else if (result.thinkingLevelApplied === false) {
          footerLines.push("Thinking Level: not applied");
        }
        if (result.modelNote) {
          footerLines.push(`Model Note: ${result.modelNote}`);
        }
        sections.push(footerLines.join("\n"));

        return {
          content: [{ type: "text", text: sections.join("\n\n") }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "gemini_new_chat",
    {
      description: "Open a new chat session in the Gemini web app.",
      inputSchema: z.object({
        tabId: z.number().int().optional().describe("Target browser tab ID."),
        openNewTab: z
          .boolean()
          .optional()
          .describe("Open a new browser tab instead of reusing an open tab."),
        focusTab: z.boolean().optional().describe("Focus the Gemini tab."),
        model: z.string().optional().describe(MODEL_DESCRIPTION),
        thinkingLevel: z.string().optional().describe(THINKING_DESCRIPTION)
      })
    },
    async (args) => {
      try {
        const result = await executor.newChat({
          tabId: args.tabId,
          openNewTab: args.openNewTab,
          focusTab: args.focusTab,
          model: args.model,
          thinkingLevel: args.thinkingLevel
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "gemini_read_chat",
    {
      description: "Read messages from an open Gemini chat as Markdown.",
      inputSchema: z.object({
        chatUrl: z.string().optional().describe("Target Gemini chat URL."),
        tabId: z.number().int().optional().describe("Target browser tab ID."),
        lastN: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of recent messages to return."),
        includeThoughts: z
          .boolean()
          .optional()
          .describe("Include Gemini thinking text when available.")
      })
    },
    async (args) => {
      try {
        const result = await executor.readChat({
          chatUrl: args.chatUrl,
          tabId: args.tabId,
          lastN: args.lastN,
          includeThoughts: args.includeThoughts
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "gemini_stop",
    {
      description:
        "Stop the active Gemini response generation in the browser and cancel the active bridge request.",
      inputSchema: z.object({
        tabId: z.number().int().optional().describe("Target browser tab ID."),
        chatUrl: z.string().optional().describe("Target Gemini chat URL.")
      })
    },
    async (args) => {
      try {
        const result = await executor.stop({
          tabId: args.tabId,
          chatUrl: args.chatUrl
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "gemini_status",
    {
      description: "Get the bridge connection state, open Gemini tabs, and recent hub logs.",
      inputSchema: z.object({
        logLimit: z
          .number()
          .int()
          .min(0)
          .max(100)
          .optional()
          .describe("Maximum number of recent hub log entries to return. Defaults to 10.")
      })
    },
    async (args) => {
      try {
        const result = formatStatus(await executor.status(), args.logLimit ?? 10);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "gemini_inspect_dom",
    {
      description: "Inspect Gemini web DOM selectors and auth state for diagnostics.",
      inputSchema: z.object({
        tabId: z.number().int().optional().describe("Target browser tab ID."),
        chatUrl: z.string().optional().describe("Target Gemini chat URL.")
      })
    },
    async (args) => {
      try {
        const result = await executor.inspectDom({
          tabId: args.tabId,
          chatUrl: args.chatUrl
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "gemini_list_models",
    {
      description:
        "List the Gemini Web models (modes) and thinking levels that the active tab offers, and show which ones are selected.",
      inputSchema: z.object({
        tabId: z.number().int().optional().describe("Target browser tab ID."),
        chatUrl: z.string().optional().describe("Target Gemini chat URL.")
      })
    },
    async (args) => {
      try {
        const result = await executor.listModels({
          tabId: args.tabId,
          chatUrl: args.chatUrl
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "gemini_select_model",
    {
      description:
        "Select a Gemini Web model and thinking level on the target tab. The selection stays active for later prompts.",
      inputSchema: z.object({
        model: z.string().optional().describe(MODEL_DESCRIPTION),
        thinkingLevel: z.string().optional().describe(THINKING_DESCRIPTION),
        tabId: z.number().int().optional().describe("Target browser tab ID."),
        chatUrl: z.string().optional().describe("Target Gemini chat URL.")
      })
    },
    async (args) => {
      try {
        const result = await executor.selectModel({
          model: args.model,
          thinkingLevel: args.thinkingLevel,
          tabId: args.tabId,
          chatUrl: args.chatUrl
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "gemini_task_start",
    {
      description:
        "Start a Gemini Web home-screen Task in a fresh controlled tab. This is the explicit Chat/Task segmented control, not a chat prompt, Google Tasks, or a scheduled action. " +
        "The bridge selects Task only when the observed signed-out control shape is present, verifies the task editor immediately before one Submit click, and never retries or falls back to Chat. " +
        "If acknowledgement is ambiguous, inspect the browser manually before any retry. Task availability requires an eligible signed-in personal Google Account and rollout.",
      inputSchema: z.object({
        prompt: z.string().min(1).describe("Task instructions to place in the Gemini Task composer."),
        timeoutSeconds: z
          .number()
          .positive()
          .optional()
          .describe("Maximum bridge wait time in seconds. Defaults to 60."),
        focusTab: z
          .boolean()
          .optional()
          .describe("Focus the fresh controlled Gemini tab. Default: false.")
      })
    },
    async (args) => {
      try {
        const result = await executor.taskStart({
          prompt: args.prompt,
          timeoutMs: args.timeoutSeconds ? Math.round(args.timeoutSeconds * 1000) : undefined,
          focusTab: args.focusTab
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  const taskRefInput = {
    taskRef: z
      .string()
      .min(1)
      .describe(
        "Exact HTTPS Gemini task thread URL returned by gemini_task_start, including /u/<account> when present. Bare IDs and non-Gemini or non-/app/<id> routes are rejected."
      ),
    tabId: z
      .number()
      .int()
      .optional()
      .describe("Optional browser tab ID. When supplied, the tab must already contain the exact taskRef thread and account."),
    timeoutSeconds: z
      .number()
      .positive()
      .optional()
      .describe("Maximum bridge wait time in seconds. Defaults to 30."),
    openMissingTab: z
      .boolean()
      .optional()
      .describe("Open the exact taskRef in a background tab when no matching tab exists. Default: true.")
  };

  server.registerTool(
    "gemini_task_status",
    {
      description:
        "Read-only status lookup for a Gemini Web Task thread. It validates the exact Gemini HTTPS thread route and account, never sends instructions, never stops the task, and never clicks confirmation, payment, permission, or other action controls. " +
        "States are normalized to queued, running, completed, needs_confirmation, failed, unknown, or unavailable only from scoped task-chrome evidence; response text is not used.",
      inputSchema: z.object(taskRefInput)
    },
    async (args) => {
      try {
        const result = await executor.taskStatus({
          taskRef: args.taskRef,
          tabId: args.tabId,
          timeoutMs: args.timeoutSeconds ? Math.round(args.timeoutSeconds * 1000) : undefined,
          openMissingTab: args.openMissingTab
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "gemini_task_result",
    {
      description:
        "Read-only final-result lookup for a Gemini Web Task thread. It uses the same strict reference validation and no-click rule as gemini_task_status. " +
        "A result is returned only after positive completed-state evidence scoped to that task thread; otherwise resultStatus is withheld_not_complete or unavailable.",
      inputSchema: z.object(taskRefInput)
    },
    async (args) => {
      try {
        const result = await executor.taskResult({
          taskRef: args.taskRef,
          tabId: args.tabId,
          timeoutMs: args.timeoutSeconds ? Math.round(args.timeoutSeconds * 1000) : undefined,
          openMissingTab: args.openMissingTab
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }]
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );
}

/**
 * Create a configured McpServer wired to a GeminiExecutor.
 */
export function createGeminiMcpServer(executor: GeminiExecutor): McpServer {
  const server = new McpServer({
    name: "gemini-web-mcp",
    version: APP_VERSION
  });
  registerGeminiTools(server, executor);
  return server;
}
