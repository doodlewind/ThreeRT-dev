// Icons for hosts without a document: the line along an SVG path, as pixels. Hosts of `ui.components` take textures and
// know nothing of paths, and a game's icons are not known before it runs.

/** The path's lines, in short straight pieces: x and y of both ends. */
export function outline(d: string): number[] {
  const out: number[] = [], words = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? [];
  let n = 0, x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, code = "", last = "";
  const num = () => Number(words[n++]);
  // The flags of an arc can stand together: "a4 4 0 01.5.5".
  const flag = () => {
    const w = words[n]!;
    if (w.length === 1) return n++, w === "1";
    words[n] = w.slice(1);
    return w[0] === "1";
  };
  const line = (tx: number, ty: number) => { out.push(x, y, tx, ty); x = tx, y = ty; };
  const curve = (ax: number, ay: number, bx: number, by: number, tx: number, ty: number) => {
    const fx = x, fy = y;
    for (let i = 1; i <= 10; i++) {
      const t = i / 10, u = 1 - t, [a, b, c, e] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t] as const;
      line(a * fx + b * ax + c * bx + e * tx, a * fy + b * ay + c * by + e * ty);
    }
  };
  while (n < words.length) {
    if (/[a-zA-Z]/.test(words[n]!)) code = words[n++]!;
    const up = code.toUpperCase(), rx = code === up ? 0 : x, ry = code === up ? 0 : y, smooth = (kinds: string) => kinds.includes(last) ? [2 * x - cx, 2 * y - cy] as const : [x, y] as const;
    if (up === "M") {
      x = sx = num() + rx, y = sy = num() + ry;
      code = code === up ? "L" : "l";
    } else if (up === "L") line(num() + rx, num() + ry);
    else if (up === "H") line(num() + rx, y);
    else if (up === "V") line(x, num() + ry);
    else if (up === "Z") line(sx, sy);
    else if (up === "C" || up === "S") {
      const [ax, ay] = up === "C" ? [num() + rx, num() + ry] : smooth("CS");
      const bx = num() + rx, by = num() + ry;
      curve(ax, ay, bx, by, num() + rx, num() + ry);
      cx = bx, cy = by;
    } else if (up === "Q" || up === "T") {
      const [ax, ay] = up === "Q" ? [num() + rx, num() + ry] : smooth("QT"), tx = num() + rx, ty = num() + ry;
      curve(x + (ax - x) * 2 / 3, y + (ay - y) * 2 / 3, tx + (ax - tx) * 2 / 3, ty + (ay - ty) * 2 / 3, tx, ty);
      cx = ax, cy = ay;
    } else if (up === "A") {
      const a = Math.abs(num()), b = Math.abs(num()), turn = num() * Math.PI / 180, large = flag(), sweep = flag();
      arc(x, y, a, b, turn, large, sweep, num() + rx, num() + ry, line);
    } else throw new Error(`An icon has the command ${code}, which SVG paths do not`);
    last = up;
  }
  return out;
}

/** SVG 2, B.2.4: from the two ends to the middle and the angles. */
function arc(x: number, y: number, a: number, b: number, turn: number, large: boolean, sweep: boolean, tx: number, ty: number, line: (x: number, y: number) => void) {
  const cos = Math.cos(turn), sin = Math.sin(turn), hx = (x - tx) / 2, hy = (y - ty) / 2, px = cos * hx + sin * hy, py = cos * hy - sin * hx;
  if (!a || !b || !px && !py) return line(tx, ty);
  const over = Math.sqrt((px / a) ** 2 + (py / b) ** 2);
  if (over > 1) a *= over, b *= over;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, (a * a * b * b - a * a * py * py - b * b * px * px) / (a * a * py * py + b * b * px * px)));
  const mx = k * a * py / b, my = -k * b * px / a, ox = cos * mx - sin * my + (x + tx) / 2, oy = sin * mx + cos * my + (y + ty) / 2;
  const from = Math.atan2((py - my) / b, (px - mx) / a);
  let by = Math.atan2((-py - my) / b, (-px - mx) / a) - from;
  if (sweep && by < 0) by += 2 * Math.PI;
  else if (!sweep && by > 0) by -= 2 * Math.PI;
  const steps = Math.max(2, Math.ceil(Math.abs(by) / 0.3));
  for (let i = 1; i <= steps; i++) {
    const t = from + by * i / steps, u = a * Math.cos(t), v = b * Math.sin(t);
    line(ox + cos * u - sin * v, oy + sin * u + cos * v);
  }
}

/** The line `stroke` wide of a path in a box of 24, as `size` × `size` pixels of r, g, b and a. The box is `scale` pixels to one, from the top left. */
export function iconPixels(d: string, size: number, scale: number, stroke: number, [r, g, b]: readonly [number, number, number]): Uint8Array {
  const out = new Uint8Array(size * size * 4), near = new Float32Array(size * size).fill(Infinity), lines = outline(d), half = stroke * scale / 2;
  for (let n = 0; n < lines.length; n += 4) {
    const [x0, y0, x1, y1] = [lines[n]! * scale, lines[n + 1]! * scale, lines[n + 2]! * scale, lines[n + 3]! * scale];
    const dx = x1 - x0, dy = y1 - y0, long = dx * dx + dy * dy, reach = half + 1, end = (v: number) => Math.min(size - 1, Math.ceil(v)), begin = (v: number) => Math.max(0, Math.floor(v));
    const right = end(Math.max(x0, x1) + reach), low = end(Math.max(y0, y1) + reach);
    for (let y = begin(Math.min(y0, y1) - reach); y <= low; y++) for (let x = begin(Math.min(x0, x1) - reach); x <= right; x++) {
      const px = x + 0.5 - x0, py = y + 0.5 - y0, t = long ? Math.min(1, Math.max(0, (px * dx + py * dy) / long)) : 0;
      const ex = px - t * dx, ey = py - t * dy, away = ex * ex + ey * ey, at = y * size + x;
      if (away < near[at]!) near[at] = away;
    }
  }
  for (let n = 0; n < near.length; n++) {
    const alpha = Math.min(1, Math.max(0, half + 0.5 - Math.sqrt(near[n]!)));
    out[n * 4] = r, out[n * 4 + 1] = g, out[n * 4 + 2] = b, out[n * 4 + 3] = Math.round(alpha * 255);
  }
  return out;
}
