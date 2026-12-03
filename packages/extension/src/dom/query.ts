/**
 * Run querySelector across light DOM and open shadow roots.
 */
export function querySelectorDeep(
  root: Document | ShadowRoot | Element,
  selector: string
): Element | null {
  try {
    const direct = root.querySelector(selector);
    if (direct) {
      return direct;
    }
  } catch {
    return null;
  }

  const elements = root.querySelectorAll("*");
  for (const el of elements) {
    if (el.shadowRoot) {
      const nested = querySelectorDeep(el.shadowRoot, selector);
      if (nested) {
        return nested;
      }
    }
  }

  return null;
}

/**
 * Collect all matching elements across light DOM and open shadow roots.
 */
export function querySelectorAllDeep(
  root: Document | ShadowRoot | Element,
  selector: string
): Element[] {
  const results: Element[] = [];
  const seen = new Set<Element>();

  function visit(node: Document | ShadowRoot | Element): void {
    let matches: NodeListOf<Element>;
    try {
      matches = node.querySelectorAll(selector);
    } catch {
      return;
    }

    for (const el of matches) {
      if (!seen.has(el)) {
        seen.add(el);
        results.push(el);
      }
    }

    const descendants = node.querySelectorAll("*");
    for (const el of descendants) {
      if (el.shadowRoot) {
        visit(el.shadowRoot);
      }
    }
  }

  visit(root);
  return results;
}

/**
 * Return true when an element is connected and not hidden by attributes or styles.
 */
export function isVisible(el: Element, win?: Window): boolean {
  if (!el.isConnected) {
    return false;
  }

  const view = el.ownerDocument.defaultView ?? win ?? null;
  let current: Element | null = el;

  while (current) {
    if ((current as HTMLElement).hidden) {
      return false;
    }
    if (current.getAttribute("aria-hidden") === "true") {
      return false;
    }

    if (view) {
      const style = view.getComputedStyle(current);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0"
      ) {
        return false;
      }
      if (style.width === "0px" && style.height === "0px" && style.overflow === "hidden") {
        return false;
      }
    }

    const parent: Element | null = current.parentElement;
    if (parent) {
      current = parent;
    } else {
      const rootNode = current.getRootNode();
      current =
        typeof ShadowRoot !== "undefined" && rootNode instanceof ShadowRoot
          ? rootNode.host
          : null;
    }
  }

  return true;
}

export interface FindFirstResult {
  element: Element | null;
  matchedSelector: string | null;
}

/**
 * Return the first element that matches any selector in the ordered list.
 */
export function findFirst(
  root: Document | ShadowRoot | Element,
  selectors: readonly string[],
  options?: { visibleOnly?: boolean; win?: Window }
): FindFirstResult {
  const visibleOnly = options?.visibleOnly ?? true;

  for (const selector of selectors) {
    const candidates = querySelectorAllDeep(root, selector);
    for (const candidate of candidates) {
      if (!visibleOnly || isVisible(candidate, options?.win)) {
        return { element: candidate, matchedSelector: selector };
      }
    }
  }

  return { element: null, matchedSelector: null };
}

export interface FindAllResult {
  elements: Element[];
  matchedSelector: string | null;
  totalCount: number;
}

/**
 * Return all matching elements for the first selector that yields hits.
 */
export function findAll(
  root: Document | ShadowRoot | Element,
  selectors: readonly string[],
  options?: { visibleOnly?: boolean; win?: Window }
): FindAllResult {
  const visibleOnly = options?.visibleOnly ?? true;

  for (const selector of selectors) {
    const all = querySelectorAllDeep(root, selector);
    if (all.length === 0) {
      continue;
    }
    if (!visibleOnly) {
      return { elements: all, matchedSelector: selector, totalCount: all.length };
    }
    const visible = all.filter((el) => isVisible(el, options?.win));
    if (visible.length > 0) {
      return { elements: visible, matchedSelector: selector, totalCount: all.length };
    }
  }

  return { elements: [], matchedSelector: null, totalCount: 0 };
}
