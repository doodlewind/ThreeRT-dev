// A solid as a signed distance field: negative inside, positive outside, in metres. Fields are immutable; every
// method returns a new one. The whole tree compiles into one JavaScript function, so a sample costs no calls.

export type Vec3 = readonly [number, number, number];
export type Vec2 = readonly [number, number];
export type Axis = "x" | "y" | "z";
/** min x, y, z, max x, y, z: the solid is inside. */
export type Bounds = readonly [number, number, number, number, number, number];
/** How two solids meet: `k` metres of `round` fillet (default) or `chamfer`. */
export type Blend = number | { k: number; shape?: "round" | "chamfer" };

export type Compiled = {
  distance: (x: number, y: number, z: number) => number;
  /** The paint of the part whose surface is closest. */
  paint: (x: number, y: number, z: number) => number;
};

type P = [string, string, string];
type Emit = { d: string; m: string };

/** Collects statements. `m` is only tracked for the paint function. */
class Code {
  lines: string[] = [];
  data: unknown[] = [];
  private n = 0;
  readonly paint: boolean;
  constructor(paint: boolean) { this.paint = paint; }
  let(value: string) { const v = `v${this.n++}`; this.lines.push(`let ${v}=${value};`); return v; }
  do(line: string) { this.lines.push(line); }
  hold(value: unknown) { this.data.push(value); return `D${this.data.length - 1}`; }
  /** Statements of `f` inside `if (test) {…}`. */
  when(test: string, f: () => void) { this.do(`if(${test}){`); f(); this.do("}"); }
}

const N = (v: number) => {
  if (!Number.isFinite(v)) throw new Error("sculpt: a measure is not a finite number");
  return v < 0 ? `(${v})` : `${v}`;
};
const add = (a: string, v: number) => v === 0 ? a : `(${a}${v < 0 ? "-" : "+"}${Math.abs(v)})`;
const at: Record<Axis, number> = { x: 0, y: 1, z: 2 };
const BIG = 1e9;
const everywhere: Bounds = [-BIG, -BIG, -BIG, BIG, BIG, BIG];
const grow = (b: Bounds, r: number): Bounds => [b[0] - r, b[1] - r, b[2] - r, b[3] + r, b[4] + r, b[5] + r];
const join = (a: Bounds, b: Bounds): Bounds => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2]), Math.max(a[3], b[3]), Math.max(a[4], b[4]), Math.max(a[5], b[5])];
const meet = (a: Bounds, b: Bounds): Bounds => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2]), Math.min(a[3], b[3]), Math.min(a[4], b[4]), Math.min(a[5], b[5])];
const finite = (b: Bounds) => b.every(v => Math.abs(v) < BIG / 2);
/** Bounds of `b` after a map of its corners. */
const mapped = (b: Bounds, f: (p: Vec3) => Vec3): Bounds => {
  if (!finite(b)) return everywhere;
  let out: number[] | undefined;
  for (let i = 0; i < 8; i++) {
    const p = f([b[i & 1 ? 3 : 0], b[i & 2 ? 4 : 1], b[i & 4 ? 5 : 2]]);
    out = out ? [...join(out as unknown as Bounds, [...p, ...p] as unknown as Bounds)] : [...p, ...p];
  }
  return out as unknown as Bounds;
};
const boundsDistance = (p: P, b: Bounds) => {
  const s = (i: number) => `max(${N(b[i])}-${p[i]},${p[i]}-${N(b[i + 3])})`;
  return `max(${s(0)},${s(1)},${s(2)})`;
};

