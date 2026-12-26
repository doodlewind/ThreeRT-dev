// The HUD as HTML above the canvas: for hosts with `ui.html`.
import type { Hud, HudAction } from "./hud.ts";
import { arrange, type Placed, type View } from "./layout.ts";
import { Pad } from "./pad.ts";
import { theme } from "./theme.ts";

export interface HtmlHud {
  readonly element: HTMLElement;
  readonly pad: Pad;
  /** Once a frame, after the game's step: what is on, where the thumbs are, the title. */
  sync(): void;
  dispose(): void;
}
export interface HtmlOptions {
  parent?: HTMLElement;
  /** Whether sticks and buttons are there. Without it, where the page is played by touch. */
  controls?: boolean;
}

const { button, stick } = theme;
const css = `
.thud{position:fixed;inset:0;z-index:5;pointer-events:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;
  -webkit-tap-highlight-color:transparent;-webkit-text-size-adjust:100%;color:${theme.ink};font:600 ${button.text}px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;
  padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
.thud *{box-sizing:border-box}
.thud>*{position:absolute;touch-action:none;transform:translate(-50%,-50%)}
.thud button{pointer-events:auto;display:flex;align-items:center;justify-content:center;gap:6px;margin:0;padding:0;color:inherit;font:inherit;white-space:nowrap;
  background:${theme.glass};border:1px solid ${theme.line};border-radius:${button.height / 2}px;cursor:pointer;appearance:none}
.thud button *{pointer-events:none}
.thud svg{width:${button.icon}px;height:${button.icon}px;fill:none;stroke:${theme.accent};stroke-width:${button.stroke};stroke-linecap:round;stroke-linejoin:round}
.thud button[aria-pressed=true],.thud button.thud-held{color:${theme.dark};background:${theme.accent};border-color:${theme.accent}}
.thud button[aria-pressed=true] svg,.thud button.thud-held svg{stroke:currentColor}
.thud-stick{pointer-events:auto;border-radius:50%;background:${theme.well};border:${stick.border}px solid ${theme.ring}}
.thud-stick i{position:absolute;inset:${50 - stick.knob * 50}%;border-radius:50%;background:${theme.knob}}
.thud-stick.thud-held{border-color:${theme.accent}}
.thud-stick.thud-held i{background:${theme.accent}}
.thud-word{font-size:${stick.text}px;letter-spacing:.16em;text-indent:.16em;text-transform:uppercase}
.thud-title{font-size:15px;white-space:nowrap}
.thud-word,.thud-title{text-shadow:0 1px 3px #101319,0 0 6px #101319}`;

const touch = () => {
  const scheme = (globalThis as { ThreeRT?: { device?: { inputScheme?: string } } }).ThreeRT?.device?.inputScheme;
  return scheme ? scheme === "touch" : matchMedia("(pointer: coarse)").matches;
};

export function mountHud(hud: Hud, { parent = document.body, controls = touch() }: HtmlOptions = {}): HtmlHud {
  const pad = new Pad(), root = document.createElement("div"), style = document.createElement("style");
  root.className = "thud";
  style.textContent = css;
  document.head.append(style);
  parent.append(root);
  let syncs: (() => void)[] = [];

  const put = (el: HTMLElement, x: number, y: number, w?: number, h?: number) => {
    Object.assign(el.style, { left: `${x}px`, top: `${y}px`, ...w === undefined ? {} : { width: `${w}px`, height: `${h}px` } });
    root.append(el);
    return el;
  };
  const div = (name: string, text = "") => Object.assign(document.createElement("div"), { className: `thud-${name}`, textContent: text });
  /** The finger goes to the pad, and stays with this element until it lifts. */
  const fingers = (el: HTMLElement) => {
    el.addEventListener("pointerdown", e => {
      if (e.button !== 0 || !pad.down(e.pointerId, e.clientX, e.clientY)) return;
      e.preventDefault();
      e.stopPropagation();
      el.setPointerCapture?.(e.pointerId);
      sync();
    });
    el.addEventListener("pointermove", e => pad.drag(e.pointerId, e.clientX, e.clientY));
    el.addEventListener("pointerup", e => { pad.up(e.pointerId, e.clientX, e.clientY); sync(); });
    for (const type of ["pointercancel", "lostpointercapture"] as const) el.addEventListener(type, e => { pad.cancel(e.pointerId); sync(); });
  };
  const press = (action: HudAction) => {
    const el = document.createElement("button");
    el.type = "button";
    if (action.icon) {
      const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), path = document.createElementNS(ns, "path");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("aria-hidden", "true");
      path.setAttribute("d", action.icon);
      svg.append(path);
      el.append(svg);
    }
    el.append(action.label);
    fingers(el);
    // From a keyboard or a screen reader: a finger's click comes after its pointerup, which has run it.
    el.addEventListener("click", e => { if (!e.detail) action.run(); });
    syncs.push(() => {
      el.classList.toggle("thud-held", pad.holds(action));
      if (action.pressed) el.setAttribute("aria-pressed", String(action.pressed()));
    });
    return el;
  };
  function draw(placed: Placed) {
    root.replaceChildren();
    syncs = [];
    pad.place(controls ? placed : { sticks: [], buttons: [] });
    if (controls) {
      for (const s of placed.sticks) {
        const disc = div("stick"), thumb = document.createElement("i"), at = pad.thumbs[s.side], far = s.r * stick.throw;
        disc.setAttribute("role", "group");
        disc.setAttribute("aria-label", s.label);
        disc.append(thumb);
        fingers(put(disc, s.x, s.y, s.r * 2, s.r * 2));
        put(div("word", s.label), s.x, s.y + s.r + 11);
        syncs.push(() => {
          disc.classList.toggle("thud-held", pad.holds(s.side));
          thumb.style.transform = `translate(${(at.x * far).toFixed(1)}px,${(at.y * far).toFixed(1)}px)`;
        });
      }
      for (const b of placed.buttons) put(press(b.action), b.x, b.y, b.w, b.h);
    }
    if (hud.title && placed.title) {
      const line = put(div("title"), placed.title.x, placed.title.y);
      if (placed.title.align === "left") line.style.transform = "translate(0,-50%)";
      syncs.push(() => {
        const text = hud.title!();
        if (line.textContent !== text) line.textContent = text;
      });
    }
    sync();
  }
  function sync() { for (const f of syncs) f(); }
  const view = (): View => {
    const s = getComputedStyle(root), px = (v: string) => parseFloat(v) || 0;
    return { width: root.clientWidth, height: root.clientHeight, safe: { left: px(s.paddingLeft), top: px(s.paddingTop), right: px(s.paddingRight), bottom: px(s.paddingBottom) } };
  };
  const resize = () => draw(arrange(hud, view())), let_go = () => { pad.release(); sync(); };
  resize();
  addEventListener("resize", resize);
  addEventListener("blur", let_go);
  return {
    element: root, pad, sync,
    dispose() {
      removeEventListener("resize", resize);
      removeEventListener("blur", let_go);
      pad.release();
      root.remove();
      style.remove();
    },
  };
}
