/**
 * Minimal DOM shim for mounting React 19 widget components in the `workerd`
 * Vitest runtime without adding `jsdom` or external test dependencies.
 */

type Listener = (event: FakeEvent) => void;

export interface FakeEvent {
  type: string;
  target: FakeNode | null;
  currentTarget: FakeNode | null;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

let activeDocument: unknown = null;

export class FakeNode {
  nodeType: number;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  nodeValue: string | null = null;

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  get ownerDocument(): unknown {
    return activeDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(val: string) {
    this.childNodes = val ? [new FakeText(val)] : [];
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!ref) {
      this.childNodes.push(child);
      return child;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

export class FakeText extends FakeNode {
  constructor(text: string) {
    super(3);
    this.nodeValue = text;
  }
}

export class FakeElement extends FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  listeners = new Map<string, Set<Listener>>();
  value = "";
  disabled = false;
  selected = false;

  get options(): FakeElement[] {
    return this.findAll((el) => el.tagName === "OPTION");
  }

  constructor(tagName: string) {
    super(1);
    this.tagName = tagName.toUpperCase();
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val));
    if (name === "value") this.value = String(val);
    if (name === "disabled") this.disabled = true;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(event: FakeEvent): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement) {
        event.currentTarget = cur;
        for (const fn of cur.listeners.get(event.type) ?? []) {
          fn(event);
        }
      }
      cur = cur.parentNode;
    }
    if (activeDocument && typeof (activeDocument as { dispatchEvent?: (e: FakeEvent) => boolean }).dispatchEvent === "function") {
      (activeDocument as { dispatchEvent: (e: FakeEvent) => boolean }).dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    if (predicate(this)) out.push(this);
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) {
        out.push(...child.findAll(predicate));
      }
    }
    return out;
  }
}

export function installDomShim() {
  const rootEl = new FakeElement("html");
  const bodyEl = new FakeElement("body");
  rootEl.appendChild(bodyEl);
  const docListeners = new Map<string, Set<Listener>>();

  const fakeDoc = {
    nodeType: 9,
    documentElement: rootEl,
    body: bodyEl,
    activeElement: null as FakeElement | null,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeText(text),
    createComment: () => new FakeNode(8),
    addEventListener: (type: string, fn: Listener) => {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: Listener) => {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: FakeEvent) => {
      for (const fn of docListeners.get(event.type) ?? []) {
        fn(event);
      }
      return !event.defaultPrevented;
    },
  };

  const g = globalThis as Record<string, unknown>;
  const prevDoc = g.document;
  const prevWin = g.window;
  const prevAct = g.IS_REACT_ACT_ENVIRONMENT;

  const fakeWin = {
    document: fakeDoc,
    HTMLIFrameElement: class HTMLIFrameElement {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  (fakeDoc as { defaultView?: unknown }).defaultView = fakeWin;
  g.document = fakeDoc;
  g.HTMLElement = FakeElement;
  g.Element = FakeElement;
  g.Node = FakeNode;
  activeDocument = fakeDoc;
  g.window = fakeWin;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    rootEl,
    bodyEl,
    restore: () => {
      activeDocument = null;
      g.document = prevDoc;
      g.window = prevWin;
      g.IS_REACT_ACT_ENVIRONMENT = prevAct;
    },
  };
}

export function createFakeEvent(type: string, target: FakeNode): FakeEvent {
  return {
    type,
    target,
    currentTarget: target,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
}
