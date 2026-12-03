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
    'button.send-button:not(.stop)',
    'button[data-test-id="send-button"]',
    'button[aria-label*="Send" i]',
    'button[aria-label*="보내기"]',
    'button[aria-label*="전송"]',
    'button[aria-label*="제출"]',
    'button:has(mat-icon[fonticon="send"])',
    'button:has(mat-icon[data-mat-icon-name="send"])'
  ],
  stopButton: [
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
    'message-actions',
    '.response-container-footer',
    'copy-button',
    'button[data-test-id="copy-button"]',
    'button[aria-label*="Copy" i]',
    'button[aria-label*="복사"]'
  ],
  busyIndicator: [
    '[aria-busy="true"]',
    'mat-progress-bar',
    '.avatar_spinner_animation',
    'bard-avatar.thinking'
  ],
  newChatButton: [
    'a[href="/app"]',
    'button[aria-label*="New chat" i]',
    'button[aria-label*="새 채팅"]',
    '[data-test-id="new-chat-button"]'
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
    newChatButton: [...DEFAULT_SELECTORS.newChatButton]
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
