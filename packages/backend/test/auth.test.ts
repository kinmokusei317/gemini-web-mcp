import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureToken,
  extractBearerToken,
  isAllowedExtensionOrigin,
  isLoopbackAddress,
  verifyToken
} from "../src/auth.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-web-mcp-auth-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("auth utilities", () => {
  it("creates a 0600 token file and reuses it across calls", () => {
    const dir = createTempDir();
    const tokenPath = path.join(dir, "nested", "token");

    const first = ensureToken(tokenPath);
    const second = ensureToken(tokenPath);

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toBe(first);

    const stat = fs.statSync(tokenPath);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it("verifies tokens in constant time and handles mismatched lengths", () => {
    const token = "a".repeat(64);
    expect(verifyToken(token, token)).toBe(true);
    expect(verifyToken(token, "b".repeat(64))).toBe(false);
    expect(verifyToken(token, "short")).toBe(false);
    expect(verifyToken(token, "")).toBe(false);
    expect(verifyToken(token, undefined)).toBe(false);
  });

  it("accepts browser extension origins and rejects web or empty origins", () => {
    expect(isAllowedExtensionOrigin("chrome-extension://abcdefghijklmnop")).toBe(true);
    expect(isAllowedExtensionOrigin("moz-extension://12345678-1234-1234-1234-1234567890ab")).toBe(true);

    expect(isAllowedExtensionOrigin("https://evil.com")).toBe(false);
    expect(isAllowedExtensionOrigin("http://127.0.0.1:43123")).toBe(false);
    expect(isAllowedExtensionOrigin("chrome-extension://")).toBe(false);
    expect(isAllowedExtensionOrigin("")).toBe(false);
    expect(isAllowedExtensionOrigin(undefined)).toBe(false);
  });

  it("accepts only loopback remote addresses", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);

    expect(isLoopbackAddress("192.168.1.25")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });

  it("extracts bearer tokens cleanly", () => {
    expect(extractBearerToken("Bearer secret123")).toBe("secret123");
    expect(extractBearerToken("bearer   secret123  ")).toBe("secret123");
    expect(extractBearerToken("Basic abc")).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
  });
});
