// Covers for the launcher: a title's own cover image (threert.json cover, which
// catalog.json carries as coverImages), or else a small original category print.
// Canvas 2D draws each once into an RGBA texture; PocketJS owns the GPU resource.
import { COLOR, lightAxis, pathOf, SMALL } from "../../brand/mark.ts";

type Context = OffscreenCanvasRenderingContext2D;
type Ink = string | CanvasGradient;
const tau = 2 * Math.PI;
const white = "#fff9e9";

function wash(c: Context, start: string, end: string) {
  const gradient = c.createLinearGradient(0, 0, 512, 256);
  gradient.addColorStop(0, start);
  gradient.addColorStop(1, end);
  c.fillStyle = gradient;
  c.fillRect(0, 0, 512, 256);
}

function disk(c: Context, x: number, y: number, r: number, color: Ink) {
  c.beginPath();
  c.arc(x, y, r, 0, tau);
  c.fillStyle = color;
  c.fill();
}

function line(c: Context, color: Ink, width: number, ...points: number[]) {
  c.beginPath();
  c.moveTo(points[0], points[1]);
  for (let i = 2; i < points.length; i += 2) c.lineTo(points[i], points[i + 1]);
  c.lineCap = c.lineJoin = "round";
  c.lineWidth = width;
  c.strokeStyle = color;
  c.stroke();
}

function sparks(c: Context, color: string) {
  for (const [x, y, r] of [[76, 80, 10], [128, 171, 6], [395, 55, 7], [446, 168, 13], [47, 208, 4], [358, 221, 6]]) {
    line(c, color, 3, x - r, y, x + r, y);
    line(c, color, 3, x, y - r, x, y + r);
  }
}

function racing(c: Context) {
  wash(c, "#e94b13", "#ffbc31");
  for (let i = 0; i < 13; ++i) {
    const y = i * 22;
    line(c, i % 2 ? "#791f1e73" : "#fff0ba78", i % 2 ? 13 : 6, -15, y, 170 + (i % 5) * 35, y - 60);
  }
  c.save();
  c.translate(425, -4);
  c.transform(1, 0.2, -0.42, 1, 0, 0);
  for (let y = -2; y < 9; ++y) {
    for (let x = 0; x < 3; ++x) {
      c.fillStyle = (x + y) & 1 ? "#ffe6af" : "#262133";
      c.fillRect(x * 35, y * 35, 35.5, 35.5);
    }
  }
  c.restore();
  c.translate(252, 127);
  c.transform(0.91, -0.22, 0, 1, 0, 0);
  disk(c, -12, 7, 106, "#333348");
  disk(c, 5, 0, 106, "#181723");
  for (let i = 0; i < 24; ++i) {
    c.rotate(tau / 24);
    line(c, "#494253", 5, -7, -97, 3, -87);
  }
  disk(c, 0, 0, 73, "#fff0ca");
  disk(c, 0, 0, 65, "#805344");
  disk(c, 0, 0, 56, "#282333");
  for (let i = 0; i < 5; ++i) {
    c.rotate(tau / 5);
    line(c, "#ffb34b", 18, 0, 0, -10, -53);
    line(c, "#ffecd1", 6, 2, -22, -5, -53);
  }
  disk(c, 0, 0, 20, "#ff7333");
  disk(c, 0, 0, 11, "#272337");
}

function coast(c: Context) {
  wash(c, "#171450", "#ce398b");
  const sun = c.createLinearGradient(0, 28, 0, 148);
  sun.addColorStop(0, "#ffef88");
  sun.addColorStop(1, "#ff526f");
  disk(c, 256, 101, 76, sun);
  for (let i = 0; i < 6; i++) line(c, "#9c306e", 2 + i, 180, 85 + i * 11, 332, 85 + i * 11);
  c.fillStyle = "#20174a";
  c.fill(new Path2D("M0 84 L58 105 L112 69 L212 138 L310 138 L377 89 L405 105 L495 57 L512 62 L512 256 L0 256 Z"));
  line(c, "#ff73c2", 4, -4, 142, 516, 142);
  c.fillStyle = "#100f29";
  c.fill(new Path2D("M230 138 L282 138 L503 256 L9 256 Z"));
  for (const sign of [-1, 1]) {
    line(c, "#58f7ff", 6, 256 + sign * 26, 141, 256 + sign * 247, 256);
    line(c, "#ff5ea9", 4, 256 + sign * 34, 165, 256 + sign * 46, 180);
    line(c, "#ff5ea9", 9, 256 + sign * 64, 203, 256 + sign * 108, 259);
  }
}

