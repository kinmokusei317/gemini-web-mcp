import { DEFAULT_SELECTORS } from "@agy-gemini-web/protocol";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  GeminiDomError,
  askGemini,
  detectPageIssue,
  inspectDom,
  readChat,
  setPromptText,
  stopGeneration
} from "../src/dom/gemini.js";

function createGeminiDom(
  bodyHtml: string,
  url = "https://gemini.google.com/app/test-chat"
): JSDOM {
  return new JSDOM(
    `<!doctype html><html><head><title>Gemini</title></head><body>${bodyHtml}</body></html>`,
    { url }
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Gemini DOM automation", () => {
  it("injects multiline text safely without HTML parsing and dispatches input events", () => {
    const dom = createGeminiDom(`
      <rich-textarea>
        <div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div>
      </rich-textarea>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const editor = doc.querySelector('[contenteditable="true"]')!;

    let inputCount = 0;
    let changeCount = 0;
    editor.addEventListener("input", () => {
      inputCount += 1;
    });
    editor.addEventListener("change", () => {
      changeCount += 1;
    });

    setPromptText(editor, "Line 1\n<script>alert(1)</script>\n\nLine 4", win);

    expect(editor.classList.contains("ql-blank")).toBe(false);
    expect(editor.querySelector("script")).toBeNull();
    const paragraphs = Array.from(editor.querySelectorAll("p"));
    expect(paragraphs.map((p) => p.textContent)).toEqual([
      "Line 1",
      "<script>alert(1)</script>",
      "",
      "Line 4"
    ]);
    expect(inputCount).toBe(1);
    expect(changeCount).toBe(1);
  });

  it("handles thinking pause, streaming, footer completion, and includeThoughts", async () => {
    const dom = createGeminiDom(`
      <div aria-busy="true">Sidebar loading unrelated widget</div>
      <main id="chat">
        <rich-textarea>
          <div class="ql-editor" contenteditable="true" role="textbox"></div>
        </rich-textarea>
        <button class="send-button" aria-label="Send message">Send</button>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const sendBtn = doc.querySelector("button.send-button") as HTMLButtonElement;
    const chat = doc.getElementById("chat")!;

    sendBtn.addEventListener("click", () => {
      sendBtn.classList.add("stop");
      sendBtn.setAttribute("aria-label", "Stop generating");

      const response = doc.createElement("model-response");
      response.innerHTML = `
        <model-thoughts><div class="thoughts-container"><p>Checking constraints.</p></div></model-thoughts>
        <message-content></message-content>
      `;
      chat.appendChild(response);

      setTimeout(() => {
        const mc = response.querySelector("message-content")!;
        mc.innerHTML = "<p>First chunk</p>";
      }, 30);

      setTimeout(() => {
        const mc = response.querySelector("message-content")!;
        mc.innerHTML = "<p>First chunk complete.</p>";
        sendBtn.classList.remove("stop");
        sendBtn.setAttribute("aria-label", "Send message");
        const footer = doc.createElement("message-actions");
        footer.innerHTML = '<button aria-label="Copy">Copy</button>';
        response.appendChild(footer);
      }, 70);
    });

    const stages: string[] = [];
    const resultWithoutThoughts = await askGemini(
      doc,
      win,
      DEFAULT_SELECTORS,
      {
        prompt: "Explain TypeScript",
        includeThoughts: false,
        quietWithFooterMs: 40,
        quietWithoutFooterMs: 90,
        progressIntervalMs: 10
      },
      (progress) => {
        stages.push(progress.stage);
      }
    );

    expect(resultWithoutThoughts.answer).toBe("First chunk complete.");
    expect(resultWithoutThoughts.thoughts).toBeUndefined();
    expect(stages).toContain("injecting");
    expect(stages).toContain("submitted");
    expect(stages).toContain("streaming");

    // Verify includeThoughts: true extracts thoughts separately from the answer.
    const resultWithThoughts = await askGemini(doc, win, DEFAULT_SELECTORS, {
      prompt: "Follow up",
      includeThoughts: true,
      quietWithFooterMs: 40,
      quietWithoutFooterMs: 90
    });
    expect(resultWithThoughts.thoughts).toBe("Checking constraints.");
    expect(resultWithThoughts.answer).toBe("First chunk complete.");
  });

  it("supports Korean Send and Stop button labels", async () => {
    const dom = createGeminiDom(`
      <main id="chat">
        <rich-textarea>
          <div class="ql-editor" contenteditable="true" role="textbox"></div>
        </rich-textarea>
        <button aria-label="보내기">보내기</button>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const btn = doc.querySelector("button")!;
    const chat = doc.getElementById("chat")!;

    btn.addEventListener("click", () => {
      btn.setAttribute("aria-label", "중지");
      const resp = doc.createElement("model-response");
      resp.innerHTML = "<message-content><p>안녕하세요!</p></message-content>";
      chat.appendChild(resp);

      setTimeout(() => {
        btn.setAttribute("aria-label", "보내기");
      }, 40);
    });

    const res = await askGemini(doc, win, DEFAULT_SELECTORS, {
      prompt: "안녕",
      quietWithFooterMs: 40,
      quietWithoutFooterMs: 80
    });
    expect(res.answer).toBe("안녕하세요!");
  });

  it("cancels active generation on AbortSignal and clicks stop button", async () => {
    const dom = createGeminiDom(`
      <main id="chat">
        <rich-textarea>
          <div class="ql-editor" contenteditable="true" role="textbox"></div>
        </rich-textarea>
        <button class="send-button" aria-label="Send message">Send</button>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const btn = doc.querySelector("button.send-button")!;
    const chat = doc.getElementById("chat")!;
    let stopClicked = false;

    btn.addEventListener("click", () => {
      if (btn.classList.contains("stop")) {
        stopClicked = true;
        return;
      }
      btn.classList.add("stop");
      btn.setAttribute("aria-label", "Stop generating");
      const resp = doc.createElement("model-response");
      resp.innerHTML = "<message-content><p>Partial answer</p></message-content>";
      chat.appendChild(resp);
    });

    const controller = new AbortController();
    const promise = askGemini(doc, win, DEFAULT_SELECTORS, {
      prompt: "Long task",
      signal: controller.signal,
      quietWithFooterMs: 40,
      quietWithoutFooterMs: 90
    });

    await sleep(60);
    controller.abort();

    await expect(promise).rejects.toMatchObject({
      code: "CANCELLED",
      partialText: "Partial answer"
    } satisfies Partial<GeminiDomError>);
    expect(stopClicked).toBe(true);
  });

  it("detects AUTH_REQUIRED and CHALLENGE_DETECTED without bypassing gates", () => {
    const authUrlDom = createGeminiDom(
      "<div>Sign in</div>",
      "https://accounts.google.com/v3/signin/identifier"
    );
    expect(
      detectPageIssue(
        authUrlDom.window.document,
        authUrlDom.window as unknown as Window,
        DEFAULT_SELECTORS
      )?.code
    ).toBe("AUTH_REQUIRED");

    const signInGateDom = createGeminiDom(`
      <a href="https://accounts.google.com/ServiceLogin">Sign in</a>
    `);
    expect(
      detectPageIssue(
        signInGateDom.window.document,
        signInGateDom.window as unknown as Window,
        DEFAULT_SELECTORS
      )?.code
    ).toBe("AUTH_REQUIRED");

    const challengeDom = createGeminiDom(`
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
      <iframe src="https://www.google.com/recaptcha/api2/anchor"></iframe>
    `);
    expect(
      detectPageIssue(
        challengeDom.window.document,
        challengeDom.window as unknown as Window,
        DEFAULT_SELECTORS
      )?.code
    ).toBe("CHALLENGE_DETECTED");
  });

  it("reads multi-turn chat history, stops generation, and inspects DOM selectors", () => {
    const dom = createGeminiDom(`
      <main>
        <user-query>First question</user-query>
        <model-response><message-content><p>First reply</p></message-content></model-response>
        <user-query>Second question</user-query>
        <model-response>
          <model-thoughts><p>Deep thought</p></model-thoughts>
          <message-content><p>Second reply</p></message-content>
          <message-actions><button aria-label="Copy">Copy</button></message-actions>
        </model-response>
        <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
        <button class="send-button stop" aria-label="Stop generating">Stop</button>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const allMessages = readChat(doc, win, DEFAULT_SELECTORS, { includeThoughts: true });
    expect(allMessages).toEqual([
      { role: "user", text: "First question" },
      { role: "model", text: "First reply" },
      { role: "user", text: "Second question" },
      { role: "model", text: "Second reply", thoughts: "Deep thought" }
    ]);

    const lastTwo = readChat(doc, win, DEFAULT_SELECTORS, { lastN: 2 });
    expect(lastTwo).toEqual([
      { role: "user", text: "Second question" },
      { role: "model", text: "Second reply" }
    ]);

    let stopped = false;
    doc.querySelector("button.stop")!.addEventListener("click", () => {
      stopped = true;
    });
    expect(stopGeneration(doc, win, DEFAULT_SELECTORS)).toEqual({ stopped: true });
    expect(stopped).toBe(true);

    const inspection = inspectDom(doc, win, DEFAULT_SELECTORS);
    expect(inspection.authRequired).toBe(false);
    expect(inspection.challengeDetected).toBe(false);
    expect(inspection.selectors.promptInput.visibleCount).toBe(1);
    expect(inspection.selectors.modelResponse.count).toBe(2);
    expect(inspection.selectors.stopButton.visibleCount).toBe(1);
  });
});
