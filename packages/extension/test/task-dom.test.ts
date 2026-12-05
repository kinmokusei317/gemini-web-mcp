import { DEFAULT_SELECTORS, parseGeminiTaskRef } from "@gemini-web-mcp/protocol";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { askGemini, GeminiDomError } from "../src/dom/gemini.js";
import {
  readGeminiTaskResult,
  readGeminiTaskStatus,
  startGeminiTask
} from "../src/dom/task.js";

function createDom(bodyHtml: string, url = "https://gemini.google.com/app"): JSDOM {
  return new JSDOM(
    `<!doctype html><html><head><title>Gemini</title></head><body>${bodyHtml}</body></html>`,
    { url }
  );
}

function taskHomeFixture(options?: {
  accountPath?: string;
  taskAlreadySelected?: boolean;
  omitTaskButton?: boolean;
  assignUrlOnSubmit?: boolean;
}): {
  dom: JSDOM;
  submitClicks: number;
  taskClicks: number;
  enterEvents: number;
} {
  const accountPath = options?.accountPath ?? "";
  const taskSelected = Boolean(options?.taskAlreadySelected);
  const dom = createDom(
    `
      <main id="app">
        <div id="mode-switch">
          <gem-segmented-button data-value="20"><button type="button" aria-pressed="${taskSelected ? "false" : "true"}">Chat</button></gem-segmented-button>
          ${options?.omitTaskButton ? "" : `<gem-segmented-button data-value="40"><button type="button" aria-pressed="${taskSelected ? "true" : "false"}">Task</button></gem-segmented-button>`}
        </div>
        <input-area-v2>
          <rich-textarea>
            <div class="ql-editor" contenteditable="true" role="textbox" data-placeholder="${taskSelected ? "Describe task" : "Ask Gemini"}"></div>
          </rich-textarea>
          <button type="button" class="task-submit" aria-label="Submit">Submit</button>
        </input-area-v2>
      </main>
    `,
    `https://gemini.google.com${accountPath}/app`
  );
  const doc = dom.window.document;
  const chatWrapper = doc.querySelector('gem-segmented-button[data-value="20"]')!;
  const taskWrapper = doc.querySelector('gem-segmented-button[data-value="40"]');
  const chatButton = chatWrapper.querySelector("button")!;
  const taskButton = taskWrapper?.querySelector("button");
  const editor = doc.querySelector('[contenteditable="true"]')!;
  const submit = doc.querySelector("button.task-submit") as HTMLButtonElement;
  let submitClicks = 0;
  let taskClicks = 0;
  let enterEvents = 0;

  taskButton?.addEventListener("click", () => {
    taskClicks += 1;
    taskButton.setAttribute("aria-pressed", "true");
    chatButton.setAttribute("aria-pressed", "false");
    editor.setAttribute("data-placeholder", "Describe task");
  });
  chatButton.addEventListener("click", () => {
    chatButton.setAttribute("aria-pressed", "true");
    taskButton?.setAttribute("aria-pressed", "false");
    editor.setAttribute("data-placeholder", "Ask Gemini");
  });
  editor.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key === "Enter") {
      enterEvents += 1;
    }
  });
  submit.addEventListener("click", () => {
    submitClicks += 1;
    if (options?.assignUrlOnSubmit !== false) {
      dom.window.history.pushState({}, "", `${accountPath}/app/task123`);
    }
  });

  return {
    dom,
    get submitClicks() {
      return submitClicks;
    },
    get taskClicks() {
      return taskClicks;
    },
    get enterEvents() {
      return enterEvents;
    }
  };
}

function syntheticTaskThreadFixture(options: {
  sidebarLabel?: string;
  chromeLabel?: string;
  includeResult?: boolean;
  url?: string;
}): JSDOM {
  const url = options.url ?? "https://gemini.google.com/app/task123";
  const sidebar = options.sidebarLabel
    ? `<bard-sidenav><div class="thread-row"><a href="/app/task123">Synthetic task thread</a><span class="status-icon" aria-label="${options.sidebarLabel}">${options.sidebarLabel}</span></div></bard-sidenav>`
    : "";
  const chrome = options.chromeLabel
    ? `<div data-testid="synthetic-task-progress-chip" data-fixture="synthetic"><button type="button" aria-label="${options.chromeLabel}">${options.chromeLabel}</button></div>`
    : "";
  return createDom(
    `
      ${sidebar}
      <main>
        ${chrome}
        <user-query><div class="query-text"><p class="query-text-line">Synthetic task prompt</p></div></user-query>
        <model-response><message-content><p>${options.includeResult === false ? "" : "Synthetic final task result"}</p></message-content></model-response>
      </main>
    `,
    url
  );
}