function snow(c: Context) {
  wash(c, "#154789", "#14b7d8");
  for (let k = 0; k < 2; ++k) {
    c.fillStyle = k ? "#7bfff958" : "#b4fff931";
    c.beginPath();
    c.moveTo(0, 256);
    for (let i = 0; i <= 11; ++i) c.lineTo(i * 55 - 8, (i + k) % 2 ? 194 : 60 + (i * 29) % 83);
    c.lineTo(512, 256);
    c.fill();
  }
  for (let i = 1; i < 58; ++i) disk(c, (i * 149) % 509, ((i * 991) % 383) * 0.65, i % 4 + 1, "#dcfaffb3");
  c.translate(256, 130);
  c.rotate(0.2);
  for (let i = 0; i < 6; ++i) {
    c.rotate(tau / 6);
    line(c, "#1461a4", 19, 0, 0, 0, -93);
    line(c, "#e4feff", 13, 0, -3, 0, -99);
    line(c, "#e4feff", 11, -28, -82, 0, -58, 28, -82);
    line(c, "#b8f4ff", 10, -18, -49, 0, -35, 18, -49);
    disk(c, 0, -103, 9, white);
  }
  disk(c, 0, 0, 22, white);
  disk(c, 0, 0, 12, "#68d9ee");
}

function anatomy(c: Context) {
  wash(c, "#054456", "#009f8c");
  for (let i = 0; i < 17; ++i) line(c, "#a8f7ed24", 1, i * 32, 0, i * 32, 256);
  for (let i = 0; i < 9; ++i) line(c, "#a8f7ed24", 1, 0, i * 32, 512, i * 32);
  const curve = (x: number) => 63 * Math.cos(x * Math.PI / 150);
  c.translate(256, 128);
  c.rotate(-0.37);
  for (let i = -18; i <= 18; ++i) {
    const x = i * 15;
    line(c, "#7befe2", 5, x, -curve(x), x, curve(x));
  }
  for (let i = -2; i <= 2; ++i) {
    for (const sign of [-1, 1]) {
      const color = sign === 1 ? "#ff8877" : "#e5fff8";
      const points: number[] = [];
      for (let x = 150 * i - 75; x <= 150 * i + 75; x += 3) points.push(x, sign * curve(x));
      line(c, "#073e51", 21, ...points);
      line(c, color, 13, ...points);
    }
  }
}

function tactical(c: Context) {
  wash(c, "#141820", "#26313a");
  for (let i = 0; i < 17; ++i) line(c, "#94ce131a", 1, i * 32, 0, i * 32, 256);
  for (let i = 0; i < 9; ++i) line(c, "#94ce131a", 1, 0, i * 32, 512, i * 32);
  c.translate(256, 128);
  disk(c, 0, 0, 92, "#94ce1324");
  disk(c, 0, 0, 88, "#161c22");
  for (let i = 0; i < 4; ++i) {
    c.rotate(tau / 4);
    line(c, "#94ce13", 7, 0, -104, 0, -56);
    line(c, "#ff5900", 5, 42, -74, 74, -74, 74, -42);
  }
  disk(c, 0, 0, 38, "#94ce13");
  disk(c, 0, 0, 31, "#161c22");
  disk(c, 0, 0, 10, "#ff5900");
}

