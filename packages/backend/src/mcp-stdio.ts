#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { HubClient } from "./hub-client.js";
import { createGeminiMcpServer } from "./mcp-tools.js";

async function main(): Promise<void> {
  const client = new HubClient({ autoStart: true });
  const server = createGeminiMcpServer(client);
  const transport = new StdioServerTransport();

  await server.connect(transport);
}

main().catch((err) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`Fatal MCP stdio error: ${message}\n`);
  process.exit(1);
});