/** Everything the compiled functions call. */
const LIB = `
const {abs,min,max,sqrt,cos,sin,atan2,round,floor,PI,hypot,sign}=Math;
const len2=(x,y)=>sqrt(x*x+y*y), len3=(x,y,z)=>sqrt(x*x+y*y+z*z);
const box=(x,y,z,a,b,c)=>{x=abs(x)-a;y=abs(y)-b;z=abs(z)-c;const o=len3(max(x,0),max(y,0),max(z,0));return o+min(max(x,y,z),0)};
const rect=(x,y,a,b)=>{x=abs(x)-a;y=abs(y)-b;return len2(max(x,0),max(y,0))+min(max(x,y),0)};
const seg=(x,y,z,s,i)=>{const ax=s[i],ay=s[i+1],az=s[i+2],ra=s[i+3],dx=s[i+4]-ax,dy=s[i+5]-ay,dz=s[i+6]-az,px=x-ax,py=y-ay,pz=z-az;const t=min(max((px*dx+py*dy+pz*dz)/(dx*dx+dy*dy+dz*dz||1),0),1);return len3(px-dx*t,py-dy*t,pz-dz*t)-(ra+(s[i+7]-ra)*t)};
const tube=(x,y,z,s)=>{let d=1e9;for(let i=0;i<s.length-4;i+=4)d=min(d,seg(x,y,z,s,i));return d};
const poly=(x,y,a)=>{let d=1e18,s=1;for(let r=0;r<a.length;r++){const q=a[r],n=q.length;for(let i=0,j=n-2;i<n;j=i,i+=2){const ex=q[j]-q[i],ey=q[j+1]-q[i+1],wx=x-q[i],wy=y-q[i+1],t=min(max((wx*ex+wy*ey)/(ex*ex+ey*ey||1),0),1),bx=wx-ex*t,by=wy-ey*t;d=min(d,bx*bx+by*by);const c=y>=q[i+1],e=y<q[j+1],f=ex*wy>ey*wx;if((c&&e&&f)||(!c&&!e&&!f))s=-s}}return s*sqrt(d)};
`;

export class Field {
  readonly bounds: Bounds;
  /** Metres that the value may be off from a distance, by displacement. */
  readonly slack: number;
  /** How much faster than a distance the value may change, by bends and twists. */
  readonly stretch: number;
  /** @internal */ readonly emit: (c: Code, p: P) => Emit;

  /** @internal */
  constructor(bounds: Bounds, emit: (c: Code, p: P) => Emit, slack = 0, stretch = 1) {
    this.bounds = bounds;
    this.emit = emit;
    this.slack = slack;
    this.stretch = stretch;
  }

  // ---- booleans

  union(other: Field, blend: Blend = 0) { return blendAll([this, other], blend); }
  /** Takes `tool` away. Its paint is what the cut shows where the tool has one, else this solid's own. */
  cut(tool: Field, blend: Blend = 0): Field {
    const { k, chamfer } = blending(blend);
    return new Field(this.bounds, (c, p) => {
      const a = this.emit(c, p), d = c.let(a.d), m = c.paint ? c.let(a.m) : "0";
      // Beyond the tool's bounds nothing changes.
      c.when(finite(tool.bounds) ? `${boundsDistance(p, tool.bounds)}<${N(k + tool.slack)}-${d}` : "true", () => {
        const b = tool.emit(c, p), n = c.let(`-${b.d}`);
        if (c.paint) c.do(`if(${n}>${d}&&${b.m}>0)${m}=${b.m};`);
        c.do(`${d}=${smooth("max", d, n, k, chamfer)};`);
      });
      return { d, m };
    }, this.slack + tool.slack, Math.max(this.stretch, tool.stretch));
  }
  and(other: Field, blend: Blend = 0): Field {
    const { k, chamfer } = blending(blend);
    return new Field(meet(this.bounds, other.bounds), (c, p) => {
      const a = this.emit(c, p), b = other.emit(c, p);
      const d = c.let(smooth("max", a.d, b.d, k, chamfer));
      return { d, m: c.paint ? c.let(`${b.d}>${a.d}&&${b.m}>0?${b.m}:${a.m}`) : "0" };
    }, this.slack + other.slack, Math.max(this.stretch, other.stretch));
  }

  // ---- placement

