import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { domToMarkdown } from "../src/dom/markdown.js";

function renderHtml(html: string, includeThoughts = false): string {
  const dom = new JSDOM(`<div id="root">${html}</div>`);
  const root = dom.window.document.getElementById("root")!;
  return domToMarkdown(root, { includeThoughts });
}

describe("domToMarkdown", () => {
  it("converts Gemini code-block elements while stripping copy buttons", () => {
    const html = `
      <code-block>
        <div class="code-block-decoration">
          <span>typescript</span>
          <button class="copy-button">Copy code</button>
        </div>
        <pre><code class="language-typescript">const x: number = 42;\nconsole.log(x);</code></pre>
      </code-block>
    `;

    const md = renderHtml(html);
    expect(md).toBe("```typescript\nconst x: number = 42;\nconsole.log(x);\n```");
    expect(md).not.toContain("Copy code");
  });

  it("uses longer fences when code blocks contain triple backticks", () => {
    const html = `
      <code-block>
        <div class="code-block-decoration"><span>markdown</span></div>
        <pre><code>\`\`\`ts\nconst a = 1;\n\`\`\`</code></pre>
      </code-block>
    `;

    const md = renderHtml(html);
    expect(md).toBe("````markdown\n```ts\nconst a = 1;\n```\n````");
  });

  it("handles inline code, headings, links, formatting, blockquotes, and hr", () => {
    const html = `
      <h2>Title</h2>
      <p>Use <code>foo</code> and <code>a\`b</code> with <strong>bold</strong>, <em>italic</em>, and <del>old</del>.</p>
      <p>Visit <a href="https://example.com">Example</a> and ignore <a href="javascript:alert(1)">bad</a>.</p>
      <blockquote><p>Quoted line</p></blockquote>
      <hr />
    `;

    const md = renderHtml(html);
    expect(md).toContain("## Title");
    expect(md).toContain("`foo`");
    expect(md).toContain("``a`b``");
    expect(md).toContain("**bold**");
    expect(md).toContain("*italic*");
    expect(md).toContain("~~old~~");
    expect(md).toContain("[Example](https://example.com)");
    expect(md).not.toContain("javascript:");
    expect(md).toContain("> Quoted line");
    expect(md).toContain("---");
  });

  it("converts nested lists and GFM tables with pipe escaping", () => {
    const html = `
      <ul>
        <li>First item
          <ol>
            <li>Sub one</li>
            <li>Sub two</li>
          </ol>
        </li>
        <li>Second item</li>
      </ul>
      <table>
        <thead><tr><th>Key</th><th>Value</th></tr></thead>
        <tbody><tr><td>a|b</td><td>100</td></tr></tbody>
      </table>
    `;

    const md = renderHtml(html);
    expect(md).toContain("- First item\n  1. Sub one\n  2. Sub two\n- Second item");
    expect(md).toContain("| Key | Value |\n| --- | --- |\n| a\\|b | 100 |");
  });

  it("extracts math from data-math attributes and KaTeX annotations", () => {
    const html = `
      <p>Inline <span data-math="x^2 + y^2">x2+y2</span> and KaTeX <span class="katex"><annotation encoding="application/x-tex">E = mc^2</annotation></span>.</p>
      <div class="math-block" data-math="\\sum_{i=1}^n i">sum</div>
      <div class="katex-display"><span class="katex"><annotation encoding="application/x-tex">\\int_0^1 x dx</annotation></span></div>
    `;

    const md = renderHtml(html);
    expect(md).toContain("$x^2 + y^2$");
    expect(md).toContain("$E = mc^2$");
    expect(md).toContain("$$\n\\sum_{i=1}^n i\n$$");
    expect(md).toContain("$$\n\\int_0^1 x dx\n$$");
  });

  it("excludes model-thoughts and footer controls unless includeThoughts is true", () => {
    const html = `
      <model-thoughts>
        <div class="thoughts-container"><p>Thinking step one.</p></div>
      </model-thoughts>
      <message-content><p>Final answer.</p></message-content>
      <message-actions><button>Copy</button></message-actions>
    `;

    expect(renderHtml(html, false)).toBe("Final answer.");
    expect(renderHtml(html, true)).toContain("Thinking step one.");
    expect(renderHtml(html, true)).toContain("Final answer.");
    expect(renderHtml(html, true)).not.toContain("Copy");
  });

  it("ignores hidden code-execution blocks next to visible code blocks", () => {
    const html = `
      <message-content>
        <response-element>
          <code-block>
            <div class="code-block" style="height: 0px; margin: 0px; display: none;">
              <div class="code-block-decoration"><span>Python</span></div>
              <pre><code class="code-container">print("internal scratchpad")</code></pre>
            </div>
          </code-block>
        </response-element>
        <p>Result: 42.</p>
        <code-block>
          <div class="code-block">
            <div class="code-block-decoration"><span>Python</span></div>
            <pre><code class="code-container">print(42)</code></pre>
          </div>
        </code-block>
      </message-content>
    `;

    for (const includeThoughts of [false, true]) {
      const md = renderHtml(html, includeThoughts);
      expect(md).not.toContain("internal scratchpad");
      expect(md).toContain("Result: 42.");
      expect(md).toContain("```python\nprint(42)\n```");
    }
  });

  it("strips table-footer controls and cdk-visually-hidden labels while keeping table and math", () => {
    const html = `
      <table-block>
        <div class="table-content">
          <table>
            <thead><tr><th>Item</th><th>Value</th></tr></thead>
            <tbody><tr><td>Cat</td><td>Meow</td></tr></tbody>
          </table>
        </div>
        <div class="table-footer">
          <button aria-label="옵션 더보기">옵션 더보기</button>
          <span>Export to Sheets</span>
        </div>
      </table-block>
      <span class="cdk-visually-hidden">Screen reader only</span>
      <div class="math-block" data-math="S_5 = 28">fallback text</div>
    `;

    const md = renderHtml(html);
    expect(md).toContain("| Item | Value |\n| --- | --- |\n| Cat | Meow |");
    expect(md).not.toContain("Export to Sheets");
    expect(md).not.toContain("Screen reader only");
    expect(md).toContain("$$\nS_5 = 28\n$$");
  });
});
