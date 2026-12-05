import { isVisible, querySelectorAllDeep } from "./query.js";

export type GeminiInputMode = "chat" | "task" | "unknown" | "unavailable" | "ambiguous";

export interface GeminiInputModeDetection {
  mode: GeminiInputMode;
  reason: string;
  taskButton?: Element;
  chatButton?: Element;
  taskEditor?: Element;
}

function normalizedExactText(el: Element): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function isPressed(el: Element): boolean {
  return el.getAttribute("aria-pressed") === "true";
}

interface SegmentedModeControl {
  button: Element;
  wrapper: Element;
  label: "Chat" | "Task";
  pressed: boolean;
  dataValue: string | null;
}

function findSegmentedModeControls(doc: Document, win: Window): SegmentedModeControl[] {
  const controls: SegmentedModeControl[] = [];
  for (const wrapper of querySelectorAllDeep(doc, "gem-segmented-button")) {
    if (!isVisible(wrapper, win)) {
      continue;
    }
    const button = wrapper.querySelector("button") ?? wrapper;
    if (!isVisible(button, win)) {
      continue;
    }
    const text = normalizedExactText(button);
    if (text !== "Chat" && text !== "Task") {
      continue;
    }
    controls.push({
      button,
      wrapper,
      label: text,
      pressed: isPressed(button),
      dataValue: wrapper.getAttribute("data-value")
    });
  }
  return controls;
}

export function findTaskPromptEditors(doc: Document, win: Window): Element[] {
  return querySelectorAllDeep(
    doc,
    'rich-textarea div[contenteditable="true"][role="textbox"][data-placeholder="Describe task"]'
  ).filter((el) => isVisible(el, win));
}

export function detectGeminiInputMode(doc: Document, win: Window): GeminiInputModeDetection {
  const controls = findSegmentedModeControls(doc, win);
  const taskControls = controls.filter((control) => control.label === "Task");
  const chatControls = controls.filter((control) => control.label === "Chat");
  const recognizedTaskControls = taskControls.filter((control) => control.dataValue === "40");
  const taskEditors = findTaskPromptEditors(doc, win);

  if (recognizedTaskControls.length > 1 || taskEditors.length > 1 || chatControls.length > 1 || taskControls.length > 1) {
    return {
      mode: "ambiguous",
      reason: "Multiple visible Chat/Task controls or task editors make the input mode ambiguous."
    };
  }

  const taskControl = recognizedTaskControls[0];
  const chatControl = chatControls[0];
  const taskEditor = taskEditors[0];

  if (taskControls.length > 0 && recognizedTaskControls.length === 0) {
    if (taskEditor) {
      return {
        mode: "ambiguous",
        reason:
          "The exact task prompt editor is visible, but the Task control does not match the observed data-value=40 wrapper.",
        taskEditor
      };
    }
    return {
      mode: "unavailable",
      reason: "A Task control is present, but it does not match the observed data-value=40 wrapper."
    };
  }

  if (taskControl?.pressed) {
    if (taskEditor) {
      return {
        mode: "task",
        reason: "Observed Task button is pressed and the exact task prompt editor is visible.",
        taskButton: taskControl.button,
        ...(chatControl ? { chatButton: chatControl.button } : {}),
        taskEditor
      };
    }
    return {
      mode: "unknown",
      reason: "Observed Task button is pressed, but the exact task prompt editor is not visible.",
      taskButton: taskControl.button,
      ...(chatControl ? { chatButton: chatControl.button } : {})
    };
  }

  if (chatControl?.pressed) {
    if (taskEditor) {
      return {
        mode: "ambiguous",
        reason: "Chat appears pressed while the exact task prompt editor is visible.",
        ...(taskControl ? { taskButton: taskControl.button } : {}),
        chatButton: chatControl.button,
        taskEditor
      };
    }
    return {
      mode: "chat",
      reason: "Observed Chat button is pressed and no exact task prompt editor is visible.",
      ...(taskControl ? { taskButton: taskControl.button } : {}),
      chatButton: chatControl.button
    };
  }

  if (!taskControl && taskEditor) {
    return {
      mode: "task",
      reason: "The exact task prompt editor is visible after the mode control became unavailable.",
      taskEditor
    };
  }

  if (!taskControl) {
    return {
      mode: "unavailable",
      reason: "The observed Task mode control is not available on this page."
    };
  }

  return {
    mode: "unknown",
    reason: "Task mode controls are present but neither Chat nor Task is positively pressed.",
    taskButton: taskControl.button,
    ...(chatControl ? { chatButton: chatControl.button } : {})
  };
}
