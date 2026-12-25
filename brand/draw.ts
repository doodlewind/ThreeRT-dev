// The mark (brand/mark.ts) as SVG, in every version there is.
import { BOX, COLOR, COLOR_ON_LIGHT, inscribed, lightAxis, MARK, middle, MOVING, pathOf, SMALL, TURN, turning, type Drawing, type Triangle } from "./mark.ts";
import { WORD } from "./word.ts";

/** Two decimals. (12.355 is 12.36, whatever the binary says.) */
export const num = (n: number) => String(Math.round(n * 100 + 1e-6) / 100);
export const d = (t: Triangle) => `M${t.map((p) => p.map(num).join(" ")).join(" L")} Z`;
type Colors = Record<"bone" | "ember" | "tungsten" | "filament", string>;

const gradient = (id: string, g: Drawing, c: Colors) => {
  const [a, b] = lightAxis(g.mesh);
  return `<linearGradient id="${id}" x1="${num(a[0])}" y1="${num(a[1])}" x2="${num(b[0])}" y2="${num(b[1])}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${c.ember}"/><stop offset=".5" stop-color="${c.tungsten}"/><stop offset="1" stop-color="${c.filament}"/></linearGradient>`;
};
const BLUR = `<filter id="glow" x="-25%" y="-25%" width="150%" height="150%"><feGaussianBlur stdDeviation="1.8"/></filter>`;
const line = (t: Triangle, stroke: string, width: number, more = "") => `<path d="${d(t)}" fill="none" stroke="${stroke}" stroke-width="${num(width)}" stroke-linejoin="round"${more}/>`;
const glow = (g: Drawing) => line(pathOf(g.mesh), COLOR.glow, g.pathLine + 2.8, ` opacity=".5" filter="url(#glow)"`);
const lines = (g: Drawing, c: Colors) => [line(g.mesh, c.bone, g.meshLine), line(pathOf(g.mesh), "url(#ray)", g.pathLine)];
/** A turn in a picture that cannot move: the path has all but come to rest, with the way it came behind it. That way begins
 *  where the path lay on the mesh (u = 1, half the turn) and no earlier: before that the path leans to the other side, and
 *  afterimages from both sides cross into a net. */
export const still = (t = 0.8, ghosts = 10) => turning(t, { ghosts, lag: (t - 0.5) / (ghosts + 1) });
const moving = (g: Drawing, c: Colors) => {
  const now = still();
  return [...now.ghosts.reverse().map((x) => line(inscribed(g.mesh, x.u), "url(#ray)", g.pathLine * TURN.ghostLine, ` opacity="${num(x.opacity)}"`)), line(g.mesh, c.bone, g.meshLine), line(inscribed(g.mesh, now.u), "url(#ray)", g.pathLine)];
};

const NOTE = "Written by brand/build.ts from brand/mark.ts: change it there.";
const file = (size: string, note: string, defs: string, body: string[]) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size}" role="img" aria-label="ThreeRT">\n  <!-- ${note ? `${note} ` : ""}${NOTE} -->\n${defs ? `  <defs>${defs}</defs>\n` : ""}${body.map((x) => `  ${x}\n`).join("")}</svg>\n`;
const box = `${BOX} ${BOX}`;

export const mark = () => file(box, "ThreeRT's mark, \"Three bounces\".", gradient("ray", MARK, COLOR) + BLUR, [glow(MARK), ...lines(MARK, COLOR)]);
export const markLight = () => file(box, "On a light page.", gradient("ray", MARK, COLOR_ON_LIGHT), lines(MARK, COLOR_ON_LIGHT));
export const markMono = () => file(box, "", "", [line(MARK.mesh, "currentColor", MARK.meshLine), line(pathOf(MARK.mesh), "currentColor", MARK.pathLine, ` opacity=".72"`)]);
export const markSmall = () => file(box, "For 16 to 40 px.", gradient("ray", SMALL, COLOR), lines(SMALL, COLOR));
export const markMoving = () => file(box, "Near the end of its turn, for places where it cannot move.", gradient("ray", MOVING, COLOR), moving(MOVING, COLOR));

/** For a round crop (X, Discord): the corners sit equally far from the rim. */
export function avatar(): string {
  const g: Drawing = { ...MARK, meshLine: 4.2, pathLine: 4.2 }, k = 10.9552, [x, y] = middle(g.mesh);
  return file("1024 1024", "For a profile picture that is cut round.", gradient("ray", g, COLOR) + BLUR, [`<rect width="1024" height="1024" fill="#000"/>`, `<g transform="translate(${num(512 - x * k)} ${num(512 - y * k)}) scale(${k})">`, ...[line(pathOf(g.mesh), COLOR.glow, 8, ` opacity=".5" filter="url(#glow)"`), ...lines(g, COLOR)].map((l) => `  ${l}`), "</g>"]);
}

/** The app icon's plate, 512 wide, and where the mark is on it. The triangle is tilted, so no computed middle looks like
 *  the middle: this place was chosen by looking. */
