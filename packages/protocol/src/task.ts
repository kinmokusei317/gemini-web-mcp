export interface ParsedGeminiTaskRef {
  canonicalUrl: string;
  accountPath: string;
  threadId: string;
}

export function parseGeminiTaskRef(input: string | undefined): ParsedGeminiTaskRef | null {
  if (!input) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "gemini.google.com" ||
    url.username !== "" ||
    url.password !== "" ||
    (url.port !== "" && url.port !== "443")
  ) {
    return null;
  }
  const match = /^(\/u\/\d+)?\/app\/([A-Za-z0-9_-]+)\/?$/.exec(url.pathname);
  if (!match) {
    return null;
  }
  const accountPath = match[1] ?? "";
  const threadId = match[2] ?? "";
  return {
    canonicalUrl: `https://gemini.google.com${accountPath}/app/${threadId}`,
    accountPath,
    threadId
  };
}

export function geminiTaskRefMatchesUrl(
  taskRef: string | undefined,
  candidateUrl: string | undefined
): boolean {
  const expected = parseGeminiTaskRef(taskRef);
  const candidate = parseGeminiTaskRef(candidateUrl);
  return expected !== null && candidate !== null && expected.canonicalUrl === candidate.canonicalUrl;
}
