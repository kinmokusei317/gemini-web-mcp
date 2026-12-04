#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function ensureAuthToken(tokenPath) {
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length > 0) {
      fs.chmodSync(tokenPath, 0o600);
      return existing;
    }
  }

  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tokenPath, 0o600);
  return token;
}

function writeLocalConfig(targetPath, config) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  fs.chmodSync(targetPath, 0o600);
}

function main() {
  const configDir =
    process.env.GEMINI_WEB_CONFIG_DIR ?? path.join(os.homedir(), ".config", "gemini-web-mcp");
  const tokenPath = path.join(configDir, "token");
  const port = process.env.GEMINI_WEB_PORT ?? "43123";
  const bridgeUrl = `ws://127.0.0.1:${port}/ws`;

  const token = ensureAuthToken(tokenPath);
  const localConfig = { bridgeUrl, token };

  const publicConfigPath = path.join(repoRoot, "packages", "extension", "public", "local-config.json");
  writeLocalConfig(publicConfigPath, localConfig);

  const distDir = path.join(repoRoot, "packages", "extension", "dist");
  const distConfigPath = path.join(distDir, "local-config.json");
  if (fs.existsSync(distDir)) {
    writeLocalConfig(distConfigPath, localConfig);
  }

  const masked = `${token.slice(0, 6)}...${token.slice(-4)}`;
  process.stdout.write(
    [
      "Gemini Web MCP setup complete.",
      `- Token file (mode 0600): ${tokenPath} (${masked})`,
      `- Extension config written: ${publicConfigPath}`,
      fs.existsSync(distDir) ? `- Extension dist config updated: ${distConfigPath}` : "- Run pnpm build to copy config into packages/extension/dist.",
      "",
      "Next steps:",
      `1. Open brave://extensions (or chrome://extensions), enable Developer mode, and load ${distDir}`,
      "2. Open https://gemini.google.com and sign in.",
      `3. Register MCP in agy: agy mcp add gemini-web node ${path.join(repoRoot, "packages", "backend", "dist", "mcp-stdio.js")}`
    ].join("\n") + "\n"
  );
}

main();