  at(x: number, y: number, z: number): Field {
    const b = this.bounds;
    return this.with(finite(b) ? [b[0] + x, b[1] + y, b[2] + z, b[3] + x, b[4] + y, b[5] + z] : everywhere,
      (c, p) => this.emit(c, [c.let(add(p[0], -x)), c.let(add(p[1], -y)), c.let(add(p[2], -z))]));
  }
  /** Radians, counter-clockwise seen from the axis' positive end, as three.js turns. */
  turn(axis: Axis, angle: number): Field {
    const [i, j] = axis === "x" ? [1, 2] : axis === "y" ? [2, 0] : [0, 1], c0 = Math.cos(angle), s0 = Math.sin(angle);
    return this.with(mapped(this.bounds, p => { const q = [...p] as [number, number, number]; q[i] = p[i] * c0 - p[j] * s0; q[j] = p[i] * s0 + p[j] * c0; return q; }), (c, p) => {
      const q: P = [...p];
      q[i] = c.let(`${p[i]}*${N(c0)}+${p[j]}*${N(s0)}`);
      q[j] = c.let(`${p[j]}*${N(c0)}-${p[i]}*${N(s0)}`);
      return this.emit(c, q);
    });
  }
  scale(s: number): Field {
    if (!(s > 0)) throw new Error("sculpt: scale must be positive");
    return new Field(this.bounds.map(v => v * s) as unknown as Bounds, (c, p) => {
      const e = this.emit(c, p.map(v => c.let(`${v}/${N(s)}`)) as P);
      return { d: c.let(`${e.d}*${N(s)}`), m: e.m };
    }, this.slack * s, this.stretch);
  }
  /** Copies what lies on the positive side of an axis to the other. */
  mirror(axis: Axis): Field {
    const i = at[axis], b = [...this.bounds];
    b[i] = -b[i + 3];
    return this.with(b as unknown as Bounds, (c, p) => { const q: P = [...p]; q[i] = c.let(`abs(${p[i]})`); return this.emit(c, q); });
  }
  /** `count` copies along an axis, `step` apart, centred. A copy has to fit in its step. */
  repeat(axis: Axis, step: number, count: number): Field {
    if (count <= 1) return this;
    const i = at[axis], b = [...this.bounds], half = (count - 1) / 2;
    b[i] -= half * step; b[i + 3] += half * step;
    return this.with(b as unknown as Bounds, (c, p) => {
      // The copy whose cell this is in, and the next nearest: a copy may reach the edge of its cell.
      const u = c.let(`${p[i]}/${N(step)}+${half}`), n = c.let(`min(max(round(${u}),0),${count - 1})`), side = c.let(`min(max(${n}+(${u}>${n}?1:-1),0),${count - 1})`);
      const one = (k: string) => { const q: P = [...p]; q[i] = c.let(`(${u}-${k})*${N(step)}`); return this.emit(c, q); };
      const a = one(n), d = c.let(a.d), m = c.paint ? c.let(a.m) : "0";
      c.when(`${side}!==${n}`, () => { const e = one(side); c.do(`if(${e.d}<${d}){${d}=${e.d};${c.paint ? `${m}=${e.m};` : ""}}`); });
      return { d, m };
    });
  }
  /** `count` copies around an axis, the first where the solid is. */
  around(axis: Axis, count: number): Field {
    const [i, j, k] = axis === "x" ? [1, 2, 0] : axis === "y" ? [2, 0, 1] : [0, 1, 2], b = this.bounds;
    const r = Math.hypot(Math.max(Math.abs(b[i]), Math.abs(b[i + 3])), Math.max(Math.abs(b[j]), Math.abs(b[j + 3]))), out = [0, 0, 0, 0, 0, 0];
    out[i] = out[j] = -r; out[i + 3] = out[j + 3] = r; out[k] = b[k]; out[k + 3] = b[k + 3];
    const own = Math.atan2(b[j] + b[j + 3], b[i] + b[i + 3]);
    return this.with(out as unknown as Bounds, (c, p) => {
      const step = 2 * Math.PI / count, a = c.let(`atan2(${p[j]},${p[i]})`), l = c.let(`len2(${p[i]},${p[j]})`);
      const n = c.let(`round((${a}-${N(own)})/${N(step)})*${N(step)}`), q: P = [...p];
      q[i] = c.let(`${l}*cos(${a}-${n})`); q[j] = c.let(`${l}*sin(${a}-${n})`);
      return this.emit(c, q);
    });
  }

  // ---- shape

