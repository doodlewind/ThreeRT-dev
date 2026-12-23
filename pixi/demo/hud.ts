// The words over the view, in Pixi's 2D: they and the path-traced picture are drawn into one canvas by one renderer.

import type { PathTracedView3D } from "@threert/pixi";
import { Container, Graphics, Text } from "pixi.js";
import type { Caption } from "./film.ts";

const FONT = "Helvetica Neue, Helvetica, Arial, sans-serif";
const MONO = "Menlo, Consolas, monospace";

export class Hud extends Container {
  private readonly line = new Graphics();
  private readonly knob = new Graphics();
  private readonly left: Container;
  private readonly right: Container;
  private readonly help: Text;
  private readonly rate: Text;
  private readonly kind: "play" | "film" | "none";
  private readonly foot = new Graphics();
  private words: { key: string; box: Container } | null = null;
  private mean = 1 / 60;
  private since = 0;
  private readonly log = new URLSearchParams(location.search).has("fps");

  constructor(view: PathTracedView3D, kind: "play" | "film" | "none") {
    super();
    void view;
    this.kind = kind;
    this.line.rect(-1, 0, 2, 1).fill(0xffffff);
    this.knob.circle(0, 0, 17).fill({ color: 0x000000, alpha: 0.35 }).stroke({ color: 0xffffff, width: 2 });
    this.knob.poly([-5, -5, -10, 0, -5, 5]).fill(0xffffff).poly([5, -5, 10, 0, 5, 5]).fill(0xffffff);
    this.left = tag("PixiJS 3D", "rasterized", 0xe91e63);
    this.right = tag("PixiJS 3D + ThreeRT", "path traced", 0x19c37d);
    this.help = new Text({ text: "SPACE  jump     DRAG  look around     C  compare     L  lamp     N  next world", style: { fontFamily: FONT, fontSize: 13, fill: 0xffffff, letterSpacing: 0.4 } });
    this.help.alpha = 0.72;
    this.rate = new Text({ text: "", style: { fontFamily: FONT, fontSize: 13, fill: 0xffffff } });
    this.rate.alpha = 0.72;
    this.addChild(this.foot, this.line, this.knob, this.left, this.right, this.help, this.rate);
    this.help.visible = this.rate.visible = kind === "play";
  }

  /** The film's words: a line low on the picture, or a card over it. */
  say(caption: Caption | undefined, width: number, height: number, time: number, shade = false): void {
    this.foot.clear();
    if (shade) for (let i = 0; i < 40; i++) this.foot.rect(0, height * (0.72 + i * 0.007), width, height * 0.007 + 1).fill({ color: 0x000000, alpha: 0.62 * Math.min(1, i / 22) });
    const key = caption ? `${caption.card}|${caption.title}|${caption.line}` : "";
    if (this.words && this.words.key !== key) {
      this.words.box.destroy({ children: true });
      this.words = null;
    }
    if (!caption) return;
    if (!this.words) this.words = { key, box: this.addChild(caption.card === "code" ? code(width, height) : line(caption, width, height)) };
    this.words.box.alpha = caption.alpha;
    // The one word that changes.
    const swap = this.words.box.getChildByLabel("after", true);
    const before = this.words.box.getChildByLabel("before", true);
    if (swap && before) {
      const t = Math.min(1, Math.max(0, (time - 1.7) / 0.35));
      swap.alpha = t;
      before.alpha = 1 - t;
    }
  }

  update(view: PathTracedView3D, dt: number): void {
    const { width, height, split } = view;
    const big = this.kind === "film" ? Math.max(1, height / 720) : 1;
    const x = Math.round(width * split);
    const wiping = split > 0.001 && split < 0.999;
    this.line.visible = this.left.visible = this.right.visible = this.knob.visible = wiping && this.kind !== "none";
    this.line.position.set(x, 0);
    this.line.scale.set(big, height);
    this.knob.position.set(x, height * 0.5);
    this.knob.scale.set(big);
    for (const side of [this.left, this.right]) side.scale.set(big);
    this.left.position.set(x - 18 * big - this.left.width, 24 * big);
    this.right.position.set(x + 18 * big, 24 * big);
    this.left.alpha = Math.min(1, Math.max(0, (x - this.left.width - 10) / 60));
    this.right.alpha = Math.min(1, Math.max(0, (width - x - this.right.width - 10) / 60));
    this.help.position.set((width - this.help.width) / 2, height - 34);
    if (this.kind !== "play" || dt <= 0) return;
    this.mean += (dt - this.mean) * 0.05;
    this.since += dt;
    if (this.since > 0.5) {
      this.since = 0;
      this.rate.text = `${Math.round(1 / this.mean)} fps`;
      if (this.log) console.log(`${(1 / this.mean).toFixed(1)} fps, ${view.stats?.gpuMs.toFixed(1)} ms GPU, traced at ${view.stats?.scale.toFixed(2)}`);
    }
    this.rate.position.set(width - this.rate.width - 20, 18);
  }
}