function siege(c: Context) {
  wash(c, "#182444", "#3d5488");
  sparks(c, "#ffd16688");
  c.beginPath();
  c.arc(236, 250, 165, Math.PI * 1.12, Math.PI * 1.78);
  c.strokeStyle = "#ffd166";
  c.lineWidth = 7;
  c.setLineDash([14, 12]);
  c.stroke();
  c.setLineDash([]);
  disk(c, 198, 92, 16, "#ffd166");
  const rows = [
    [282, 186, 148, 34, "#d94e2a"],
    [300, 150, 114, 34, "#f0643b"],
    [318, 114, 78, 34, "#d94e2a"],
  ] as const;
  for (const [x, y, w, h, color] of rows) {
    c.fillStyle = "#10172b";
    c.fillRect(x + 5, y + 6, w, h);
    c.fillStyle = color;
    c.fillRect(x, y, w, h);
    line(c, "#ffba92", 3, x + 4, y + 4, x + w - 4, y + 4);
  }
  for (const bx of [324, 350, 376]) {
    c.fillStyle = "#f0643b";
    c.fillRect(bx, 98, 18, 16);
  }
}

function chrono(c: Context) {
  wash(c, "#44501f", "#93ba34");
  for (let i = 0; i < 14; ++i) line(c, "#ecfe932a", 18, -36 + i * 42, 0, -170 + i * 42, 256);
  sparks(c, "#f2f8bb");
  c.translate(256, 137);
  c.rotate(0.28);
  line(c, "#fdffcb", 18, 0, -80, 0, -114);
  line(c, "#fdffcb", 19, -16, -114, 16, -114);
  line(c, "#fdffcb", 17, 58, -58, 74, -74);
  disk(c, 0, 5, 98, "#2f451b");
  disk(c, 0, 0, 96, "#f7ffca");
  disk(c, 0, 0, 84, "#182d26");
  for (let i = 0; i < 12; ++i) {
    c.rotate(tau / 12);
    line(c, "#e2ff8c", 5, 0, -74, 0, -65);
  }
  line(c, "#ffb233", 8, -12, 12, 45, -45);
  disk(c, 0, 0, 10, white);
}

function orbit(c: Context) {
  wash(c, "#11162d", "#563753");
  sparks(c, "#fbc77a");
  c.translate(256, 128);
  c.rotate(-0.37);
  const ring = (a: number, b: number, stroke: string) => {
    c.beginPath();
    c.ellipse(0, 0, 171, 44, 0, a, b);
    c.strokeStyle = stroke;
    c.lineWidth = 6;
    c.stroke();
  };
  ring(Math.PI, tau, "#f78041");
  const sphere = c.createLinearGradient(0, -90, 0, 90);
  sphere.addColorStop(0, "#ffdeb3");
  sphere.addColorStop(0.4, "#ff9545");
  sphere.addColorStop(1, "#c44735");
  disk(c, 0, 0, 91, sphere);
  for (let i = 1; i < 6; ++i) {
    const y = 14 * i;
    const x = Math.sqrt(91 ** 2 - y ** 2);
    line(c, "#612038a3", i + 1, -x, y, x, y);
  }
  ring(0, Math.PI, white);
  disk(c, 151, 20, 11, white);
}

function resolveMotif(slugOrMotif: string): string {
  const games: any[] | undefined = (globalThis as any).__boot?.catalog?.games;
  const match = games?.find(g => g?.slug === slugOrMotif || g?.id === slugOrMotif);
  if (match?.coverMotif) return match.coverMotif;
  return slugOrMotif;
}

/** Decoded cover images by slug, and the data: URL each slug's image is (or will be) from. */
const images = new Map<string, ImageBitmap>();
const sources = new Map<string, string>();

/**
 * Decodes the cover images (data: URLs by slug) not decoded yet, or whose picture the publisher
 * replaced. Resolves true when any new one is ready to paint; a title whose image fails keeps its print.
 */