  /** Moves the surface outwards (or inwards, if negative). */
  grow(r: number): Field { return this.with(grow(this.bounds, r), (c, p) => { const e = this.emit(c, p); return { d: c.let(`${e.d}-${N(r)}`), m: e.m }; }); }
  /** Rounds every convex edge without moving the faces. */
  round(r: number): Field { return this.grow(-r).grow(r); }
  /** Hollow, with walls `t` thick inside the surface. */
  shell(t: number): Field { return this.with(this.bounds, (c, p) => { const e = this.emit(c, p); return { d: c.let(`max(${e.d},-(${e.d}+${N(t)}))`), m: e.m }; }); }
  /** Turns the cross-section by `rate` radians a metre along an axis. */
  twist(axis: Axis, rate: number): Field {
    const [i, j, k] = axis === "x" ? [1, 2, 0] : axis === "y" ? [2, 0, 1] : [0, 1, 2], b = this.bounds;
    const r = Math.hypot(Math.max(Math.abs(b[i]), Math.abs(b[i + 3])), Math.max(Math.abs(b[j]), Math.abs(b[j + 3]))), out = [...b];
    out[i] = out[j] = -r; out[i + 3] = out[j + 3] = r;
    return new Field(out as unknown as Bounds, (c, p) => {
      const s = c.let(`sin(${p[k]}*${N(rate)})`), o = c.let(`cos(${p[k]}*${N(rate)})`), q: P = [...p];
      q[i] = c.let(`${p[i]}*${o}+${p[j]}*${s}`); q[j] = c.let(`${p[j]}*${o}-${p[i]}*${s}`);
      return this.emit(c, q);
    }, this.slack, this.stretch * Math.hypot(1, rate * r));
  }
  /** Bends what runs along x upwards into an arc of radius `radius`. */
  bend(radius: number): Field {
    const b = this.bounds, a = Math.max(Math.abs(b[0]), Math.abs(b[3])) / Math.abs(radius), y = Math.max(Math.abs(b[1]), Math.abs(b[4]));
    const reach = (Math.abs(radius) + y) * Math.sin(Math.min(a, Math.PI / 2)), rise = (Math.abs(radius) + y) * (1 - Math.cos(Math.min(a, Math.PI)));
    const out: Bounds = [-reach, b[1] - (radius < 0 ? rise : 0) - y, b[2], reach, b[4] + (radius > 0 ? rise : 0) + y, b[5]];
    return new Field(out, (c, p) => {
      const h = c.let(`${N(radius)}-${p[1]}`), s = radius < 0 ? "-1" : "1", l = c.let(`len2(${p[0]},${h})`);
      return this.emit(c, [c.let(`atan2(${p[0]},${h}*${s})*${N(Math.abs(radius))}`), c.let(`${N(radius)}-${l}*${s}`), p[2]]);
    }, this.slack, this.stretch * Math.abs(radius) / Math.max(Math.abs(radius) - y, 1e-3));
  }
  /** Raises the surface by `height(x, y, z)` metres, which stays within `most`. For noise, dents, engraved patterns. */
  displace(height: (x: number, y: number, z: number) => number, most: number): Field {
    return new Field(grow(this.bounds, most), (c, p) => {
      const e = this.emit(c, p), d = c.let(e.d), f = c.hold(height);
      c.when(`abs(${d})<${N(most * 4 + 0.02)}`, () => c.do(`${d}-=${f}(${p[0]},${p[1]},${p[2]});`));
      return { d, m: e.m };
    }, this.slack + most, this.stretch);
  }
  /** Shifts the solid along an axis by `offset(x, y, z)` metres, which stays within `most` and changes by no more than
   *  `slope` a metre. Thin things keep their thickness: hanging cloth, creased paper, sagging awnings. */
  warp(axis: Axis, offset: (x: number, y: number, z: number) => number, most: number, slope = 1): Field {
    const i = at[axis], b = [...this.bounds];
    b[i] -= most; b[i + 3] += most;
    return new Field(b as unknown as Bounds, (c, p) => {
      const q: P = [...p];
      q[i] = c.let(`${p[i]}-${c.hold(offset)}(${p[0]},${p[1]},${p[2]})`);
      return this.emit(c, q);
    }, this.slack, this.stretch * Math.hypot(1, slope));
  }
  /** A brush drawn along `path`: raises the surface by `depth` (carves if negative) with a soft edge at `radius`. */
  stroke(path: readonly Vec3[], { radius, depth }: { radius: number; depth: number }): Field {
    const line = tube(path, 0), most = Math.abs(depth);
    return new Field(grow(this.bounds, Math.max(depth, 0)), (c, p) => {
      const e = this.emit(c, p), d = c.let(e.d);
      c.when(`abs(${d})<${N(most * 4 + 0.02)}&&${boundsDistance(p, line.bounds)}<${N(radius)}`, () => {
        const l = line.emit(c, p), t = c.let(`max(1-${l.d}/${N(radius)},0)`);
        c.do(`${d}-=${N(depth)}*${t}*${t}*(3-2*${t});`);
      });
      return { d, m: e.m };
    }, this.slack + most, this.stretch);
  }
  /** What the surface is made of, for the mesh's `paint`: 1 to 255. Set on a part, it survives booleans. */
  paint(id: number): Field {
    if (!(id > 0 && id < 256 && Number.isInteger(id))) throw new Error("sculpt: paint is a whole number from 1 to 255");
    return this.with(this.bounds, (c, p) => ({ d: this.emit(c, p).d, m: `${id}` }));
  }

