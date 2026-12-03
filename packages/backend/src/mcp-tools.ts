import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { APP_VERSION } from "./config.js";
import { HubCommandError, type GeminiExecutor } from "./executor.js";

function formatToolError(err: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  if (err instanceof HubCommandError) {
    const hints: Record<string, string> = {
      EXTENSION_DISCONNECTED:
        "Open Brave or Chrome, verify the AGY Gemini Web extension is active, and open https://gemini.google.com.",
      AUTH_REQUIRED:
        "Open https://gemini.google.com in your browser and sign in to your Google account.",
      CHALLENGE_DETECTED:
        "Complete the verification challenge in your browser window, then run the command again.",
      SELECTOR_NOT_FOUND:
        "Run gemini_inspect_dom to inspect selector matches on the active Gemini page.",
      MODEL_NOT_FOUND:
        "Run gemini_list_models to list available models and thinking levels on this page.",
      TIMEOUT: "Wait or increase timeoutSeconds, or run gemini_read_chat to read partial output.",
      CANCELLED: "The caller cancelled the request.",
      TAB_ERROR: "Open https://gemini.google.com in a browser tab and retry.",
      INTERNAL_ERROR: "Check the daemon logs in ~/.config/agy-gemini-web/daemon.log."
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

/**
 * Register all Gemini Web MCP tools on a McpServer instance.
 */
export function registerGeminiTools(server: McpServer, executor: GeminiExecutor): void {
  server.registerTool(
    "gemini_ask",
    {
      description: "Send a prompt to the Gemini web app and return the response as Markdown.",
      inputSchema: z.object({
        prompt: z.string().min(1).describe("Prompt text to send to Gemini."),
        model: z
          .string()
          .optional()
          .describe("Target Gemini Web model name or alias (fast, thinking, pro, deep-think)."),
        thinkingLevel: z
          .string()
          .optional()
          .describe("Target thinking level (off, minimal, low, medium, high, xhigh, max, auto)."),
        newChat: z.boolean().optional().describe("Start a new chat before you send the prompt."),
        chatUrl: z.string().optional().describe("Target Gemini chat URL to open or reuse."),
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
        model: z
          .string()
          .optional()
          .describe("Target Gemini Web model name or alias."),
        thinkingLevel: z
          .string()
          .optional()
          .describe("Target thinking level (off, minimal, low, medium, high, xhigh, max, auto).")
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
      description: "Stop the active Gemini response generation in the browser.",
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
      inputSchema: z.object({})
    },
    async () => {
      try {
        const result = await executor.status();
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
      description: "List available Gemini Web models and thinking controls on the active tab.",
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
      description: "Select a Gemini Web model and thinking level on the target tab.",
      inputSchema: z.object({
        model: z
          .string()
          .optional()
          .describe("Target Gemini Web model name or alias."),
        thinkingLevel: z
          .string()
          .optional()
          .describe("Target thinking level (off, minimal, low, medium, high, xhigh, max, auto)."),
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
}

/**
 * Create a configured McpServer wired to a GeminiExecutor.
 */
export function createGeminiMcpServer(executor: GeminiExecutor): McpServer {
  const server = new McpServer({
    name: "agy-gemini-web",
    version: APP_VERSION
  });
  registerGeminiTools(server, executor);
  return server;
}
