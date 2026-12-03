import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Read the local auth token or create a new one with mode 0600.
 */
export function ensureToken(tokenPath: string): string {
  const dir = path.dirname(tokenPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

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

/**
 * Compare two tokens in constant time.
 */
export function verifyToken(expected: string, actual: string | undefined | null): boolean {
  if (!expected || !actual) {
    return false;
  }

  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  const actualDigest = crypto.createHash("sha256").update(actual, "utf8").digest();
  return crypto.timingSafeEqual(expectedDigest, actualDigest);
}

/**
 * Return true only when the Origin header comes from a browser extension.
 */
export function isAllowedExtensionOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return false;
  }

  try {
    const parsed = new URL(origin);
    const allowedProtocol =
      parsed.protocol === "chrome-extension:" || parsed.protocol === "moz-extension:";
    return allowedProtocol && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Return true when the socket remote address is a local loopback address.
 */
export function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/**
 * Extract the bearer token from an Authorization header.
 */
export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) {
    return null;
  }

  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match?.[1] ?? null;
}
