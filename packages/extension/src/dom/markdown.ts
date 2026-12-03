const EXCLUDED_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "BUTTON",
  "MAT-ICON",
  "SVG",
  "TTS-CONTROL",
  "MESSAGE-ACTIONS",
  "MODEL-THOUGHTS",
  "THOUGHT-PROCESS"
]);

const EXCLUDED_CLASSES = [
  "thoughts-container",
  "response-container-footer",
  "code-block-decoration",
  "copy-button",
  "table-footer",
  "cdk-visually-hidden"
];

interface RenderContext {
  listDepth: number;
  inPre: boolean;
  includeThoughts: boolean;
}

function isHiddenByInlineStyle(el: Element): boolean {
  const style = (el as HTMLElement).style;
  if (!style) {
    return false;
  }
  return style.display === "none" || style.visibility === "hidden";
}

function isExcludedElement(el: Element, includeThoughts: boolean): boolean {
  const tag = el.tagName.toUpperCase();
  if (!includeThoughts && (tag === "MODEL-THOUGHTS" || tag === "THOUGHT-PROCESS")) {
    return true;
  }
  if (EXCLUDED_TAGS.has(tag) && tag !== "MODEL-THOUGHTS" && tag !== "THOUGHT-PROCESS") {
    return true;
  }
  if ((el as HTMLElement).hidden || el.getAttribute("hidden") !== null) {
    return true;
  }
  if (el.getAttribute("aria-hidden") === "true") {
    return true;
  }
  if (!includeThoughts && isHiddenByInlineStyle(el)) {
    return true;
  }
  for (const cls of EXCLUDED_CLASSES) {
    if (includeThoughts && cls === "thoughts-container") {
      continue;
    }
    if (el.classList.contains(cls)) {
      return true;
    }
  }
  return false;
}

