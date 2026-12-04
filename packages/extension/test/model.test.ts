import { DEFAULT_SELECTORS } from "@gemini-web-mcp/protocol";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  GeminiDomError,
  askGemini,
  listModelsFromDom,
  selectModelInDom
} from "../src/dom/gemini.js";

function setupIntegratedModeDom(options?: { disableDeepThink?: boolean }): JSDOM {
  const dom = new JSDOM(
    `<!doctype html>
    <html>
      <head><title>Gemini</title></head>
      <body>
        <main id="app">
          <input-area-v2>
            <rich-textarea>
              <div class="ql-editor" contenteditable="true" role="textbox"></div>
            </rich-textarea>
            <bard-mode-switcher>
              <div data-test-id="bard-mode-menu-button">
                <button class="input-area-switch" aria-haspopup="menu" aria-expanded="false">
                  <span>빠른 모드</span>
                  <mat-icon>arrow_drop_down</mat-icon>
                </button>
              </div>
            </bard-mode-switcher>
            <button class="send-button" aria-label="보내기">보내기</button>
          </input-area-v2>
        </main>
      </body>
    </html>`,
    { url: "https://gemini.google.com/app" }
  );

  const doc = dom.window.document;
  const trigger = doc.querySelector("button.input-area-switch")!;
  let activeModel = "빠른 모드";

  const models = [
    { id: "fast", title: "빠른 모드", desc: "일상 질문에 빠르게 응답", disabled: false },
    { id: "thinking", title: "사고 모드", desc: "복잡한 추론과 분석", disabled: false },
    { id: "pro", title: "Pro", desc: "고성능 추론과 코딩", disabled: false },
    {
      id: "deep",
      title: "Deep Think",
      desc: "최대 깊이 추론",
      disabled: Boolean(options?.disableDeepThink)
    }
  ];

  const closeOverlay = (): void => {
    doc.querySelector(".cdk-overlay-container")?.remove();
    trigger.setAttribute("aria-expanded", "false");
  };

  const openOverlay = (): void => {
    closeOverlay();
    trigger.setAttribute("aria-expanded", "true");
    const overlay = doc.createElement("div");
    overlay.className = "cdk-overlay-container";
    const panel = doc.createElement("div");
    panel.className = "mat-mdc-menu-panel";
    panel.setAttribute("role", "menu");

    for (const item of models) {
      const btn = doc.createElement("button");
      btn.className = "bard-mode-list-button";
      btn.setAttribute("role", "menuitemradio");
      btn.setAttribute("data-test-id", `bard-mode-option-${item.id}`);
      const selected = item.title === activeModel;
      btn.setAttribute("aria-checked", selected ? "true" : "false");
      if (item.disabled) {
        btn.setAttribute("aria-disabled", "true");
        btn.disabled = true;
      }
      btn.innerHTML = `<span class="mode-title">${item.title}</span><span class="mode-desc">${item.desc}</span>${
        selected ? "<mat-icon>check</mat-icon>" : ""
      }`;
      btn.addEventListener("click", () => {
        if (item.disabled) {
          return;
        }
        activeModel = item.title;
        trigger.querySelector("span")!.textContent = item.title;
        closeOverlay();
      });
      panel.appendChild(btn);
    }

    overlay.appendChild(panel);
    doc.body.appendChild(overlay);
  };

  trigger.addEventListener("click", () => {
    if (doc.querySelector(".mat-mdc-menu-panel")) {
      closeOverlay();
    } else {
      openOverlay();
    }
  });

  doc.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeOverlay();
    }
  });

  return dom;
}