  compile(): Compiled {
    const make = (paint: boolean) => {
      const c = new Code(paint), e = this.emit(c, ["x", "y", "z"]);
      const names = c.data.map((_, i) => `D${i}`);
      return new Function(...names, `${LIB}return (x,y,z)=>{${c.lines.join("")}return ${paint ? e.m : e.d}}`)(...c.data);
    };
    return { distance: make(false), paint: make(true) };
  }

  private with(bounds: Bounds, emit: (c: Code, p: P) => Emit) { return new Field(bounds, emit, this.slack, this.stretch); }
}

const blending = (b: Blend) => typeof b === "number" ? { k: b, chamfer: false } : { k: b.k, chamfer: b.shape === "chamfer" };
function smooth(op: "min" | "max", a: string, b: string, k: number, chamfer: boolean) {
  if (!(k > 0)) return `${op}(${a},${b})`;
  const s = op === "min" ? 1 : -1;
  if (chamfer) return `${op}(${a},${b},(${a}+${b}${s > 0 ? "-" : "+"}${N(k)})*${Math.SQRT1_2})`;
  // A circular fillet: exact radius where faces meet at right angles.
  return s > 0
    ? `(${a}<${N(k)}&&${b}<${N(k)}?max(${N(k)},min(${a},${b}))-len2(max(${N(k)}-${a},0),max(${N(k)}-${b},0)):min(${a},${b}))`
    : `(${a}>-${N(k)}&&${b}>-${N(k)}?min(-${N(k)},max(${a},${b}))+len2(max(${N(k)}+${a},0),max(${N(k)}+${b},0)):max(${a},${b}))`;
}
function blendAll(parts: Field[], blend: Blend): Field {
  const { k, chamfer } = blending(blend);
  parts = parts.filter(Boolean);
  if (!parts.length) throw new Error("sculpt: a union needs a part");
  if (parts.length === 1) return parts[0];
  return new Field(parts.map(f => f.bounds).reduce(join), (c, p) => {
    const d = c.let("1e9"), m = c.paint ? c.let("0") : "0";
    for (const f of parts) c.when(finite(f.bounds) ? `${boundsDistance(p, f.bounds)}<${d}+${N(k + f.slack)}` : "true", () => {
      const e = f.emit(c, p);
      if (c.paint) c.do(`if(${e.d}<${d})${m}=${e.m};`);
      c.do(`${d}=${smooth("min", d, e.d, k, chamfer)};`);
    });
    return { d, m };
  }, Math.max(...parts.map(f => f.slack)), Math.max(...parts.map(f => f.stretch)));
}

/** All parts as one solid. Parts far from a sample cost only a bounds test, so hundreds are fine. */
export const union = (...parts: (Field | Field[])[]) => blendAll(parts.flat(), 0);
/** As `union`, with the seams filled. */
export const blend = (k: Blend, ...parts: (Field | Field[])[]) => blendAll(parts.flat(), k);

const solid = (hx: number, hy: number, hz: number, emit: (p: P, c: Code) => string) =>
  new Field([-hx, -hy, -hz, hx, hy, hz], (c, p) => ({ d: c.let(emit(p, c)), m: "0" }));

// ---- solids, centred on the origin

