// The mark for the native code: the numbers as constants of each language, and Android's launcher icon.
import { d, num, PLATE } from "./draw.ts";
import { COLOR, lightAxis, MARK, MOVING, pathOf, SMALL, TURN, type Drawing, type Triangle } from "./mark.ts";

const NOTE = "Written by brand/build.ts from brand/mark.ts: change it there.";
const hex = (c: string) => c.slice(1).toLowerCase();
const list = (t: Triangle, unit = "") => t.flatMap((p) => p.map((n) => num(n) + unit)).join(", ");

export const java = () => `package dev.threert.play;

/** The mark's numbers, in its box of 64. The path is light: a line, never filled. ${NOTE} */
public final class MarkShape {
    private MarkShape() {}
    public static final int BONE = 0xff${hex(COLOR.bone)}, EMBER = 0xff${hex(COLOR.ember)}, TUNGSTEN = 0xff${hex(COLOR.tungsten)}, FILAMENT = 0xff${hex(COLOR.filament)};
    /** x, y of the three corners. */
    public static final float[] MESH = {${list(MARK.mesh, "f")}}, PATH = {${list(pathOf(MARK.mesh), "f")}};
    /** On the move. */
    public static final float MOVING_MESH_LINE = ${MOVING.meshLine}f, MOVING_PATH_LINE = ${MOVING.pathLine}f;
    /** Up to 40 px. */
    public static final float[] SMALL_MESH = {${list(SMALL.mesh, "f")}}, SMALL_PATH = {${list(pathOf(SMALL.mesh), "f")}};
    public static final float SMALL_MESH_LINE = ${SMALL.meshLine}f, SMALL_PATH_LINE = ${SMALL.pathLine}f;
    /** A turn, and its afterimages: how many, how far each is behind the one before, their lines and how they fade. */
    public static final float TURN_MS = ${TURN.ms}f, LAG = ${TURN.lag}f, GHOST_LINE = ${TURN.ghostLine}f, GHOST_OPACITY = ${TURN.ghostOpacity}f, FADE = ${TURN.fade}f;
    public static final int GHOSTS = ${TURN.ghosts};
}
`;

const rgb = (c: string) => [1, 3, 5].map((i) => `0x${c.slice(i, i + 2).toLowerCase()} / 255.0`).join(", ");
export const objc = () => `// The mark's numbers, in its box of 64. The path is light: a line, never filled.
// ${NOTE}
#import <CoreGraphics/CoreGraphics.h>

static const CGFloat MarkMesh[3][2] = {${MARK.mesh.map((p) => `{${p.map(num).join(", ")}}`).join(", ")}};
static const CGFloat MarkMeshLine = ${MOVING.meshLine}, MarkPathLine = ${MOVING.pathLine};
/** Where the light begins and ends. */
static const CGPoint MarkLightFrom = {${lightAxis(MARK.mesh)[0].map(num).join(", ")}}, MarkLightTo = {${lightAxis(MARK.mesh)[1].map(num).join(", ")}};
#define MARK_BONE ${rgb(COLOR.bone)}
#define MARK_EMBER ${rgb(COLOR.ember)}
#define MARK_TUNGSTEN ${rgb(COLOR.tungsten)}
#define MARK_FILAMENT ${rgb(COLOR.filament)}
/** A turn, and its afterimages: how many, how far each is behind the one before, their lines and how they fade. */
static const CGFloat MarkTurn = ${TURN.ms}, MarkLag = ${TURN.lag}, MarkGhostLine = ${TURN.ghostLine}, MarkGhostOpacity = ${TURN.ghostOpacity}, MarkFade = ${TURN.fade};
static const int MarkGhosts = ${TURN.ghosts};
`;