describe("Gemini Web model and thinking-level selection", () => {
  it("lists integrated Korean mode options and closes the menu afterward", async () => {
    const dom = setupIntegratedModeDom();
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const listed = await listModelsFromDom(doc, win, DEFAULT_SELECTORS, {
      menuWaitTimeoutMs: 200
    });

    expect(listed.currentModel).toBe("빠른 모드");
    expect(listed.hasSeparateThinkingControl).toBe(false);
    expect(listed.models.map((m) => m.title)).toEqual([
      "빠른 모드",
      "사고 모드",
      "Pro",
      "Deep Think"
    ]);
    expect(doc.querySelector(".mat-mdc-menu-panel")).toBeNull();
  });

  it("matches English aliases, Gemini model strings, and Korean labels", async () => {
    const dom = setupIntegratedModeDom();
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const proRes = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "gemini-2.5-pro" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(proRes.selectedModel).toBe("Pro");

    const flashRes = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "gemini-2.5-flash" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(flashRes.selectedModel).toBe("빠른 모드");

    const koreanRes = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "사고 모드" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(koreanRes.selectedModel).toBe("사고 모드");
  });

  it("maps thinkingLevel onto integrated mode menu when no separate control exists", async () => {
    const dom = setupIntegratedModeDom();
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const low = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { thinkingLevel: "low" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(low.selectedModel).toBe("빠른 모드");
    expect(low.thinkingLevelApplied).toBe(true);

    const medium = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { thinkingLevel: "medium" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(medium.selectedModel).toBe("사고 모드");
    expect(medium.thinkingLevelApplied).toBe(true);

    const high = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { thinkingLevel: "high" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(high.selectedModel).toBe("Pro");
    expect(high.thinkingLevelApplied).toBe(true);

    const max = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { thinkingLevel: "xhigh" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(max.selectedModel).toBe("Deep Think");
    expect(max.thinkingLevelApplied).toBe(true);

    const both = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "Pro", thinkingLevel: "low" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(both.selectedModel).toBe("Pro");
    expect(both.thinkingLevelApplied).toBe(false);
    expect(both.note).toContain("no separate thinking-level control");
  });

  it("supports separate inline radiogroup and dropdown thinking controls", async () => {
    const dom = new JSDOM(
      `<!doctype html>
      <html>
        <body>
          <input-area-v2>
            <rich-textarea>
              <div class="ql-editor" contenteditable="true" role="textbox"></div>
            </rich-textarea>
            <bard-mode-switcher>
              <button data-test-id="bard-mode-menu-button" class="input-area-switch">
                <span>Flash</span>
              </button>
            </bard-mode-switcher>
            <div role="radiogroup" aria-label="Thinking level">
              <button role="radio" aria-checked="true">낮음</button>
              <button role="radio" aria-checked="false">보통</button>
              <button role="radio" aria-checked="false">높음</button>
              <button role="radio" aria-checked="false">최대</button>
            </div>
          </input-area-v2>
        </body>
      </html>`,
      { url: "https://gemini.google.com/app" }
    );

    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const trigger = doc.querySelector('[data-test-id="bard-mode-menu-button"]')!;

    trigger.addEventListener("click", () => {
      const panel = doc.createElement("div");
      panel.className = "mat-mdc-menu-panel";
      panel.setAttribute("role", "menu");
      for (const title of ["Flash", "Pro"]) {
        const opt = doc.createElement("button");
        opt.className = "bard-mode-list-button";
        opt.setAttribute("role", "menuitemradio");
        opt.textContent = title;
        opt.addEventListener("click", () => {
          trigger.querySelector("span")!.textContent = title;
          panel.remove();
        });
        panel.appendChild(opt);
      }
      doc.body.appendChild(panel);
    });

    const radios = Array.from(doc.querySelectorAll('[role="radio"]'));
    for (const radio of radios) {
      radio.addEventListener("click", () => {
        for (const r of radios) {
          r.setAttribute("aria-checked", r === radio ? "true" : "false");
        }
      });
    }

    const res = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "gemini-2.5-pro", thinkingLevel: "xhigh" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(res.selectedModel).toBe("Pro");
    expect(res.selectedThinkingLevel).toBe("최대");
    expect(res.thinkingLevelApplied).toBe(true);
    expect(radios[3]?.getAttribute("aria-checked")).toBe("true");
  });

  it("supports separate thinking-level dropdown and Deep Think toolbar toggle", async () => {
    const dom = new JSDOM(
      `<!doctype html>
      <html>
        <body>
          <input-area-v2>
            <bard-mode-switcher>
              <button data-test-id="bard-mode-menu-button">Pro</button>
            </bard-mode-switcher>
            <button data-test-id="thinking-level-button" aria-label="Thinking level">Medium</button>
            <button data-test-id="deep-think-toggle" aria-label="Deep Think" aria-pressed="false">Deep Think</button>
          </input-area-v2>
        </body>
      </html>`,
      { url: "https://gemini.google.com/app" }
    );

    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const modeBtn = doc.querySelector('[data-test-id="bard-mode-menu-button"]')!;
    const thinkingBtn = doc.querySelector('[data-test-id="thinking-level-button"]')!;
    const deepThinkBtn = doc.querySelector('[data-test-id="deep-think-toggle"]')!;

    modeBtn.addEventListener("click", () => {
      const panel = doc.createElement("div");
      panel.className = "mat-mdc-menu-panel";
      const opt = doc.createElement("button");
      opt.className = "bard-mode-list-button";
      opt.textContent = "Pro";
      opt.addEventListener("click", () => panel.remove());
      panel.appendChild(opt);
      doc.body.appendChild(panel);
    });

    thinkingBtn.addEventListener("click", () => {
      const panel = doc.createElement("div");
      panel.className = "mat-mdc-menu-panel";
      panel.setAttribute("role", "menu");
      for (const level of ["Low", "Medium", "High", "Max"]) {
        const opt = doc.createElement("button");
        opt.setAttribute("role", "menuitemradio");
        opt.textContent = level;
        opt.addEventListener("click", () => {
          thinkingBtn.textContent = level;
          panel.remove();
        });
        panel.appendChild(opt);
      }
      doc.body.appendChild(panel);
    });

    deepThinkBtn.addEventListener("click", () => {
      const next = deepThinkBtn.getAttribute("aria-pressed") === "true" ? "false" : "true";
      deepThinkBtn.setAttribute("aria-pressed", next);
    });

    const dropdownRes = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "Pro", thinkingLevel: "high" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(dropdownRes.selectedThinkingLevel).toBe("High");
    expect(dropdownRes.thinkingLevelApplied).toBe(true);

    // Remove the dropdown button to test Deep Think toggle fallback cleanly.
    thinkingBtn.remove();
    const toggleOn = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { thinkingLevel: "max" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(toggleOn.thinkingLevelApplied).toBe(true);
    expect(deepThinkBtn.getAttribute("aria-pressed")).toBe("true");

    const toggleOff = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { thinkingLevel: "off" },
      { menuWaitTimeoutMs: 200 }
    );
    expect(toggleOff.selectedThinkingLevel).toBe("off");
    expect(deepThinkBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("throws MODEL_NOT_FOUND for unknown or disabled models and closes the menu", async () => {
    const dom = setupIntegratedModeDom({ disableDeepThink: true });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    try {
      await selectModelInDom(
        doc,
        win,
        DEFAULT_SELECTORS,
        { model: "nonexistent-model" },
        { menuWaitTimeoutMs: 200 }
      );
      expect.unreachable("Expected MODEL_NOT_FOUND error");
    } catch (err) {
      expect(err).toBeInstanceOf(GeminiDomError);
      const domErr = err as GeminiDomError;
      expect(domErr.code).toBe("MODEL_NOT_FOUND");
      expect(Array.isArray(domErr.details?.availableModels)).toBe(true);
    }
    expect(doc.querySelector(".mat-mdc-menu-panel")).toBeNull();

    try {
      await selectModelInDom(
        doc,
        win,
        DEFAULT_SELECTORS,
        { model: "deep-think" },
        { menuWaitTimeoutMs: 200 }
      );
      expect.unreachable("Expected MODEL_NOT_FOUND error");
    } catch (err) {
      expect(err).toBeInstanceOf(GeminiDomError);
      const domErr = err as GeminiDomError;
      expect(domErr.code).toBe("MODEL_NOT_FOUND");
      expect(domErr.message).toContain("disabled");
    }
    expect(doc.querySelector(".mat-mdc-menu-panel")).toBeNull();
  });

  it("applies model and thinkingLevel inside askGemini before submitting the prompt", async () => {
    const dom = setupIntegratedModeDom();
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const sendBtn = doc.querySelector("button.send-button") as HTMLButtonElement;
    const app = doc.getElementById("app")!;
    let modelAtSendTime = "";

    sendBtn.addEventListener("click", () => {
      modelAtSendTime = doc.querySelector("button.input-area-switch span")?.textContent ?? "";
      const resp = doc.createElement("model-response");
      resp.innerHTML = "<message-content><p>Solved with Pro.</p></message-content>";
      app.appendChild(resp);
    });

    const result = await askGemini(doc, win, DEFAULT_SELECTORS, {
      prompt: "Solve this hard problem",
      model: "pro",
      thinkingLevel: "high",
      menuWaitTimeoutMs: 200,
      quietWithFooterMs: 40,
      quietWithoutFooterMs: 80
    });

    expect(modelAtSendTime).toBe("Pro");
    expect(result.answer).toBe("Solved with Pro.");
    expect(result.selectedModel).toBe("Pro");
  });
});

interface GemModeMenuOptions {
  initialModeId?: string;
  initialThinking?: string;
  escapeDesyncs?: boolean;
  mountPickerAfterMs?: number;
}

function setupGemModeMenuDom(options?: GemModeMenuOptions): {
  dom: JSDOM;
  getTriggerButton: () => HTMLButtonElement | null;
} {
  const dom = new JSDOM(
    `<!doctype html>
    <html>
      <head><title>Gemini</title></head>
      <body>
        <main id="app">
          <div class="mode-host"></div>
          <input-area-v2>
            <rich-textarea>
              <div class="ql-editor" contenteditable="true" role="textbox"></div>
            </rich-textarea>
          </input-area-v2>
        </main>
      </body>
    </html>`,
    { url: "https://gemini.google.com/u/1/app" }
  );

  const doc = dom.window.document;
  const modeHost = doc.querySelector(".mode-host")!;
  const modes = [
    { id: "8c46e95b1a07cecc", title: "자동 모드", desc: "사용자의 요구에 맞게 조정", short: "자동 모드", hasThinking: false },
    { id: "56fdd199312815e2", title: "일상생활 지원", desc: "4 Hydrogen", short: "Hydrogen", hasThinking: true },
    { id: "e6fa609c3fa255c0", title: "심층 분석", desc: "4 Neon", short: "Neon", hasThinking: true },
    { id: "95a4c0abcba24364", title: "코드 및 복잡한 작업", desc: "4 카본", short: "카본", hasThinking: true }
  ];
  const levels = [
    { label: "낮음", desc: "속도 및 효율성" },
    { label: "보통", desc: "균형 잡힌 깊이" },
    { label: "높음", desc: "매우 철저함" }
  ];

  let activeModeId = options?.initialModeId ?? "e6fa609c3fa255c0";
  let activeThinking = options?.initialThinking ?? "낮음";
  let isOpen = false;
  let thinkingExpanded = true;

  const getCurrentMode = () => modes.find((m) => m.id === activeModeId) ?? modes[0]!;

  const updatePickerButton = (btn: HTMLButtonElement): void => {
    const mode = getCurrentMode();
    const labelText = mode.hasThinking ? `${mode.short} ${activeThinking}` : `Gemini ${mode.short}`;
    btn.setAttribute("aria-label", `모드 선택 도구 열기, 현재 ${labelText} 모드 사용 중`);
    btn.innerHTML = `<span class="picker-text">${labelText}</span>`;
  };

  const removeMenu = (): void => {
    doc.querySelector('gem-menu[data-test-id="gem-mode-menu"]')?.remove();
  };

  const renderMenu = (): void => {
    removeMenu();
    const menu = doc.createElement("gem-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("data-test-id", "gem-mode-menu");
    menu.setAttribute("data-visible", "true");

    modes.forEach((mode, index) => {
      const item = doc.createElement("gem-menu-item");
      item.setAttribute("role", "menuitemradio");
      item.setAttribute("data-mode-id", mode.id);
      item.setAttribute("data-test-id", `bard-mode-option-${mode.id}`);
      const selected = mode.id === activeModeId;
      item.setAttribute("aria-checked", selected ? "true" : "false");
      // Angular places .active on the first keyboard-focused item even when another mode is checked.
      if (index === 0) {
        item.classList.add("active");
      }
      if (selected) {
        item.classList.add("selected");
      }
      item.innerHTML = `<gem-menu-item-content><div class="label-container"><span class="label"> ${mode.title} </span><div class="sublabel">${mode.desc}</div></div></gem-menu-item-content>`;
      item.addEventListener("click", () => {
        activeModeId = mode.id;
        const btn = modeHost.querySelector("button");
        if (btn) {
          updatePickerButton(btn);
        }
        isOpen = false;
        removeMenu();
      });
      menu.appendChild(item);
    });

    const currentMode = getCurrentMode();
    if (currentMode.hasThinking) {
      const sep = doc.createElement("mat-divider");
      sep.setAttribute("role", "separator");
      menu.appendChild(sep);

      const section = doc.createElement("gem-menu-item");
      section.setAttribute("value", "thinking_level");
      section.setAttribute("role", "menuitem");
      section.setAttribute("aria-expanded", thinkingExpanded ? "true" : "false");
      section.className = thinkingExpanded ? "expandable active expanded" : "expandable";

      const header = doc.createElement("gem-menu-item-content");
      header.innerHTML = `<div class="label-container"><span class="label"> 사고 수준 </span></div>`;
      header.addEventListener("click", () => {
        thinkingExpanded = !thinkingExpanded;
        renderMenu();
      });
      section.appendChild(header);

      if (thinkingExpanded) {
        const expandContent = doc.createElement("div");
        expandContent.className = "expand-content";
        for (const lvl of levels) {
          const opt = doc.createElement("gem-menu-item");
          opt.setAttribute("role", "menuitemradio");
          const checked = lvl.label === activeThinking;
          opt.setAttribute("aria-checked", checked ? "true" : "false");
          if (checked) {
            opt.classList.add("selected");
          }
          opt.innerHTML = `<gem-menu-item-content><div class="label-container"><span class="label"> ${lvl.label} </span><div class="sublabel">${lvl.desc}</div></div></gem-menu-item-content>`;
          opt.addEventListener("click", () => {
            activeThinking = lvl.label;
            const btn = modeHost.querySelector("button");
            if (btn) {
              updatePickerButton(btn);
            }
            isOpen = false;
            removeMenu();
          });
          expandContent.appendChild(opt);
        }
        section.appendChild(expandContent);
      }

      menu.appendChild(section);
    }

    modeHost.appendChild(menu);
  };

  const mountPicker = (): void => {
    const wrapper = doc.createElement("div");
    wrapper.setAttribute("data-test-id", "bard-mode-menu-button");
    const btn = doc.createElement("button");
    updatePickerButton(btn);
    btn.addEventListener("click", () => {
      if (isOpen) {
        isOpen = false;
        removeMenu();
      } else {
        isOpen = true;
        renderMenu();
      }
    });
    wrapper.appendChild(btn);
    modeHost.appendChild(wrapper);
  };

  if (options?.mountPickerAfterMs && options.mountPickerAfterMs > 0) {
    setTimeout(mountPicker, options.mountPickerAfterMs);
  } else {
    mountPicker();
  }

  doc.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && doc.querySelector('gem-menu[data-test-id="gem-mode-menu"]')) {
      removeMenu();
      if (!options?.escapeDesyncs) {
        isOpen = false;
      }
    }
  });

  return {
    dom,
    getTriggerButton: () => modeHost.querySelector('[data-test-id="bard-mode-menu-button"] button')
  };
}

describe("Gemini Web late-2026 gem-mode-menu", () => {
  it("reads current model from aria-checked instead of .active and closes via trigger", async () => {
    const { dom } = setupGemModeMenuDom({
      initialModeId: "e6fa609c3fa255c0",
      initialThinking: "보통",
      escapeDesyncs: true
    });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const firstList = await listModelsFromDom(doc, win, DEFAULT_SELECTORS, {
      menuWaitTimeoutMs: 300
    });
    expect(firstList.currentModel).toBe("심층 분석");
    expect(firstList.currentThinkingLevel).toBe("보통");
    expect(firstList.hasSeparateThinkingControl).toBe(true);
    expect(firstList.thinkingLevels.map((t) => t.label)).toEqual(["낮음", "보통", "높음"]);
    expect(doc.querySelector('gem-menu[data-test-id="gem-mode-menu"]')).toBeNull();

    // Repeat calls succeed because closing clicked the trigger instead of leaving isOpen desynced.
    const secondList = await listModelsFromDom(doc, win, DEFAULT_SELECTORS, {
      menuWaitTimeoutMs: 300
    });
    expect(secondList.currentModel).toBe("심층 분석");
    expect(doc.querySelector('gem-menu[data-test-id="gem-mode-menu"]')).toBeNull();
  });

  it("recovers when an external Escape desyncs the menu toggle state", async () => {
    const { dom, getTriggerButton } = setupGemModeMenuDom({
      initialModeId: "56fdd199312815e2",
      initialThinking: "낮음",
      escapeDesyncs: true
    });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    getTriggerButton()!.click();
    expect(doc.querySelector('gem-menu[data-test-id="gem-mode-menu"]')).not.toBeNull();
    doc.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(doc.querySelector('gem-menu[data-test-id="gem-mode-menu"]')).toBeNull();

    const selected = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "Carbon", thinkingLevel: "max" },
      { menuWaitTimeoutMs: 600 }
    );
    expect(selected.selectedModel).toBe("코드 및 복잡한 작업");
    expect(selected.selectedThinkingLevel).toBe("높음");
    expect(selected.thinkingLevelApplied).toBe(true);
    expect(selected.note).toContain('closest level "높음"');
    expect(selected.availableModels.find((m) => m.selected)?.title).toBe("코드 및 복잡한 작업");
  });

  it("matches description aliases and maps off/max thinking levels", async () => {
    const { dom } = setupGemModeMenuDom({ initialModeId: "e6fa609c3fa255c0", initialThinking: "보통" });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const hydrogen = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "Hydrogen", thinkingLevel: "off" },
      { menuWaitTimeoutMs: 300 }
    );
    expect(hydrogen.selectedModel).toBe("일상생활 지원");
    expect(hydrogen.selectedThinkingLevel).toBe("낮음");
    expect(hydrogen.availableModels.find((m) => m.selected)?.title).toBe("일상생활 지원");

    const neon = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "Neon" },
      { menuWaitTimeoutMs: 300 }
    );
    expect(neon.selectedModel).toBe("심층 분석");

    const carbon = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { model: "4 카본" },
      { menuWaitTimeoutMs: 300 }
    );
    expect(carbon.selectedModel).toBe("코드 및 복잡한 작업");
  });

  it("leaves Auto mode and applies thinkingLevel when thinkingLevel is requested alone", async () => {
    const { dom } = setupGemModeMenuDom({ initialModeId: "8c46e95b1a07cecc" });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const res = await selectModelInDom(
      doc,
      win,
      DEFAULT_SELECTORS,
      { thinkingLevel: "high" },
      { menuWaitTimeoutMs: 300 }
    );
    expect(res.selectedModel).toBe("코드 및 복잡한 작업");
    expect(res.selectedThinkingLevel).toBe("높음");
    expect(res.thinkingLevelApplied).toBe(true);
    expect(res.availableModels.find((m) => m.selected)?.title).toBe("코드 및 복잡한 작업");
    expect(res.availableThinkingLevels.find((t) => t.selected)?.label).toBe("높음");
  });

  it("waits for bard-mode-menu-button to mount after navigation", async () => {
    const { dom } = setupGemModeMenuDom({ mountPickerAfterMs: 100 });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;

    const listed = await listModelsFromDom(doc, win, DEFAULT_SELECTORS, {
      pickerWaitTimeoutMs: 500,
      menuWaitTimeoutMs: 300
    });
    expect(listed.currentModel).toBe("심층 분석");
  });

  it("retries up to three clicks when the first two clicks on a freshly mounted picker do not open", async () => {
    const { dom, getTriggerButton } = setupGemModeMenuDom({ initialModeId: "e6fa609c3fa255c0" });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const trigger = getTriggerButton()!;
    let clickCount = 0;

    // Intercept the first two clicks in capture phase so only the third click reaches the menu toggle.
    trigger.addEventListener(
      "click",
      (event) => {
        clickCount += 1;
        if (clickCount <= 2) {
          event.stopImmediatePropagation();
        }
      },
      true
    );

    const listed = await listModelsFromDom(doc, win, DEFAULT_SELECTORS, {
      menuWaitTimeoutMs: 700
    });
    expect(clickCount).toBe(4); // 3 clicks to open + 1 click in closeActiveMenu
    expect(listed.currentModel).toBe("심층 분석");
    expect(doc.querySelector('gem-menu[data-test-id="gem-mode-menu"]')).toBeNull();
  });
});
