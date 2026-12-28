// Reuse the path renderer's segment placement and cap math. The hybrid
// surface reads linear endpoint color and lineDistance where a ray actually
// crosses the strip, including when the camera cannot see that segment.
import * as T from "three/webgpu";
import { expression, float, materialReference, mix, vec4 } from "three/tsl";
import { fatLineSegments, fatLineStyle, isFatLine, lineCoordinates, LINES, thinLineSegments,
  thinLineStyle, THIN_LINES } from "../../lines.ts";
import { compileNodeMaterial } from "../../tsl.ts";

type Line = T.Line | T.Mesh;
const dashes = ["dashSizeNode","gapSizeNode","dashScaleNode","offsetNode"] as const;

export function segmentRange(line: Line) {
  if (line instanceof T.Line) return thinLineSegments(line);
  const range = fatLineSegments(line.geometry);
  return {first:0,drawn:range.drawn};
}

export const lineHit = /* wgsl */ `
fn lineCoordinate(i: MatIn, dashed: bool) -> f32 {
    let shape = particleAttribute(i,0u);
${lineCoordinates("shape","!dashed")}
    return select(-1.0,q_g,q_in);
}
`;

export function compileLine(line: Line, material: T.Material) {
  const fat = isFatLine(line);
  const g = line.geometry;
  const style = fat ? fatLineStyle(material,g) : thinLineStyle(material,g,1);
  const m = material as T.Line2NodeMaterial;
  if (!(fat ? material instanceof T.Line2NodeMaterial :
      material instanceof T.LineBasicMaterial || material instanceof T.LineBasicNodeMaterial ||
      material instanceof T.LineDashedNodeMaterial)) return {reason:"lines",slot:"material"};
  if (m.positionNode || m.vertexNode || m.geometryNode || m.fragmentNode || m.outputNode || m.depthNode ||
      g.morphAttributes.position?.length) return {reason:"lines",slot:"line shader"};
  const attrs = fat ? ["instanceStart","instanceEnd","instanceDistanceStart","instanceDistanceEnd",
    "instanceColorStart","instanceColorEnd"] : ["position","lineDistance","color"];
  for (const name of attrs) {
    const a = g.getAttribute(name);
    if (!a) {
      if (["position","instanceStart","instanceEnd"].includes(name)) return {reason:"effect-input",slot:name};
      continue;
    }
    if ((a as T.StorageBufferAttribute).isStorageBufferAttribute ||
        (a as T.StorageInstancedBufferAttribute).isStorageInstancedBufferAttribute ||
        ((name.includes("Color") || name === "color") && a.itemSize !== 3)) return {reason:"effect-input",slot:name};
  }
  // This material is a compilation view only. Uniform references are
  // evaluated on the original line, including onObjectUpdate callbacks.
  const surface = new T.MeshBasicNodeMaterial({transparent:true});
  const t = expression(`lineCoordinate(hit, ${style.dashed})`,"float") as unknown as T.Node<"float">;
  const value = (id:number) => expression(`particleAttribute(hit, ${id}u)`,"vec4") as unknown as T.Node<"vec4">;
  let keep = t.greaterThanEqual(0);
  if (style.dashed) {
    const scalar = (name:string) => materialReference(name,"float") as unknown as T.Node<"float">;
    const size = m.dashSizeNode ? float(m.dashSizeNode as T.Node<"float">) : scalar("dashSize");
    const gap = m.gapSizeNode ? float(m.gapSizeNode as T.Node<"float">) : scalar("gapSize");
    const scale = m.dashScaleNode ? float(m.dashScaleNode as T.Node<"float">) : scalar("scale");
    const offset = m.offsetNode ? float(m.offsetNode as T.Node<"float">) : "dashOffset" in m ? scalar("dashOffset") : float(0);
    const d = mix(value(1).w,value(2).w,t).mul(scale).add(offset);
    keep = keep.and(d.mod(size.add(gap).max(1e-8)).lessThanEqual(size));
  }
  surface.maskNode = m.maskNode ? keep.and(m.maskNode as T.Node<"bool">) : keep;
  let color:T.Node<"vec4"> = m.colorNode ? vec4(m.colorNode as T.Node<"vec4">) :
    vec4(materialReference("color","color") as unknown as T.Node<"vec3">,1);
  if (style.colors !== "none") {
    const rgb = style.colors === "halves" ? t.lessThan(.5).select(value(3).rgb,value(4).rgb) :
      mix(value(3).rgb,value(4).rgb,t);
    color = color.mul(vec4(rgb,1));
  }
  surface.colorNode = color;
  surface.opacityNode = m.opacityNode;
  surface.alphaTestNode = m.alphaTestNode;
  const program = compileNodeMaterial(surface,{hybrid:{}});
  surface.dispose();
  if (program.dropped.length) {
    const d = program.dropped[0];
    return {reason:"effect-input",slot:d.slot,needs:d.needs};
  }
  program.used = program.used.filter(s => s !== "colorNode" || m.colorNode);
  if (!m.maskNode) program.used = program.used.filter(s=>s!=="maskNode");
  if (style.dashed) for (const slot of dashes) if (m[slot]) program.used.push(slot);
  const placement = (fat ? LINES : THIN_LINES)[style.colors === "none" ? 0 : 1];
  program.particle = { ...placement, inputs: { time: false }, slots: 2 };
  return {program,attrs};
}