/** Full sizes. `r` rounds the edges, within the size. */
export function box(w: number, h: number, d: number, r = 0) {
  r = Math.min(r, w / 2, h / 2, d / 2);
  return solid(w / 2, h / 2, d / 2, ([x, y, z]) => `box(${x},${y},${z},${w / 2 - r},${h / 2 - r},${d / 2 - r})${r ? `-${r}` : ""}`);
}
export const sphere = (r: number) => solid(r, r, r, ([x, y, z]) => `len3(${x},${y},${z})-${r}`);
export function ellipsoid(a: number, b: number, c: number) {
  return solid(a, b, c, ([x, y, z], k) => {
    const n = k.let(`len3(${x}/${a},${y}/${b},${z}/${c})`), g = k.let(`len3(${x}/${a * a},${y}/${b * b},${z}/${c * c})`);
    return `${g}>1e-9?${n}*(${n}-1)/${g}:-${Math.min(a, b, c)}`;
  });
}
/** Along `axis`; `top` is the radius at its positive end. `r` rounds the rims. */
export function cylinder(radius: number, height: number, { axis = "y", top = radius, r = 0 }: { axis?: Axis; top?: number; r?: number } = {}) {
  const i = at[axis], j = (i + 1) % 3, k = (i + 2) % 3, most = Math.max(radius, top), size = [most, most, most];
  size[i] = height / 2;
  return solid(size[0], size[1], size[2], (p, c) => {
    const l = c.let(`len2(${p[j]},${p[k]})`);
    if (top === radius) return `rect(${l},${p[i]},${radius - r},${height / 2 - r})${r ? `-${r}` : ""}`;
    const slope = (top - radius) / height, n = Math.hypot(1, slope);
    const side = c.let(`(${l}-${N((radius + top) / 2 - r)}-${p[i]}*${N(slope)})/${n}`), cap = c.let(`abs(${p[i]})-${height / 2 - r}`);
    return `min(max(${side},${cap}),0)+len2(max(${side},0),max(${cap},0))${r ? `-${r}` : ""}`;
  });
}
export const torus = (R: number, r: number, axis: Axis = "y") => {
  const i = at[axis], j = (i + 1) % 3, k = (i + 2) % 3, size = [R + r, R + r, R + r];
  size[i] = r;
  return solid(size[0], size[1], size[2], p => `len2(len2(${p[j]},${p[k]})-${R},${p[i]})-${r}`);
};
/** A round bar along a line of points: pipes, rails, cables. A radius for each point, or one for all. */
export function tube(points: readonly Vec3[], radius: number | readonly number[]): Field {
  if (points.length < 2) throw new Error("sculpt: a tube needs two points");
  const data = new Float64Array(points.length * 4), rad = (i: number) => typeof radius === "number" ? radius : radius[i];
  let b: Bounds | undefined;
  points.forEach((p, i) => { data.set([...p, rad(i)], i * 4); const own = grow([...p, ...p] as unknown as Bounds, rad(i)); b = b ? join(b, own) : own; });
  return new Field(b!, (c, p) => ({ d: c.let(points.length === 2 ? `seg(${p[0]},${p[1]},${p[2]},${c.hold(data)},0)` : `tube(${p[0]},${p[1]},${p[2]},${c.hold(data)})`), m: "0" }));
}
/** The points of a line with its corners cut round, for `tube`. */
export function rounded(points: readonly Vec3[], radius: number, steps = 6): Vec3[] {
  const out: Vec3[] = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const [a, b, c] = [points[i - 1], points[i], points[i + 1]], la = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]), lc = Math.hypot(c[0] - b[0], c[1] - b[1], c[2] - b[2]);
    const r = Math.min(radius, la / 2, lc / 2), p = (q: Vec3, l: number, k: number) => b[k] + (q[k] - b[k]) * r / l;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps, u = 1 - t;
      out.push([0, 1, 2].map(k => u * u * p(a, la, k) + 2 * u * t * b[k] + t * t * p(c, lc, k)) as unknown as Vec3);
    }
  }
  out.push(points[points.length - 1]);
  return out;
}
/** Everything below a plane through `offset` along `normal`. */
export function below(normal: Vec3, offset: number): Field {
  const l = Math.hypot(...normal), [a, b, c] = normal.map(v => v / l);
  return new Field(everywhere, (k, [x, y, z]) => ({ d: k.let(`${x}*${N(a)}+${y}*${N(b)}+${z}*${N(c)}-${N(offset)}`), m: "0" }));
}
/** Any function that is a distance, or never more than one. */
export const custom = (f: (x: number, y: number, z: number) => number, bounds: Bounds, stretch = 1) =>
  new Field(bounds, (c, p) => ({ d: c.let(`${c.hold(f)}(${p[0]},${p[1]},${p[2]})`), m: "0" }), 0, stretch);

