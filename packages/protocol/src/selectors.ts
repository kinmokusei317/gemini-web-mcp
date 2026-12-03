/**
 * Define DOM selectors for the Gemini web interface.
 */
export interface SelectorConfig {
  promptInput: string[];
  sendButton: string[];
  stopButton: string[];
  modelResponse: string[];
  userQuery: string[];
  messageContent: string[];
  thoughts: string[];
  responseFooter: string[];
  busyIndicator: string[];
  newChatButton: string[];
  modelPickerButton: string[];
  modelMenuPanel: string[];
  modelOption: string[];
  thinkingLevelButton: string[];
  thinkingLevelSection: string[];
  thinkingLevelOption: string[];
  deepThinkToggle: string[];
}

/**
 * Default selector lists ordered from most specific to fallback.
 */
export const DEFAULT_SELECTORS: SelectorConfig = {
  promptInput: [
    'rich-textarea div[contenteditable="true"][role="textbox"]',
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'textarea'
  ],
  sendButton: [
    '[data-test-id="send-button-container"] gem-icon-button.send-button:not(.stop) button',
    'gem-icon-button.send-button.submit button',
    'gem-icon-button.send-button:not(.stop) button',
    'button.send-button:not(.stop)',
    'button[data-test-id="send-button"]',
    'button[aria-label="Send message" i]',
    'button[aria-label="메시지 보내기"]',
    'button[aria-label*="Send" i]:not([aria-label*="feedback" i])',
    'button[aria-label*="보내기"]:not([aria-label*="내보내기"]):not([aria-label*="공유"])',
    'button[aria-label*="전송"]',
    'button[aria-label*="제출"]',
    'button:has(mat-icon[fonticon="send"])',
    'button:has(mat-icon[data-mat-icon-name="send"])',
    'button:has(mat-icon[fonticon="arrow_upward"])'
  ],
  stopButton: [
    'gem-icon-button.send-button.stop button',
    'button.send-button.stop',
    'button[data-test-id="stop-button"]',
    'button[aria-label*="Stop" i]',
    'button[aria-label*="중지"]',
    'button[aria-label*="멈춤"]',
    'button:has(mat-icon[fonticon="stop"])',
    'button:has(mat-icon[data-mat-icon-name="stop"])',
    '.stop-icon'
  ],
  modelResponse: [
    'model-response',
    '[data-message-author-role="model"]',
    '.model-response-text'
  ],
  userQuery: [
    'user-query',
    '[data-message-author-role="user"]',
    '.query-text'
  ],
  messageContent: [
    'message-content',
    '.markdown',
    '.model-response-text'
  ],
  thoughts: [
    'model-thoughts',
    '.thoughts-container',
    'thought-process'
  ],
  responseFooter: [
    '.response-footer.complete',
    'message-actions',
    '.response-container-footer',
    'copy-button',
    'button[data-test-id="copy-button"]',
    'button[aria-label*="Copy" i]',
    'button[aria-label*="복사"]'
  ],
  busyIndicator: [
    '[aria-busy="true"]',
    'thinking-dots-animation',
    'mat-progress-bar',
    '.avatar_spinner_animation',
    'bard-avatar.thinking'
  ],
  newChatButton: [
    '[data-test-id="new-chat-button"] button',
    'button[data-test-id="new-chat-button"]',
    'button[aria-label="새 채팅"]',
    'button[aria-label="New chat" i]',
    'button[aria-label*="New chat" i]',
    'button[aria-label*="새 채팅"]',
    'a[href="/app"]',
    'a[href$="/app"]'
  ],
  modelPickerButton: [
    '[data-test-id="bard-mode-menu-button"] button',
    'button[data-test-id="bard-mode-menu-button"]',
    'bard-mode-switcher button.input-area-switch',
    'button.input-area-switch',
    'bard-mode-switcher button[aria-haspopup="menu"]',
    'bard-mode-switcher button',
    'button.gds-mode-switch-button',
    'button[aria-label*="모델"]',
    'button[aria-label*="모드"]',
    'button[aria-label*="Model" i]',
    'button[aria-label*="Mode" i]'
  ],
  modelMenuPanel: [
    'gem-menu[data-test-id="gem-mode-menu"]',
    'gem-menu[role="menu"]',
    '.mat-mdc-menu-panel',
    '.cdk-overlay-pane [role="menu"]',
    '[role="menu"]',
    '[role="listbox"]'
  ],
  modelOption: [
    '[data-test-id^="bard-mode-option"]',
    'button.bard-mode-list-button',
    '.mat-mdc-menu-panel [role="menuitemradio"]',
    '.mat-mdc-menu-panel [role="menuitem"]',
    '[role="menu"] [role="menuitemradio"]',
    '[role="menu"] [role="menuitem"]',
    '[role="listbox"] [role="option"]'
  ],
  thinkingLevelButton: [
    'button[data-test-id*="thinking" i]',
    'button[data-test-id*="effort" i]',
    'button[aria-label*="Thinking" i]',
    'button[aria-label*="Effort" i]',
    'button[aria-label*="사고 수준"]',
    'button[aria-label*="사고 깊이"]',
    'button[aria-label*="추론"]',
    'button.thinking-level-button',
    'button.effort-picker-button'
  ],
  thinkingLevelSection: [
    'gem-menu-item[value="thinking_level"]',
    '[role="menuitem"][value="thinking_level"]',
    '[data-test-id*="thinking-level-section"]'
  ],
  thinkingLevelOption: [
    '[data-test-id*="thinking-level"]',
    '[data-test-id*="effort-option"]',
    '[role="radiogroup"] [role="radio"]',
    'mat-button-toggle button',
    '.mat-mdc-menu-panel [role="menuitemradio"]',
    '.mat-mdc-menu-panel [role="menuitem"]',
    '[role="listbox"] [role="option"]'
  ],
  deepThinkToggle: [
    'button[data-test-id*="deep-think" i]',
    'button[aria-label*="Deep Think" i]',
    'button[aria-label*="딥 씽크"]',
    'button[aria-label*="깊은 사고"]'
  ]
};

