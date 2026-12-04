import { DEFAULT_SELECTORS } from "@gemini-web-mcp/protocol";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  GeminiDomError,
  askGemini,
  detectPageIssue,
  extractUserQueryText,
  inspectDom,
  readChat,
  readChatWhenReady,
  setPromptText,
  startNewChat,
  stopGeneration
} from "../src/dom/gemini.js";

function createGeminiDom(
  bodyHtml: string,
  url = "https://gemini.google.com/app"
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

  it("ignores share/export buttons and clicks gem-icon-button submit inside input-area-v2", async () => {
    const dom = createGeminiDom(`
      <main id="chat">
        <user-query>
          <div class="query-text">
            <h5 class="cdk-visually-hidden screen-reader-user-query-label">말씀하신 내용 이전 질문</h5>
            <p class="query-text-line" aria-hidden="true">이전 질문</p>
          </div>
        </user-query>
        <model-response>
          <message-content><p>이전 답변</p></message-content>
          <message-actions>
            <button aria-label="공유 및 내보내기">공유 및 내보내기</button>
          </message-actions>
        </model-response>
        <input-area-v2>
          <rich-textarea>
            <div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div>
          </rich-textarea>
          <div class="trailing-actions-wrapper"></div>
        </input-area-v2>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const chat = doc.getElementById("chat")!;
    const editor = doc.querySelector("div.ql-editor")!;
    const trailing = doc.querySelector(".trailing-actions-wrapper")!;

    // When the prompt box is empty, inspectDom must not treat "공유 및 내보내기" as sendButton.
    const emptyInspection = inspectDom(doc, win, DEFAULT_SELECTORS);
    expect(emptyInspection.selectors.sendButton.visibleCount).toBe(0);
    expect(emptyInspection.selectors.sendButton.matchedSelector).toBeNull();

    let shareClicked = false;
    doc.querySelector('button[aria-label="공유 및 내보내기"]')!.addEventListener("click", () => {
      shareClicked = true;
    });

    let sendBtn: HTMLButtonElement | null = null;
    editor.addEventListener("input", () => {
      if (sendBtn || !(editor.textContent ?? "").trim()) {
        return;
      }
      const container = doc.createElement("div");
      container.setAttribute("data-test-id", "send-button-container");
      const gemBtn = doc.createElement("gem-icon-button");
      gemBtn.className = "send-button submit";
      sendBtn = doc.createElement("button");
      sendBtn.setAttribute("aria-label", "메시지 보내기");
      sendBtn.innerHTML = `<gem-icon><mat-icon fonticon="arrow_upward"></mat-icon></gem-icon>`;
      sendBtn.addEventListener("click", () => {
        gemBtn.className = "send-button stop";
        sendBtn!.setAttribute("aria-label", "대답 생성 중지");
        const uq = doc.createElement("user-query");
        uq.innerHTML = `<div class="query-text"><p class="query-text-line" aria-hidden="true">${editor.textContent}</p></div>`;
        chat.insertBefore(uq, doc.querySelector("input-area-v2")!);
        editor.replaceChildren();
        const mr = doc.createElement("model-response");
        mr.innerHTML = `<message-content><div class="markdown"><p>실제 전송됨</p></div></message-content>`;
        chat.insertBefore(mr, doc.querySelector("input-area-v2")!);
        setTimeout(() => {
          container.remove();
        }, 30);
      });
      gemBtn.appendChild(sendBtn);
      container.appendChild(gemBtn);
      trailing.appendChild(container);
    });

    const result = await askGemini(doc, win, DEFAULT_SELECTORS, {
      prompt: "새 질문",
      quietWithFooterMs: 40,
      quietWithoutFooterMs: 80
    });

    expect(shareClicked).toBe(false);
    expect(result.answer).toBe("실제 전송됨");
  });

  it("completes when occluded window leaves markdown aria-busy=true without footer", async () => {
    const dom = createGeminiDom(`
      <main id="chat">
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <div class="trailing-actions-wrapper">
            <div data-test-id="send-button-container">
              <gem-icon-button class="send-button submit">
                <button aria-label="메시지 보내기">보내기</button>
              </gem-icon-button>
            </div>
          </div>
        </input-area-v2>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const chat = doc.getElementById("chat")!;
    const gemBtn = doc.querySelector("gem-icon-button")!;
    const btn = doc.querySelector("button")!;

    btn.addEventListener("click", () => {
      gemBtn.className = "send-button stop";
      btn.setAttribute("aria-label", "대답 생성 중지");
      const mr = doc.createElement("model-response");
      mr.innerHTML = `
        <thinking-overlay>
          <div data-test-id="thinking-overlay-content"><span>Step A: planning</span></div>
        </thinking-overlay>
        <message-content>
          <div class="markdown animate" aria-busy="true"><p>Occluded answer.</p></div>
        </message-content>
      `;
      chat.insertBefore(mr, doc.querySelector("input-area-v2")!);
      setTimeout(() => {
        // Stop button disappears, but markdown aria-busy="true" remains frozen and no footer mounts.
        gemBtn.className = "send-button submit";
        btn.setAttribute("aria-label", "메시지 보내기");
      }, 30);
    });

    const result = await askGemini(doc, win, DEFAULT_SELECTORS, {
      prompt: "Occluded test",
      includeThoughts: true,
      quietWithFooterMs: 40,
      quietWithoutFooterMs: 90
    });

    expect(result.answer).toBe("Occluded answer.");
    expect(result.thoughts).toBe("Step A: planning");
  });

  it("handles 3-turn conversations even when turn 1 retains stale markdown aria-busy=true", async () => {
    const dom = createGeminiDom(`
      <main id="chat">
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <div class="trailing-actions-wrapper">
            <div data-test-id="send-button-container">
              <gem-icon-button class="send-button submit">
                <button aria-label="메시지 보내기">보내기</button>
              </gem-icon-button>
            </div>
          </div>
        </input-area-v2>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const chat = doc.getElementById("chat")!;
    const editor = doc.querySelector("div.ql-editor")!;
    const gemBtn = doc.querySelector("gem-icon-button")!;
    const btn = doc.querySelector("button")!;
    const inputArea = doc.querySelector("input-area-v2")!;
    let turn = 0;

    btn.addEventListener("click", () => {
      turn += 1;
      const myTurn = turn;
      const promptText = (editor.textContent ?? "").trim();
      gemBtn.className = "send-button stop";
      btn.setAttribute("aria-label", "대답 생성 중지");

      const uq = doc.createElement("user-query");
      uq.innerHTML = `<div class="query-text"><h5 class="cdk-visually-hidden screen-reader-user-query-label">말씀하신 내용 ${promptText}</h5><p class="query-text-line" aria-hidden="true">${promptText}</p></div>`;
      chat.insertBefore(uq, inputArea);
      editor.replaceChildren();

      const mr = doc.createElement("model-response");
      mr.innerHTML = `<message-content><div class="markdown animate" aria-busy="true"><p>Reply ${myTurn}</p></div></message-content>`;
      chat.insertBefore(mr, inputArea);

      setTimeout(() => {
        gemBtn.className = "send-button submit";
        btn.setAttribute("aria-label", "메시지 보내기");
        if (myTurn > 1) {
          mr.querySelector(".markdown")!.setAttribute("aria-busy", "false");
          const footer = doc.createElement("div");
          footer.className = "response-footer complete";
          mr.appendChild(footer);
        }
      }, 25);
    });

    const opts = { quietWithFooterMs: 40, quietWithoutFooterMs: 80 };
    const r1 = await askGemini(doc, win, DEFAULT_SELECTORS, { prompt: "Turn 1", ...opts });
    const r2 = await askGemini(doc, win, DEFAULT_SELECTORS, { prompt: "Turn 2", ...opts });
    const r3 = await askGemini(doc, win, DEFAULT_SELECTORS, { prompt: "Turn 3", ...opts });

    expect(r1.answer).toBe("Reply 1");
    expect(r2.answer).toBe("Reply 2");
    expect(r3.answer).toBe("Reply 3");

    const history = readChat(doc, win, DEFAULT_SELECTORS);
    expect(history).toEqual([
      { role: "user", text: "Turn 1" },
      { role: "model", text: "Reply 1" },
      { role: "user", text: "Turn 2" },
      { role: "model", text: "Reply 2" },
      { role: "user", text: "Turn 3" },
      { role: "model", text: "Reply 3" }
    ]);
  });

  it("throws SUBMIT_FAILED when send and Enter do not start a turn, and GEMINI_ERROR on error replies", async () => {
    const stuckDom = createGeminiDom(`
      <input-area-v2>
        <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
        <button class="send-button" aria-label="Send message">Send</button>
      </input-area-v2>
    `);
    await expect(
      askGemini(stuckDom.window.document, stuckDom.window as unknown as Window, DEFAULT_SELECTORS, {
        prompt: "Ignored prompt",
        submitVerifyTimeoutMs: 120
      })
    ).rejects.toMatchObject({ code: "SUBMIT_FAILED" } satisfies Partial<GeminiDomError>);

    const errDom = createGeminiDom(`
      <main id="chat">
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <button class="send-button" aria-label="Send message">Send</button>
        </input-area-v2>
      </main>
    `);
    const errDoc = errDom.window.document;
    const errWin = errDom.window as unknown as Window;
    errDoc.querySelector("button.send-button")!.addEventListener("click", () => {
      const mr = errDoc.createElement("model-response");
      mr.innerHTML = `<message-content><p>죄송합니다. 문제가 발생했습니다. 요청을 다시 시도해 주세요.</p></message-content>`;
      errDoc.getElementById("chat")!.appendChild(mr);
    });
    await expect(
      askGemini(errDoc, errWin, DEFAULT_SELECTORS, {
        prompt: "Trigger error",
        quietWithFooterMs: 30,
        quietWithoutFooterMs: 60
      })
    ).rejects.toMatchObject({ code: "GEMINI_ERROR" } satisfies Partial<GeminiDomError>);
  });

  it("strips screen-reader prefix, waits for history in readChatWhenReady, and starts new chat", async () => {
    const dom = createGeminiDom(`<main id="chat"></main>`, "https://gemini.google.com/u/1/app/abc123");
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const chat = doc.getElementById("chat")!;

    setTimeout(() => {
      chat.innerHTML = `
        <user-query>
          <div class="query-text">
            <h5 class="cdk-visually-hidden screen-reader-user-query-label">말씀하신 내용 Line 1</h5>
            <p class="query-text-line" aria-hidden="true">Line 1</p>
            <p class="query-text-line" aria-hidden="true">Line 2</p>
          </div>
        </user-query>
        <model-response><message-content><p>Saved reply</p></message-content></model-response>
      `;
    }, 60);

    const messages = await readChatWhenReady(doc, win, DEFAULT_SELECTORS, {
      historyWaitTimeoutMs: 500
    });
    expect(messages).toEqual([
      { role: "user", text: "Line 1\nLine 2" },
      { role: "model", text: "Saved reply" }
    ]);
    expect(extractUserQueryText(doc.querySelector("user-query")!)).toBe("Line 1\nLine 2");

    // Add a visible New Chat button and simulate switching to /u/1/app.
    const newChatWrap = doc.createElement("div");
    newChatWrap.setAttribute("data-test-id", "new-chat-button");
    const newChatBtn = doc.createElement("button");
    newChatBtn.setAttribute("aria-label", "새 채팅");
    newChatBtn.addEventListener("click", () => {
      chat.replaceChildren();
      win.history.pushState({}, "", "/u/1/app");
    });
    newChatWrap.appendChild(newChatBtn);
    doc.body.appendChild(newChatWrap);

    const newChatResult = await startNewChat(doc, win, DEFAULT_SELECTORS, 500);
    expect(newChatResult).toEqual({ clicked: true, ready: true });
    expect(await startNewChat(doc, win, DEFAULT_SELECTORS, 500)).toEqual({
      clicked: false,
      ready: true
    });
  });

  it("completes when occluded window freezes stop button and markdown animation after thinking dots clear", async () => {
    const dom = createGeminiDom(`
      <main id="chat">
        <input-area-v2>
          <rich-textarea><div class="ql-editor" contenteditable="true" role="textbox"></div></rich-textarea>
          <div class="trailing-actions-wrapper">
            <div data-test-id="send-button-container">
              <gem-icon-button class="send-button submit">
                <button aria-label="메시지 보내기">보내기</button>
              </gem-icon-button>
            </div>
          </div>
        </input-area-v2>
      </main>
    `);
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const chat = doc.getElementById("chat")!;
    const gemBtn = doc.querySelector("gem-icon-button")!;
    const btn = doc.querySelector("button")!;
    let settled = false;

    btn.addEventListener("click", () => {
      gemBtn.className = "send-button stop";
      btn.setAttribute("aria-label", "대답 생성 중지");
      const mr = doc.createElement("model-response");
      mr.innerHTML = `
        <thinking-overlay>
          <thinking-dots-animation><span>...</span></thinking-dots-animation>
        </thinking-overlay>
        <message-content>
          <div class="markdown animate" aria-busy="true"><p>RECOVERED</p></div>
        </message-content>
      `;
      chat.insertBefore(mr, doc.querySelector("input-area-v2")!);

      // Clear thinking-dots-animation after 180 ms while keeping stop button and markdown animate frozen.
      setTimeout(() => {
        expect(settled).toBe(false);
        mr.querySelector("thinking-dots-animation")?.remove();
      }, 180);
    });

    const result = await askGemini(doc, win, DEFAULT_SELECTORS, {
      prompt: "Frozen stop test",
      quietWithFooterMs: 40,
      quietWithoutFooterMs: 80,
      quietWithFrozenStopMs: 120
    });
    settled = true;

    expect(result.answer).toBe("RECOVERED");
  });
});