// ---- flat shapes, for extrusions and turned parts

export class Shape {
  readonly bounds: readonly [number, number, number, number];
  /** @internal */ readonly emit: (c: Code, x: string, y: string) => string;
  /** @internal */
  constructor(bounds: readonly [number, number, number, number], emit: (c: Code, x: string, y: string) => string) { this.bounds = bounds; this.emit = emit; }
  at(x: number, y: number) { const b = this.bounds; return new Shape([b[0] + x, b[1] + y, b[2] + x, b[3] + y], (c, u, v) => this.emit(c, c.let(add(u, -x)), c.let(add(v, -y)))); }
  grow(r: number) { const b = this.bounds; return new Shape([b[0] - r, b[1] - r, b[2] + r, b[3] + r], (c, u, v) => c.let(`${this.emit(c, u, v)}-${N(r)}`)); }
  /** Rounds convex corners without moving the sides. */
  round(r: number) { return this.grow(-r).grow(r); }
  union(o: Shape) { const a = this.bounds, b = o.bounds; return new Shape([Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])], (c, u, v) => c.let(`min(${this.emit(c, u, v)},${o.emit(c, u, v)})`)); }
  cut(o: Shape) { return new Shape(this.bounds, (c, u, v) => c.let(`max(${this.emit(c, u, v)},-${o.emit(c, u, v)})`)); }
  /** Only the outline, `t` wide inside. */
  outline(t: number) { return new Shape(this.bounds, (c, u, v) => { const d = c.let(this.emit(c, u, v)); return c.let(`max(${d},-(${d}+${N(t)}))`); }); }
  /** Along `axis`, centred. x and y of the shape become the next two axes: for z, x and y; for y, z and x; for x, y and z. */
  extrude(depth: number, { axis = "z", r = 0 }: { axis?: Axis; r?: number } = {}): Field {
    const k = at[axis], i = (k + 1) % 3, j = (k + 2) % 3, b = this.bounds, out = [0, 0, 0, 0, 0, 0];
    out[i] = b[0]; out[j] = b[1]; out[i + 3] = b[2]; out[j + 3] = b[3]; out[k] = -depth / 2; out[k + 3] = depth / 2;
    return new Field(out as unknown as Bounds, (c, p) => {
      const s = c.let(`${this.emit(c, p[i], p[j])}${r ? `+${N(r)}` : ""}`), h = c.let(`abs(${p[k]})-${depth / 2 - r}`);
      return { d: c.let(`min(max(${s},${h}),0)+len2(max(${s},0),max(${h},0))${r ? `-${N(r)}` : ""}`), m: "0" };
    });
  }
  /** Turned on a lathe about y: x of the shape is the distance from the axis. */
  revolve(): Field {
    const b = this.bounds, r = Math.max(Math.abs(b[0]), Math.abs(b[2]));
    return new Field([-r, b[1], -r, r, b[3], r], (c, [x, y, z]) => ({ d: c.let(this.emit(c, c.let(`len2(${x},${z})`), y)), m: "0" }));
  }
}
export const rect = (w: number, h: number, r = 0) => new Shape([-w / 2, -h / 2, w / 2, h / 2], (c, x, y) => c.let(`rect(${x},${y},${w / 2 - r},${h / 2 - r})${r ? `-${r}` : ""}`));
export const circle = (r: number) => new Shape([-r, -r, r, r], (c, x, y) => c.let(`len2(${x},${y})-${r}`));
/** A closed outline and holes, wound either way (even-odd). */
export function polygon(outline: readonly Vec2[], ...holes: (readonly Vec2[])[]): Shape {
  const rings = [outline, ...holes].map(r => Float64Array.from(r.flat())), xs = outline.map(p => p[0]), ys = outline.map(p => p[1]);
  return new Shape([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], (c, x, y) => c.let(`poly(${x},${y},${c.hold(rings)})`));
}