const swiftShape = (g: Drawing) => `MarkShape(mesh: [${list(g.mesh)}], path: [${list(pathOf(g.mesh))}], meshLine: ${g.meshLine}, pathLine: ${g.pathLine})`;
export const swift = () => `/// The mark's numbers, in its box of 64: x, y of the three corners. The path is light: a line, never filled.
/// ${NOTE}
struct MarkShape {
    let mesh: [Double], path: [Double], meshLine: Double, pathLine: Double
    static let regular = ${swiftShape(MARK)}
    /// Up to 40 points.
    static let small = ${swiftShape(SMALL)}
    static let bone: UInt32 = 0x${hex(COLOR.bone)}
    /// The light, from the path's first corner to its second.
    static let light: [UInt32] = [0x${hex(COLOR.ember)}, 0x${hex(COLOR.tungsten)}, 0x${hex(COLOR.filament)}]
}
`;

const csharpShape = (g: Drawing) => `new([${list(g.mesh)}], [${list(pathOf(g.mesh))}], ${g.meshLine}, ${g.pathLine})`;
export const csharp = () => `// ${NOTE}
namespace ThreeRT;

/// The mark's numbers, in its box of 64: x, y of the three corners. The path is light: a line, never filled.
public sealed record MarkShape(double[] Mesh, double[] Path, double MeshLine, double PathLine)
{
    public static readonly MarkShape Regular = ${csharpShape(MARK)};
    /// Up to 40 pixels.
    public static readonly MarkShape Small = ${csharpShape(SMALL)};
    /// The light, from the path's first corner to its second.
    public static readonly uint[] Light = [0x${hex(COLOR.ember)}, 0x${hex(COLOR.tungsten)}, 0x${hex(COLOR.filament)}];
}
`;

// ---- Android's launcher icon: the app icon's mark, on a canvas of 768 of which the launcher shows the middle 512.

const data = (t: Triangle) => d(t).replace(/(-?[\d.]+) (-?[\d.]+)/g, "$1,$2");
const attributes = (o: Record<string, string | number>, pad: string) => Object.entries(o).map(([k, v]) => `\n${pad}android:${k}="${v}"`).join("");
const vectorPath = (t: Triangle, o: Record<string, string | number>) => `    <path${attributes({ ...o, strokeLineJoin: "round", pathData: data(t) }, "        ")}/>`;
const vector = (body: string[], aapt = "") => `<?xml version="1.0" encoding="utf-8"?>
<!-- ${NOTE} -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"${aapt}
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="768"
    android:viewportHeight="768">
  <group${attributes({ translateX: PLATE.at[0] + 128, translateY: PLATE.at[1] + 128, scaleX: PLATE.scale, scaleY: PLATE.scale }, "      ")}>
${body.join("\n")}
  </group>
</vector>
`;
export function androidForeground(): string {
  const path = pathOf(MARK.mesh), [a, b] = lightAxis(MARK.mesh), stops = [COLOR.ember, COLOR.tungsten, COLOR.filament];
  return vector([
    // (a vector has no blur: the glow is two wide, faint lines)
    vectorPath(path, { strokeColor: COLOR.glow, strokeAlpha: 0.14, strokeWidth: 9 }),
    vectorPath(path, { strokeColor: COLOR.glow, strokeAlpha: 0.26, strokeWidth: 5.5 }),
    vectorPath(MARK.mesh, { strokeColor: COLOR.bone, strokeWidth: PLATE.line }),
    `    <path${attributes({ strokeWidth: PLATE.line, strokeLineJoin: "round", pathData: data(path) }, "        ")}>
      <aapt:attr name="android:strokeColor">
        <gradient${attributes({ type: "linear", startX: num(a[0]), startY: num(a[1]), endX: num(b[0]), endY: num(b[1]) }, "            ")}>
${stops.map((c, i) => `          <item android:offset="${i / 2}" android:color="#FF${c.slice(1)}"/>`).join("\n")}
        </gradient>
      </aapt:attr>
    </path>`,
  ], `\n    xmlns:aapt="http://schemas.android.com/aapt"`);
}
export const androidMonochrome = () => vector([MARK.mesh, pathOf(MARK.mesh)].map((t) => vectorPath(t, { strokeColor: "#FFFFFFFF", strokeWidth: 3.1 })));
