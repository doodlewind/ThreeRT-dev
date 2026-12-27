// The view's side of layout.ts: it says how the page looks when it is asked, and watches what the page watches.
import type { Asked, Question, Sight, Sizes } from "./layout.ts";
import { toPage } from "./address.ts";
import { BODY } from "./changes.ts";

interface View {
  node(id: number): Element | undefined;
  id(el: Element | null): number;
  send(message: object): void;
  animations(el: Element, deep: boolean): unknown;
  /** Runs this while an element of the page has only the page's own styles. */
  plain<T>(el: Element, read: () => T): T;
}
// What the view gives to some elements for itself (installHUD).
const OWN = /^(?:background|overflow|margin|opacity|touch-?action)/i;

export function installMeasures({ node: find, id: idOf, send, plain, animations }: View) {
  const body = document.body;
  const box = ({ x, y, width, height }: DOMRectReadOnly) => [x, y, width, height];
  /** The contents of an element, or a part of its own text. */
  function contents(el: Element, from?: number, to?: number) {
    const range = new Range();
    range.selectNodeContents(el);
    if (from === undefined || to === undefined) return range;
    let at = 0;
    for (const text of el.childNodes) {
      if (!(text instanceof Text)) continue;
      const end = at + text.length;
      if (at <= from && from < end) range.setStart(text, from - at);
      if (at < to && to <= end) range.setEnd(text, to - at);
      at = end;
    }
    return range;
  }
  function answer([what, first, ...more]: Question): unknown {
    if (what === "at") return idOf(document.elementFromPoint(first as number, more[0] as number));
    if (what === "allAt") return document.elementsFromPoint(first as number, more[0] as number).map(idOf);
    const el = find(first as number);
    if (!el) return null;
    if (what === "box") {
      const at = el as HTMLElement;
      return [...box(el.getBoundingClientRect()), at.offsetLeft ?? 0, at.offsetTop ?? 0, at.offsetWidth ?? 0, at.offsetHeight ?? 0,
        el.clientLeft, el.clientTop, el.clientWidth, el.clientHeight, el.scrollLeft, el.scrollTop, el.scrollWidth, el.scrollHeight, idOf(at.offsetParent)];
    }
    if (what === "boxes") return Array.from(el.getClientRects(), box);
    if (what === "text") {
      const range = contents(el, ...more as number[]);
      return [range.getBoundingClientRect(), ...range.getClientRects()].map(box);
    }
    if (what === "image") return [(el as HTMLImageElement).width, (el as HTMLImageElement).height];
    if (what === "animations") return animations(el, !!more[0]);
    if (what === "names") return Array.from(getComputedStyle(el));
    const [name, pseudo] = more as string[], style = getComputedStyle(el, pseudo || undefined);
    const read = () => {
      const value = what === "property" ? style.getPropertyValue(name) : style[name as any];
      return typeof value === "string" ? toPage(value) : null;
    };
    return OWN.test(name) ? plain(el, read) : read();
  }

  // A script runs after the sheets of its page, and those that it adds say when they are there. So the page has seen
  // them. Here they may still be on their way. (Also the fonts, of which the page says whether it has them.)
  const lost = new WeakSet<Element>();
  document.addEventListener("error", (e) => lost.add(e.target as Element), true);
  const sheets = () => Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet" i][href]')).filter((link) => !link.sheet && !link.disabled && !lost.has(link));
  const LIMIT = 1000;
  function settled(fonts: boolean, then: () => void) {
    const faces = () => fonts && (body.offsetWidth, document.fonts.status === "loading");
    if (!sheets().length && !faces()) return then();
    const stop = new AbortController(), { signal } = stop;
    const done = () => { stop.abort(); clearTimeout(late); then(); };
    const look = () => { if (!signal.aborted && !sheets().length && !faces()) done(); };
    const late = setTimeout(() => { for (const link of sheets()) lost.add(link); done(); }, LIMIT);
    for (const event of ["load", "error"]) document.addEventListener(event, look, { capture: true, signal });
    for (const event of ["loadingdone", "loadingerror"]) document.fonts.addEventListener(event, look, { signal });
  }

  let sizes: Sizes = [], sight: Sight = [];
  // (One that has left the page is watched until the page knows: it has no size any more.)
  const held = new Map<number, Element>();
  const hold = (id: number) => { const el = find(id) ?? held.get(id); if (el) held.set(id, el); return el; };
  const observers = new Map<string, ResizeObserver>(), sized = new Map<string, { el: Element; turn: number; by: ResizeObserver }>();
  function watchSizes() {
    const keys = new Set(sizes.map(([id, how]) => id + how));
    for (const [key, { el, by }] of sized) if (!keys.has(key)) { by.unobserve(el); sized.delete(key); }
    for (const [id, how, turn] of sizes) {
      const key = id + how, before = sized.get(key), el = hold(id);
      if (!el || before?.el === el && before.turn === turn) continue;
      let by = observers.get(how);
      if (!by) observers.set(how, by = new ResizeObserver((entries) => {
        const pair = ([size]: readonly ResizeObserverSize[]) => [size.inlineSize, size.blockSize];
        send({ type: "sizes", sizes: entries.map((e) => [idOf(e.target), box(e.contentRect), pair(e.borderBoxSize), pair(e.devicePixelContentBoxSize)]) });
      }));
      if (before) by.unobserve(before.el);
      by.observe(el, { box: how as ResizeObserverBoxOptions });
      sized.set(key, { el, turn, by });
    }
  }
  const seen = new Map<number, { said: string; nodes: (Element | undefined)[]; by: IntersectionObserver }>();
  function watchSight() {
    for (const [key, { by }] of seen) if (!sight.some(([one]) => one === key)) { by.disconnect(); seen.delete(key); }
    for (const one of sight) {
      const [observer, root, rootMargin, threshold, ids] = one, said = JSON.stringify(one), nodes = [root, ...ids].map(hold), before = seen.get(observer);
      if (before?.said === said && before.nodes.every((el, i) => el === nodes[i])) continue;
      before?.by.disconnect();
      const by = new IntersectionObserver((entries) => send({ type: "sight", observer, entries: entries.map((e) =>
        [idOf(e.target), e.time, e.intersectionRatio, e.isIntersecting, box(e.boundingClientRect), box(e.intersectionRect), e.rootBounds && box(e.rootBounds)]) }),
      { root: nodes[0] ?? null, rootMargin, threshold });
      for (const el of nodes.slice(1)) if (el) by.observe(el);
      seen.set(observer, { said, nodes, by });
    }
  }
  for (const event of ["scroll", "scrollend"])
    document.addEventListener(event, (e) => send({ type: "scroll", event, node: e.target === document ? 0 : idOf(e.target as Element) }), true);

  return {
    /** Does what a message of the page says beside its changes. `anew`: some elements may be others now. */
    heed({ scroll, ...lists }: Asked, anew: boolean) {
      sizes = lists.sizes ?? sizes;
      sight = lists.sight ?? sight;
      if (lists.sizes || anew) watchSizes();
      if (lists.sight || anew) watchSight();
      for (const id of held.keys()) if (!sizes.some(([one]) => one === id) && !sight.some(([, root, , , ids]) => root === id || ids.includes(id))) held.delete(id);
      if (scroll) (find(scroll[0]) as any)?.[scroll[1]](scroll[2]);
    },
    answer(questions: Question[], fonts: boolean, reply: (answers: unknown[]) => void) {
      settled(fonts, () => reply(questions.map((one) => { try { return answer(one); } catch { return null; } })));
    },
  };
}
