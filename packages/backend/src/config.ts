import os from "node:os";
import path from "node:path";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 43123;
export const APP_VERSION = "0.1.0";

/**
 * Runtime configuration for the hub daemon and client.
 */
export interface RuntimeConfig {
  host: string;
  port: number;
  configDir: string;
  tokenPath: string;
  pidPath: string;
  logPath: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
}

function parsePort(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid GEMINI_WEB_PORT value: ${raw}`);
  }
  return parsed;
}

/**
 * Load runtime configuration from environment variables and defaults.
 */
export function loadRuntimeConfig(overrides?: Partial<RuntimeConfig>): RuntimeConfig {
  const host = overrides?.host ?? process.env.GEMINI_WEB_HOST ?? DEFAULT_HOST;
  const envPort = parsePort(process.env.GEMINI_WEB_PORT);
  const port = overrides?.port !== undefined ? overrides.port : (envPort ?? DEFAULT_PORT);
  const configDir =
    overrides?.configDir ??
    process.env.GEMINI_WEB_CONFIG_DIR ??
    path.join(os.homedir(), ".config", "agy-gemini-web");

  const defaultModel =
    overrides?.defaultModel ??
    (process.env.GEMINI_WEB_DEFAULT_MODEL?.trim() || undefined);
  const defaultThinkingLevel =
    overrides?.defaultThinkingLevel ??
    (process.env.GEMINI_WEB_DEFAULT_THINKING_LEVEL?.trim() || undefined);

  return {
    host,
    port,
    configDir,
    tokenPath: overrides?.tokenPath ?? path.join(configDir, "token"),
    pidPath: overrides?.pidPath ?? path.join(configDir, "daemon.pid"),
    logPath: overrides?.logPath ?? path.join(configDir, "daemon.log"),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultThinkingLevel ? { defaultThinkingLevel } : {})
  };
}