function tag(title: string, kind: string, color: number): Container {
  const box = new Container();
  const name = new Text({ text: title, style: { fontFamily: FONT, fontSize: 17, fontWeight: "700", fill: 0xffffff }, resolution: 3 });
  const what = new Text({ text: kind, style: { fontFamily: FONT, fontSize: 13, fill: 0xffffff }, resolution: 3 });
  name.position.set(12, 8);
  what.position.set(12, 29);
  what.alpha = 0.8;
  const width = Math.max(name.width, what.width) + 24;
  box.addChild(new Graphics().roundRect(0, 0, width, 54, 8).fill({ color: 0x0b0b10, alpha: 0.62 }).rect(0, 10, 3, 34).fill(color), name, what);
  return box;
}

/** A caption, `height` of 720 tall by its own measure. */
function line(caption: Caption, width: number, height: number): Container {
  const box = new Container();
  const k = height / 720;
  const card = caption.card === "title";
  if (card) box.addChild(new Graphics().rect(0, 0, width, height).fill({ color: 0x000000, alpha: 0.55 }));
  const shadow = { color: 0x000000, alpha: 0.7, blur: 10 * k, distance: 0, angle: 0 };
  const title = new Text({ text: caption.title, style: { fontFamily: FONT, fontWeight: "700", fontSize: (card ? 64 : 34) * k, fill: 0xffffff, dropShadow: shadow } });
  title.anchor.set(0.5);
  title.position.set(width / 2, card ? height * 0.47 : height - (caption.line ? 92 : 70) * k);
  box.addChild(title);
  if (caption.line) {
    const under = new Text({ text: caption.line, style: { fontFamily: FONT, fontSize: (card ? 25 : 21) * k, fill: 0xffffff, dropShadow: shadow } });
    under.anchor.set(0.5);
    under.alpha = 0.88;
    under.position.set(width / 2, card ? height * 0.565 : height - 54 * k);
    box.addChild(under);
  }
  return box;
}

/** The change to a Pixi 3D app: the view's class. */
function code(width: number, height: number): Container {
  const box = new Container();
  const k = height / 720;
  box.addChild(new Graphics().rect(0, 0, width, height).fill({ color: 0x000000, alpha: 0.5 }));
  const [w, h] = [920 * k, 214 * k];
  const pane = box.addChild(new Container());
  pane.position.set((width - w) / 2, (height - h) / 2);
  pane.addChild(new Graphics().roundRect(0, 0, w, h, 14 * k).fill({ color: 0x0d0f16, alpha: 0.94 }).stroke({ color: 0xffffff, alpha: 0.14, width: k }));
  const size = 25 * k;
  const put = (parent: Container, text: string, x: number, y: number, fill: number) => {
    const made = parent.addChild(new Text({ text, style: { fontFamily: MONO, fontSize: size, fill } }));
    made.position.set(x, y);
    return x + made.width;
  };
  const [left, top, step] = [44 * k, 46 * k, 42 * k];
  let x = put(pane, "import ", left, top, 0xc792ea);
  for (const [label, name, from] of [["before", "View3D", "@pixi/3d"], ["after", "PathTracedView3D", "@threert/pixi"]] as const) {
    const group = pane.addChild(new Container({ label }));
    const color = label === "after" ? 0x37e08c : 0xffcb6b;
    let at = put(group, "{ ", x, top, 0xd6deeb);
    at = put(group, name, at, top, color);
    at = put(group, " } ", at, top, 0xd6deeb);
    at = put(group, "from ", at, top, 0xc792ea);
    put(group, `"${from}"`, at, top, 0xc3e88d);
    at = put(group, "const view = ", left, top + step * 1.5, 0xd6deeb);
    at = put(group, "new ", at, top + step * 1.5, 0xc792ea);
    at = put(group, name, at, top + step * 1.5, color);
    put(group, "({ autoResize: true })", at, top + step * 1.5, 0xd6deeb);
  }
  x = put(pane, "app.stage.", left, top + step * 2.5, 0xd6deeb);
  x = put(pane, "addChild", x, top + step * 2.5, 0x82aaff);
  put(pane, "(view, hud)", x, top + step * 2.5, 0xd6deeb);
  return box;
}