describe("Gemini task reference validation", () => {
  it("accepts only exact HTTPS Gemini task thread routes and preserves the account scope", () => {
    expect(parseGeminiTaskRef("https://gemini.google.com/app/task123")).toMatchObject({
      accountPath: "",
      threadId: "task123",
      canonicalUrl: "https://gemini.google.com/app/task123"
    });
    expect(parseGeminiTaskRef("https://gemini.google.com/u/2/app/task123?x=1#y")).toMatchObject({
      accountPath: "/u/2",
      threadId: "task123",
      canonicalUrl: "https://gemini.google.com/u/2/app/task123"
    });

    for (const invalid of [
      "http://gemini.google.com/app/task123",
      "https://gemini.google.com.evil.example/app/task123",
      "https://gemini.google.com/tasks/task123",
      "https://gemini.google.com/app",
      "https://gemini.google.com/u/2/app",
      "task123",
      "https://gemini.google.com/u/x/app/task123",
      "https://gemini.google.com/app/task123/extra",
      "https://user@gemini.google.com/app/task123",
      "https://user:pass@gemini.google.com/app/task123",
      "https://gemini.google.com:444/app/task123",
      "https://gemini.google.com/app/task%3123",
      "https://gemini.google.com/app/task%2F123",
      "https://gemini.google.com/app/task.123",
      "https://gemini.google.com/app/task+123"
    ]) {
      expect(parseGeminiTaskRef(invalid)).toBeNull();
    }
  });
});