export const PLATE = { size: 512, radius: 114, at: [106.9, 109.4], scale: 5, line: 3, light: { center: ["50%", "58%"], radius: "70%", stops: [[0, "#2A1A0E"], [0.55, "#0E0F13"], [1, "#07080A"]] } } as const;
const plate = (g: Drawing, rounded: boolean) => [
  `<rect width="512" height="512"${rounded ? ` rx="${PLATE.radius}"` : ""} fill="url(#bg)"/>`,
  ...(rounded ? [`<rect x="1.5" y="1.5" width="509" height="509" rx="${PLATE.radius - 1.5}" fill="none" stroke="#fff" stroke-opacity=".08" stroke-width="3"/>`] : []),
  `<g transform="translate(${PLATE.at.join(" ")}) scale(${PLATE.scale})">`, ...[line(pathOf(g.mesh), COLOR.glow, 6, ` opacity=".5" filter="url(#glow)"`), ...lines(g, COLOR)].map((l) => `  ${l}`), "</g>",
];
const plateDefs = (g: Drawing) => `<radialGradient id="bg" cx="${PLATE.light.center[0]}" cy="${PLATE.light.center[1]}" r="${PLATE.light.radius}">${PLATE.light.stops.map(([o, c]) => `<stop offset="${o}" stop-color="${c}"/>`).join("")}</radialGradient>` + gradient("ray", g, COLOR) + BLUR;
/** `bleed`: to the edges, for systems that cut the corners themselves (iOS). `mac`: on the 1024 grid of a Mac's icons. */
export function appIcon(shape: "plate" | "bleed" | "mac" = "plate"): string {
  const g: Drawing = { ...MARK, meshLine: PLATE.line, pathLine: PLATE.line }, body = plate(g, shape !== "bleed");
  return shape === "mac" ? file("1024 1024", "", plateDefs(g), [`<g transform="translate(100 100) scale(${824 / 512})">`, ...body.map((l) => `  ${l}`), "</g>"]) : file("512 512", "The app icon.", plateDefs(g), body);
}

/** The mark and the name, as the site's bar has them: 112 x 31. */
export const LOCKUP = { width: 112, height: 31, mark: 28, gap: 10, baseline: 22.6 };
export function lockup(width = LOCKUP.width, height = LOCKUP.height): string {
  // (the name's light: 100 degrees across the box of "RT", as in site/css/threert.css, --ray)
  const at = LOCKUP.mark + LOCKUP.gap, w = WORD.width - WORD.rtAt, h = 26, a = (100 * Math.PI) / 180, l = (w * Math.sin(a) + h * Math.abs(Math.cos(a))) / 2, x = WORD.rtAt + w / 2, y = 15.5 - LOCKUP.baseline;
  const name = `<linearGradient id="name" x1="${num(x - Math.sin(a) * l)}" y1="${num(y + Math.cos(a) * l)}" x2="${num(x + Math.sin(a) * l)}" y2="${num(y - Math.cos(a) * l)}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${COLOR.ember}"/><stop offset=".52" stop-color="${COLOR.tungsten}"/><stop offset="1" stop-color="${COLOR.filament}"/></linearGradient>`;
  return file(`${width} ${height}`, "The mark and the name.", gradient("ray", SMALL, COLOR) + name, [
    `<g transform="translate(0 ${(LOCKUP.height - LOCKUP.mark) / 2}) scale(${LOCKUP.mark / BOX})">`, ...lines(SMALL, COLOR).map((s) => `  ${s}`), "</g>",
    `<g transform="translate(${at} ${LOCKUP.baseline})">`, `  <path d="${WORD.three}" fill="${COLOR.bone}"/>`, `  <path d="${WORD.rt}" fill="url(#name)"/>`, "</g>",
  ]);
}

/** The large mark at the end of the landing page (site/index.html), which brand/live.ts turns. */
export function closing(): string {
  const g = MOVING, p = d(pathOf(g.mesh));
  return `<svg class="mark rv" viewBox="0 0 ${box}" aria-hidden="true" data-mark>
    <defs>${gradient("ry", g, COLOR)}<filter id="gl" x="-25%" y="-25%" width="150%" height="150%"><feGaussianBlur stdDeviation="1.4"/></filter></defs>
    <rect width="${BOX}" height="${BOX}" fill="none" pointer-events="all"/>
    <path d="${d(g.mesh)}" fill="none" stroke="${COLOR.bone}" stroke-width="${g.meshLine}" stroke-linejoin="round" opacity=".9"/>
    <g class="trail"></g>
    <path data-ray="main" d="${p}" fill="none" stroke="url(#ry)" stroke-width="${g.pathLine}" stroke-linejoin="round" opacity=".45"/>
    <path data-ray class="pulse" d="${p}" fill="none" stroke="${COLOR.filament}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" pathLength="100" stroke-dasharray="9 91" filter="url(#gl)"><animate attributeName="stroke-dashoffset" from="100" to="0" dur="2.4s" repeatCount="indefinite"/></path>
  </svg>`;
}