export async function decodeCovers(covers: Record<string, string> = {}): Promise<boolean> {
  const fresh = Object.entries(covers).filter(([slug, url]) => sources.get(slug) !== url);
  for (const [slug, url] of fresh) sources.set(slug, url);
  const done = await Promise.all(fresh.map(async ([slug, url]) => {
    try {
      const image = await createImageBitmap(await (await fetch(url)).blob());
      // A newer picture came while this one decoded.
      if (sources.get(slug) !== url) return false;
      images.set(slug, image);
      return true;
    } catch (error) {
      console.warn(`Cover ${slug}: ${error}`);
      return false;
    }
  }));
  return done.includes(true);
}

function paint(c: Context, slugOrMotif: string) {
  const image = images.get(slugOrMotif);
  if (image) {
    // Fill the 2:1 frame, cropping the image's longer side about its centre.
    const scale = Math.max(512 / image.width, 256 / image.height), sw = 512 / scale, sh = 256 / scale;
    c.imageSmoothingQuality = "high";
    c.drawImage(image, (image.width - sw) / 2, (image.height - sh) / 2, sw, sh, 0, 0, 512, 256);
    return;
  }
  const motif = resolveMotif(slugOrMotif);
  switch (motif) {
    case "racing": racing(c); break;
    case "coast": coast(c); break;
    case "snow": snow(c); break;
    case "anatomy": anatomy(c); break;
    case "tactical": tactical(c); break;
    case "siege": siege(c); break;
    case "arena": chrono(c); break;
    case "open":
      wash(c, "#242933", "#303540");
      line(c, "#ced3dc", 9, 219, 128, 293, 128);
      line(c, "#ced3dc", 9, 256, 91, 256, 165);
      break;
    default:
      orbit(c);
      break;
  }
}

// All paths belong to this shell, but for ThreeRT's mark (brand/mark.ts).
/**
 * A cover as 512 × 256 RGBA pixels, PocketJS's largest texture (spec TEX_MAX_DIM).
 * Library tiles round the top corners; the dual-screen stage rounds all four.
 */
export function artwork(slug: string, corners: number[] = [20, 20, 0, 0]) {
  const icon = slug === "mark" || slug === "external", w = icon ? 128 : 512, h = icon ? 128 : 256;
  const canvas = new OffscreenCanvas(w, h);
  const c = canvas.getContext("2d")!;
  if (slug === "external") {
    line(c, "#101115", 13, 50, 29, 16, 29, 16, 112, 99, 112, 99, 78);
    line(c, "#101115", 13, 73, 16, 112, 16, 112, 55);
    line(c, "#101115", 13, 55, 73, 109, 19);
  } else if (slug === "mark") {
    c.scale(2, 2);
    const [from, to] = lightAxis(SMALL.mesh), light = c.createLinearGradient(...from, ...to);
    [COLOR.ember, COLOR.tungsten, COLOR.filament].forEach((color, i) => light.addColorStop(i / 2, color));
    const [m1, m2, m3] = SMALL.mesh, [p1, p2, p3] = pathOf(SMALL.mesh);
    line(c, COLOR.bone, SMALL.meshLine, ...m1, ...m2, ...m3, ...m1);
    line(c, light, SMALL.pathLine, ...p1, ...p2, ...p3, ...p1);
  } else {
    c.beginPath();
    c.roundRect(0, 0, 512, 256, corners);
    c.clip();
    paint(c, slug);
  }
  const pixels = c.getImageData(0, 0, w, h).data;
  canvas.width = 1;
  return { pixels, w, h };
}

/**
 * The same print as a small square-cornered JPEG, for the native game menu's
 * feed. The menu rounds the corners itself; the two screens show one picture.
 * The prints are opaque, and Android's PNG encoder stores pixels uncompressed,
 * so JPEG keeps each message about a tenth of the size.
 */
export async function cover(slug: string, width = 256) {
  const canvas = new OffscreenCanvas(width, width / 2);
  const c = canvas.getContext("2d")!;
  c.scale(width / 512, width / 512);
  paint(c, slug);
  const blob: Blob | Uint8Array = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(await blob.arrayBuffer());
  canvas.width = 1;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