describe("Gemini Web task start DOM automation", () => {
  it("selects the observed Task mode, verifies it, submits exactly once, and returns the assigned account-scoped thread URL", async () => {
    const fixture = taskHomeFixture({ accountPath: "/u/1" });
    const win = fixture.dom.window as unknown as Window;

    const result = await startGeminiTask(
      fixture.dom.window.document,
      win,
      DEFAULT_SELECTORS,
      {
        prompt: "Plan a synthetic errand",
        modeWaitTimeoutMs: 200,
        threadWaitTimeoutMs: 300
      }
    );

    expect(result).toMatchObject({
      submission: "acknowledged",
      state: "queued",
      taskRef: "https://gemini.google.com/u/1/app/task123",
      threadId: "task123"
    });
    expect(fixture.taskClicks).toBe(1);
    expect(fixture.submitClicks).toBe(1);
    expect(fixture.enterEvents).toBe(0);
  });

  it("does not retry, press Enter, or invent a reference when the single submit acknowledgement is ambiguous", async () => {
    const fixture = taskHomeFixture({ assignUrlOnSubmit: false });
    const result = await startGeminiTask(
      fixture.dom.window.document,
      fixture.dom.window as unknown as Window,
      DEFAULT_SELECTORS,
      {
        prompt: "Ambiguous synthetic task",
        modeWaitTimeoutMs: 200,
        threadWaitTimeoutMs: 120
      }
    );

    expect(result.submission).toBe("ambiguous");
    expect(result.state).toBe("unknown");
    expect(result.taskRef).toBeUndefined();
    expect(result.manualCheck).toContain("Do not retry automatically");
    expect(fixture.submitClicks).toBe(1);
    expect(fixture.enterEvents).toBe(0);
  });

  it("fails closed without typing or clicking submit when the observed Task control is unavailable", async () => {
    const fixture = taskHomeFixture({ omitTaskButton: true });
    const editor = fixture.dom.window.document.querySelector('[contenteditable="true"]')!;

    await expect(
      startGeminiTask(
        fixture.dom.window.document,
        fixture.dom.window as unknown as Window,
        DEFAULT_SELECTORS,
        { prompt: "Should not be typed", modeWaitTimeoutMs: 80 }
      )
    ).rejects.toMatchObject({ code: "TASK_UNSUPPORTED" } satisfies Partial<GeminiDomError>);

    expect((editor.textContent ?? "").trim()).toBe("");
    expect(fixture.submitClicks).toBe(0);
  });

  it("chat submission also fails closed when a task editor appears with an unrecognized Task control variant", async () => {
    const fixture = taskHomeFixture({ taskAlreadySelected: true });
    fixture.dom.window.document
      .querySelector('gem-segmented-button[data-value="40"]')!
      .setAttribute("data-value", "41");

    await expect(
      askGemini(
        fixture.dom.window.document,
        fixture.dom.window as unknown as Window,
        DEFAULT_SELECTORS,
        { prompt: "Must not submit", submitVerifyTimeoutMs: 50 }
      )
    ).rejects.toMatchObject({ code: "TASK_AMBIGUOUS" } satisfies Partial<GeminiDomError>);
    expect(fixture.submitClicks).toBe(0);
  });

  it("does not use a Submit control outside the recognized composer container", async () => {
    const fixture = taskHomeFixture();
    const doc = fixture.dom.window.document;
    const composer = doc.querySelector("input-area-v2")!;
    const submit = doc.querySelector("button.task-submit")!;
    composer.removeChild(submit);
    doc.body.appendChild(submit);

    await expect(
      startGeminiTask(doc, fixture.dom.window as unknown as Window, DEFAULT_SELECTORS, {
        prompt: "Must not submit",
        timeoutMs: 50,
        modeWaitTimeoutMs: 50,
        threadWaitTimeoutMs: 50
      })
    ).rejects.toMatchObject({ code: "TASK_UNSUPPORTED" } satisfies Partial<GeminiDomError>);
    expect(fixture.submitClicks).toBe(0);
  });

  it("waits for the unique composer Submit candidate to become enabled after typing", async () => {
    const fixture = taskHomeFixture();
    const doc = fixture.dom.window.document;
    const submit = doc.querySelector("button.task-submit") as HTMLButtonElement;
    submit.disabled = true;
    const editor = doc.querySelector('[contenteditable="true"]')!;
    editor.addEventListener("input", () => {
      setTimeout(() => {
        submit.disabled = false;
      }, 0);
    });

    const result = await startGeminiTask(doc, fixture.dom.window as unknown as Window, DEFAULT_SELECTORS, {
      prompt: "Task draft",
      timeoutMs: 500,
      modeWaitTimeoutMs: 100,
      threadWaitTimeoutMs: 100
    });
    expect(result.submission).toBe("acknowledged");
    expect(fixture.submitClicks).toBe(1);
  });

  it("re-verifies Task mode after typing and refuses submission if the mode flips back to Chat", async () => {
    const fixture = taskHomeFixture({});
    const doc = fixture.dom.window.document;
    const editor = doc.querySelector('[contenteditable="true"]')!;
    const chatButton = doc.querySelector('gem-segmented-button[data-value="20"] button')!;
    editor.addEventListener("input", () => {
      (chatButton as HTMLElement).click();
    });

    await expect(
      startGeminiTask(doc, fixture.dom.window as unknown as Window, DEFAULT_SELECTORS, {
        prompt: "Must not be submitted in Chat mode",
        modeWaitTimeoutMs: 200,
        threadWaitTimeoutMs: 120
      })
    ).rejects.toMatchObject({ code: "TASK_MODE_ACTIVE" } satisfies Partial<GeminiDomError>);

    expect(fixture.submitClicks).toBe(0);
    expect(fixture.enterEvents).toBe(0);
  });

  it("existing chat submission refuses a positively detected Task-mode editor before any click", async () => {
    const fixture = taskHomeFixture({ taskAlreadySelected: true });

    await expect(
      askGemini(
        fixture.dom.window.document,
        fixture.dom.window as unknown as Window,
        DEFAULT_SELECTORS,
        { prompt: "Chat prompt that must not become a task", submitVerifyTimeoutMs: 80 }
      )
    ).rejects.toMatchObject({ code: "TASK_MODE_ACTIVE" } satisfies Partial<GeminiDomError>);

    expect(fixture.submitClicks).toBe(0);
    expect(fixture.enterEvents).toBe(0);
  });
});