/**
 * Merge optional selector overrides with the default selector lists.
 */
export function mergeSelectors(overrides?: Partial<SelectorConfig>): SelectorConfig {
  const merged: SelectorConfig = {
    promptInput: [...DEFAULT_SELECTORS.promptInput],
    sendButton: [...DEFAULT_SELECTORS.sendButton],
    stopButton: [...DEFAULT_SELECTORS.stopButton],
    modelResponse: [...DEFAULT_SELECTORS.modelResponse],
    userQuery: [...DEFAULT_SELECTORS.userQuery],
    messageContent: [...DEFAULT_SELECTORS.messageContent],
    thoughts: [...DEFAULT_SELECTORS.thoughts],
    responseFooter: [...DEFAULT_SELECTORS.responseFooter],
    busyIndicator: [...DEFAULT_SELECTORS.busyIndicator],
    newChatButton: [...DEFAULT_SELECTORS.newChatButton],
    modelPickerButton: [...DEFAULT_SELECTORS.modelPickerButton],
    modelMenuPanel: [...DEFAULT_SELECTORS.modelMenuPanel],
    modelOption: [...DEFAULT_SELECTORS.modelOption],
    thinkingLevelButton: [...DEFAULT_SELECTORS.thinkingLevelButton],
    thinkingLevelSection: [...DEFAULT_SELECTORS.thinkingLevelSection],
    thinkingLevelOption: [...DEFAULT_SELECTORS.thinkingLevelOption],
    deepThinkToggle: [...DEFAULT_SELECTORS.deepThinkToggle]
  };

  if (!overrides) {
    return merged;
  }

  for (const key of Object.keys(merged) as Array<keyof SelectorConfig>) {
    const custom = overrides[key];
    if (Array.isArray(custom) && custom.length > 0) {
      merged[key] = [...custom];
    }
  }

  return merged;
}