function getMaxBacktickRun(text: string): number {
  let max = 0;
  const matches = text.match(/`+/g);
  if (!matches) {
    return 0;
  }
  for (const m of matches) {
    if (m.length > max) {
      max = m.length;
    }
  }
  return max;
}

function extractMathMarkdown(el: Element): string | null {
  const dataMath = el.getAttribute("data-math");
  if (dataMath !== null && dataMath.trim().length > 0) {
    const tex = dataMath.trim();
    const isBlock =
      el.classList.contains("math-block") ||
      el.classList.contains("katex-display") ||
      el.tagName.toUpperCase() === "DIV";
    return isBlock ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
  }

  if (el.classList.contains("katex-display") || el.classList.contains("katex")) {
    const annotation = el.querySelector('annotation[encoding="application/x-tex"]');
    const tex = annotation?.textContent?.trim();
    if (tex) {
      const isBlock =
        el.classList.contains("katex-display") ||
        el.closest(".katex-display") !== null;
      return isBlock ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
    }
  }

  return null;
}

function extractRawCodeText(container: Element): string {
  const parts: string[] = [];

  function walk(node: Node): void {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (tag === "BUTTON" || tag === "MAT-ICON" || el.classList.contains("copy-button")) {
      return;
    }
    if (tag === "BR") {
      parts.push("\n");
      return;
    }
    for (const child of el.childNodes) {
      walk(child);
    }
  }

  walk(container);
  return parts.join("").replace(/\r\n/g, "\n").replace(/\n$/, "");
}

function extractCodeLanguage(blockEl: Element, codeEl: Element | null): string {
  if (codeEl) {
    for (const cls of codeEl.classList) {
      const match = /^language-([a-zA-Z0-9_+-]+)$/i.exec(cls);
      if (match?.[1]) {
        return match[1].toLowerCase();
      }
    }
  }

  const headerSpans = blockEl.querySelectorAll(
    ".code-block-decoration span, .code-header span, [data-test-id='code-language']"
  );
  for (const span of headerSpans) {
    const label = span.textContent?.trim() ?? "";
    if (!label) {
      continue;
    }
    const lower = label.toLowerCase();
    if (lower === "copy" || lower === "copy code" || label === "코드 복사") {
      continue;
    }
    return lower.replace(/\s+/g, "");
  }

  return "";
}

function renderCodeBlock(blockEl: Element): string {
  const innerBlock = blockEl.querySelector(".code-block");
  const preEl = blockEl.tagName.toUpperCase() === "PRE" ? blockEl : blockEl.querySelector("pre");
  if (
    isHiddenByInlineStyle(blockEl) ||
    (innerBlock !== null && isHiddenByInlineStyle(innerBlock)) ||
    (preEl !== null && isHiddenByInlineStyle(preEl))
  ) {
    return "";
  }
  const codeEl = (preEl ? preEl.querySelector("code") : null) ?? blockEl.querySelector("code");
  const target = codeEl ?? preEl ?? blockEl;
  const codeText = extractRawCodeText(target);
  const lang = extractCodeLanguage(blockEl, codeEl);
  const fenceLen = Math.max(3, getMaxBacktickRun(codeText) + 1);
  const fence = "`".repeat(fenceLen);

  return `\n\n${fence}${lang}\n${codeText}\n${fence}\n\n`;
}

function renderInlineCode(codeEl: Element): string {
  const text = (codeEl.textContent ?? "").replace(/\r?\n/g, " ");
  const fenceLen = Math.max(1, getMaxBacktickRun(text) + 1);
  const fence = "`".repeat(fenceLen);
  const needsSpacePadding =
    fenceLen > 1 && (text.startsWith("`") || text.endsWith("`"));
  return needsSpacePadding ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

function renderTable(tableEl: Element, ctx: RenderContext): string {
  const rowEls = Array.from(tableEl.querySelectorAll("tr"));
  if (rowEls.length === 0) {
    return "";
  }

  const rows: string[][] = [];
  for (const rowEl of rowEls) {
    const cellEls = Array.from(rowEl.children).filter((child) => {
      const tag = child.tagName.toUpperCase();
      return tag === "TH" || tag === "TD";
    });
    if (cellEls.length === 0) {
      continue;
    }
    const cells = cellEls.map((cell) =>
      renderChildren(cell, ctx)
        .replace(/\n+/g, " ")
        .replace(/\|/g, "\\|")
        .trim()
    );
    rows.push(cells);
  }

  if (rows.length === 0) {
    return "";
  }

  const colCount = Math.max(...rows.map((r) => r.length));
  const normalizeRow = (r: string[]): string[] => {
    const copy = [...r];
    while (copy.length < colCount) {
      copy.push("");
    }
    return copy;
  };

  const header = normalizeRow(rows[0] ?? []);
  const separator = Array.from({ length: colCount }, () => "---");
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${separator.join(" | ")} |`
  ];

  for (let i = 1; i < rows.length; i += 1) {
    const body = normalizeRow(rows[i] ?? []);
    lines.push(`| ${body.join(" | ")} |`);
  }

  return `\n\n${lines.join("\n")}\n\n`;
}

function renderList(listEl: Element, ctx: RenderContext): string {
  const ordered = listEl.tagName.toUpperCase() === "OL";
  const startAttr = ordered ? Number.parseInt(listEl.getAttribute("start") ?? "1", 10) : 1;
  const startNum = Number.isInteger(startAttr) ? startAttr : 1;
  const indent = "  ".repeat(ctx.listDepth);
  const items = Array.from(listEl.children).filter(
    (child) => child.tagName.toUpperCase() === "LI"
  );

  const lines: string[] = [];
  items.forEach((item, index) => {
    const marker = ordered ? `${startNum + index}.` : "-";
    const nestedLists: string[] = [];
    const inlineParts: string[] = [];

    for (const child of item.childNodes) {
      if (child.nodeType === 1) {
        const el = child as Element;
        const tag = el.tagName.toUpperCase();
        if (tag === "UL" || tag === "OL") {
          const nested = renderList(el, {
            ...ctx,
            listDepth: ctx.listDepth + 1
          }).trimEnd();
          if (nested) {
            nestedLists.push(nested);
          }
          continue;
        }
      }
      inlineParts.push(renderNode(child, { ...ctx, listDepth: ctx.listDepth + 1 }));
    }

    const itemText = inlineParts
      .join("")
      .replace(/\n{2,}/g, "\n")
      .trim()
      .replace(/\n/g, `\n${indent}  `);

    let line = `${indent}${marker} ${itemText}`.trimEnd();
    if (nestedLists.length > 0) {
      line += `\n${nestedLists.join("\n")}`;
    }
    lines.push(line);
  });

  const block = lines.join("\n");
  return ctx.listDepth === 0 ? `\n\n${block}\n\n` : block;
}

function renderWrappedInline(
  el: Element,
  marker: string,
  ctx: RenderContext
): string {
  const raw = renderChildren(el, ctx);
  if (!raw.trim()) {
    return raw;
  }
  const leading = /^\s*/.exec(raw)?.[0] ?? "";
  const trailing = /\s*$/.exec(raw)?.[0] ?? "";
  const core = raw.trim();
  return `${leading}${marker}${core}${marker}${trailing}`;
}

function renderNode(node: Node, ctx: RenderContext): string {
  if (node.nodeType === 3) {
    const text = node.textContent ?? "";
    if (ctx.inPre) {
      return text;
    }
    return text.replace(/\s+/g, " ");
  }

  if (node.nodeType !== 1) {
    return "";
  }

  const el = node as Element;
  const mathResult = extractMathMarkdown(el);
  if (mathResult !== null) {
    return mathResult;
  }

  if (isExcludedElement(el, ctx.includeThoughts)) {
    return "";
  }

  const tag = el.tagName.toUpperCase();

  if (tag === "CODE-BLOCK" || el.classList.contains("code-block") || tag === "PRE") {
    return renderCodeBlock(el);
  }

  if (tag === "CODE") {
    return renderInlineCode(el);
  }

  if (tag === "BR") {
    return "\n";
  }

  if (tag === "HR") {
    return "\n\n---\n\n";
  }

  if (tag === "H1" || tag === "H2" || tag === "H3" || tag === "H4" || tag === "H5" || tag === "H6") {
    const level = Number.parseInt(tag.slice(1), 10);
    const content = renderChildren(el, ctx).trim();
    return content ? `\n\n${"#".repeat(level)} ${content}\n\n` : "";
  }

  if (tag === "P") {
    const content = renderChildren(el, ctx).trim();
    return content ? `\n\n${content}\n\n` : "";
  }

  if (tag === "STRONG" || tag === "B") {
    return renderWrappedInline(el, "**", ctx);
  }

  if (tag === "EM" || tag === "I") {
    return renderWrappedInline(el, "*", ctx);
  }

  if (tag === "DEL" || tag === "S") {
    return renderWrappedInline(el, "~~", ctx);
  }

  if (tag === "A") {
    const href = (el.getAttribute("href") ?? "").trim();
    const label = renderChildren(el, ctx).trim();
    if (!href || href.toLowerCase().startsWith("javascript:")) {
      return label;
    }
    return `[${label || href}](${href})`;
  }

  if (tag === "UL" || tag === "OL") {
    return renderList(el, ctx);
  }

  if (tag === "BLOCKQUOTE") {
    const inner = renderChildren(el, ctx)
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!inner) {
      return "";
    }
    const quoted = inner
      .split("\n")
      .map((line) => (line.trim() ? `> ${line}` : ">"))
      .join("\n");
    return `\n\n${quoted}\n\n`;
  }

  if (tag === "TABLE") {
    return renderTable(el, ctx);
  }

  if (tag === "DIV" || tag === "SECTION" || tag === "ARTICLE") {
    const content = renderChildren(el, ctx).trim();
    return content ? `\n\n${content}\n\n` : "";
  }

  return renderChildren(el, ctx);
}

function renderChildren(el: Element, ctx: RenderContext): string {
  const parts: string[] = [];
  for (const child of el.childNodes) {
    parts.push(renderNode(child, ctx));
  }
  return parts.join("");
}

export interface DomToMarkdownOptions {
  includeThoughts?: boolean;
}

/**
 * Convert a Gemini DOM response container into clean Markdown text.
 */
export function domToMarkdown(rootElement: Element, options?: DomToMarkdownOptions): string {
  const raw = renderChildren(rootElement, {
    listDepth: 0,
    inPre: false,
    includeThoughts: Boolean(options?.includeThoughts)
  });
  return raw
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, (match) => {
      // Preserve intentional list indentation while stripping stray leading spaces on prose lines.
      const rest = match.slice(1);
      return rest.length >= 2 ? match : "\n";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