describe("synthetic Gemini task lifecycle fixtures", () => {
  it("maps documented scoped labels to running, completed, and needs_confirmation states without clicking controls", async () => {
    const cases = [
      { label: "In progress", state: "running" },
      { label: "Ready", state: "completed" },
      { label: "Needs attention", state: "needs_confirmation" }
    ] as const;

    for (const testCase of cases) {
      const dom = syntheticTaskThreadFixture({
        sidebarLabel: testCase.label,
        chromeLabel: testCase.label
      });
      let clicks = 0;
      for (const button of Array.from(dom.window.document.querySelectorAll("button"))) {
        button.addEventListener("click", () => {
          clicks += 1;
        });
      }
      const status = await readGeminiTaskStatus(
        dom.window.document,
        dom.window as unknown as Window,
        DEFAULT_SELECTORS,
        { taskRef: "https://gemini.google.com/app/task123" }
      );
      expect(status.state).toBe(testCase.state);
      expect(status.evidence.length).toBeGreaterThan(0);
      expect(clicks).toBe(0);
    }
  });

  it("recognizes synthetic queued and failed labels but reports conflicting evidence as unknown", async () => {
    const queuedDom = syntheticTaskThreadFixture({ chromeLabel: "Queued" });
    const queued = await readGeminiTaskStatus(
      queuedDom.window.document,
      queuedDom.window as unknown as Window,
      DEFAULT_SELECTORS,
      { taskRef: "https://gemini.google.com/app/task123" }
    );
    expect(queued.state).toBe("queued");

    const failedDom = syntheticTaskThreadFixture({ chromeLabel: "Failed" });
    const failed = await readGeminiTaskStatus(
      failedDom.window.document,
      failedDom.window as unknown as Window,
      DEFAULT_SELECTORS,
      { taskRef: "https://gemini.google.com/app/task123" }
    );
    expect(failed.state).toBe("failed");

    const conflictDom = syntheticTaskThreadFixture({
      sidebarLabel: "In progress",
      chromeLabel: "Ready"
    });
    const conflict = await readGeminiTaskStatus(
      conflictDom.window.document,
      conflictDom.window as unknown as Window,
      DEFAULT_SELECTORS,
      { taskRef: "https://gemini.google.com/app/task123" }
    );
    expect(conflict.state).toBe("unknown");
    expect(conflict.evidence.some((item) => item.kind === "conflict")).toBe(true);
  });

  it("returns a result only after positive completion evidence scoped to the exact task thread", async () => {
    const runningDom = syntheticTaskThreadFixture({ chromeLabel: "In progress" });
    const running = await readGeminiTaskResult(
      runningDom.window.document,
      runningDom.window as unknown as Window,
      DEFAULT_SELECTORS,
      { taskRef: "https://gemini.google.com/app/task123" }
    );
    expect(running.state).toBe("running");
    expect(running.resultStatus).toBe("withheld_not_complete");
    expect(running.result).toBeUndefined();

    const completedDom = syntheticTaskThreadFixture({ chromeLabel: "Ready" });
    const completed = await readGeminiTaskResult(
      completedDom.window.document,
      completedDom.window as unknown as Window,
      DEFAULT_SELECTORS,
      { taskRef: "https://gemini.google.com/app/task123" }
    );
    expect(completed.state).toBe("completed");
    expect(completed.resultStatus).toBe("returned");
    expect(completed.result).toBe("Synthetic final task result");
  });

  it("does not use response text or buttons inside conversation content as task state evidence", async () => {
    const dom = createDom(
      `
        <main>
          <user-query><div class="query-text"><p class="query-text-line">Synthetic prompt</p></div></user-query>
          <model-response><message-content><p>Ready</p><button type="button" aria-label="In progress">In progress</button></message-content></model-response>
        </main>
      `,
      "https://gemini.google.com/app/task123"
    );
    const status = await readGeminiTaskStatus(
      dom.window.document,
      dom.window as unknown as Window,
      DEFAULT_SELECTORS,
      { taskRef: "https://gemini.google.com/app/task123", timeoutMs: 50 }
    );
    expect(status.state).toBe("unknown");
    expect(status.evidence).toEqual([]);
  });

  it("ignores broad main/header text and sidebar thread titles that merely say Ready", async () => {
    const broadDom = createDom(
      `
        <bard-sidenav><div class="thread-row"><a href="/app/task123">Ready</a></div></bard-sidenav>
        <header><div>Ready</div></header>
        <main><div><span>Ready</span></div><user-query><div class="query-text"><p class="query-text-line">Synthetic prompt</p></div></user-query></main>
      `,
      "https://gemini.google.com/app/task123"
    );
    const status = await readGeminiTaskStatus(
      broadDom.window.document,
      broadDom.window as unknown as Window,
      DEFAULT_SELECTORS,
      { taskRef: "https://gemini.google.com/app/task123", timeoutMs: 50 }
    );
    expect(status.state).toBe("unknown");
    expect(status.evidence).toEqual([]);
  });

  it("rejects wrong-account or different-thread references before reading task state", async () => {
    const dom = syntheticTaskThreadFixture({ chromeLabel: "Ready" });
    await expect(
      readGeminiTaskStatus(
        dom.window.document,
        dom.window as unknown as Window,
        DEFAULT_SELECTORS,
        { taskRef: "https://gemini.google.com/u/1/app/task123" }
      )
    ).rejects.toMatchObject({ code: "TASK_REF_INVALID" } satisfies Partial<GeminiDomError>);

    await expect(
      readGeminiTaskStatus(
        dom.window.document,
        dom.window as unknown as Window,
        DEFAULT_SELECTORS,
        { taskRef: "https://gemini.google.com/app/other456" }
      )
    ).rejects.toMatchObject({ code: "TASK_REF_INVALID" } satisfies Partial<GeminiDomError>);
  });
});
