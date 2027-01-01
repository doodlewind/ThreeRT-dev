import * as THREE from "three/webgpu";
import { vec4 } from "three/tsl";
import type { ReflectionInput } from "../shared/receiver.ts";
import type { HitModel } from "./materials/models.ts";
import type { HybridStats, RasterReason } from "../settings/options.ts";
import { drawSections, transmits, type Surface } from "../scene/sections.ts";
import { drawInstances } from "../scene/attributes.ts";
import type { CompiledNodeMaterial } from "../../types.ts";

export const coverageColors = {
  full: "#27d987", partial: "#ffda41", raster: "#ff8b29", risk: "#ef334d", overlay: "#3994ff",
} as const;
export type Coverage = keyof typeof coverageColors;

export interface HybridIssue {
  reason: string;
  slot?: string;
  needs?: string[];
  action: string;
}

export interface HybridDraw {
  object: string;
  objectId: number;
  path: string;
  material: string;
  materialId: number;
  materialType: string;
  /** Lighting evaluated at a secondary hit. Omitted for raster and visibility only. */
  hitModel?: HitModel;
  /** Receiver used by the camera reflection, independently of the secondary hit. */
  reflectionInput?: ReflectionInput;
  group: number | null;
  materialIndex: number | null;
  start: number;
  count: number;
  instances: number;
  coverage: Coverage;
  role: "surface" | "shadow" | "blend" | "effect" | "volume" | "transmission" | "decal" | "raster" | "overlay";
  alphaTest: number;
  compiled: string[];
  /** Quality information, independent of which slots were compiled. */
  packedTextures: string[];
  issues: HybridIssue[];
}

export interface HybridReport {
  version: 1;
  scene: string;
  camera: string;
  active: boolean;
  rasterReason: RasterReason | null;
  stats: HybridStats;
  counts: Record<Coverage, number>;
  materials: number;
  objects: number;
  draws: HybridDraw[];
}

function action(reason: string) {
  if (reason === "surface-compiling") return "正在后台编译新材质。主画面保留此对象，编译完成前反射和间接光暂时没有它，不透光的物体仍有阴影。";
  if (reason === "drawing-pipeline") return "自定义绘制管线控制剔除和提交。本视图沿用原管线，未注入逐物体回调。";
  if (reason === "indirect-draw") return "间接绘制由 GPU 决定实际几何范围。主视图保留原绘制，光线跳过该对象。";
  if (reason === "ray-coverage") return "主视图保留 Three 覆盖率。光线按命中点估算像素宽度和线框边距，用单次采样近似散列和多重采样边缘。";
  if (reason === "custom-blend") return "混合依赖目标缓冲区、特殊排序或未启用世界特效。保留主视图，二次光线跳过该绘制。";
  if (reason === "blend-rgb") return "光线按距离合成自定义 RGB 混合因子。独立 Alpha 方程和屏幕排序仅在主视图生效。";
  if (reason === "overlay" || reason === "camera-layers") return "保留独立合成。若需要被光线命中，请提供主视图中的世界空间表面。";
  if (reason === "outline") return "这是另一个网格的描边外壳，只由主相机绘制，否则会挡住该网格的环境光。需要让光线命中时，将 userData.threeRTTraced 设为 true。";
  if (reason === "transparent" || reason === "depthWrite") return "保留透明排序。镂空面片可用不透明材质加 alphaTest，贴花可显式标记 threeRTDecal。";
  if (reason === "volume") return "体积沿有界光线分段采样，最多 64 步。二次光使用点光、聚光及自发光，屏幕深度只在主视图生效。";
  if (reason === "volume-input") return "体积需要可逆的球或盒体边界和可重算的世界空间散射。检查体积数、贴图、灯光与自定义输出。";
  if (reason === "effect-coverage") return "二次射线在交点处计算透明度和裁剪。主视图的 MSAA 多采样边缘不会复制到倒影。";
  if (reason === "effect-input") return "检查粒子槽位和缓冲区。每个面片读取同一粒子的属性，支持直接按实例索引的浮点存储缓冲。依赖屏幕或任意跨粒子寻址的效果保留光栅结果。";
  if (reason === "effect-range") return "检查粒子 drawRange 和索引。每个效果对象最多可寻址 1,048,576 个实例。";
  if (reason === "effect-count") return "未声明的特效超过 32768 个粒子，不进入光线。用 threeRTEffect 声明后没有这个上限。";
  if (reason === "effect-visibility") return "开启反射或间接光后，光线才会采样特效。";
  if (reason === "effect-blend") return "特效需要深度测试。支持普通、加法及预乘的乘法与减法混合。屏幕叠加请用 threeRTComposite。";
  if (reason === "blend") return "主视图保留原透明排序。光线按命中距离合成，层数可用 maxTransparentLayers 设置。彩色阴影使用薄片透光近似。";
  if (reason === "effect") return "特效保留光栅合成，反射和间接光使用面向主相机的近似几何。默认面片允许从背面命中。";
  if (reason === "decal-visibility") return "贴花在主视图由光栅合成。开启反射或间接光后可在二次命中点混合。";
  if (reason === "decal-blending") return "投影贴花支持普通透明混合。其他混合或透射效果请单独合成。";
  if (reason === "wireframe" || reason === "lines") return "保留光栅线条。对普通线条和 Line2 可启用世界特效。依赖自定义顶点程序的拖尾可使用带宽度的网格。";
  if (reason.startsWith("alpha") || reason === "custom-alpha" || reason === "maskNode" || reason === "opacityNode")
    return "检查贴图的 UV 通道和遮罩节点。使用可采样的二维图、局部属性或数值 alphaTest，避免依赖屏幕导数。";
  if (reason === "native-library") return "宿主着色器库较旧。去掉 --js-only，重新构建原生程序和脚本。";
  if (reason === "ray-query-unavailable") return "本次设备未提供 ray query，使用支持硬件光追的宿主复测。";
  if (reason === "storage-limit") return "检查设备每阶段的存储缓冲数量和单个缓冲的绑定大小。前者可尝试关闭诊断计数或减少独立材质灯光，后者可减少几何或实例。";
  if (reason === "position-stack") return "检查骨架绑定、蒙皮权重和变形目标。需要可读取的几何属性。";
  if (reason === "instanced-morph") return "实例 morph 需要至少两个实例、相对位置目标和 setMorphAt 写入的浮点权重。支持配套法线，颜色 morph、绝对目标和 GPU 专用权重保留主视图。";
  if (reason === "position-instance") return "实例变形要求有效的实例矩阵和数量。每个实例需有可读取的属性。";
  if (reason === "position-data") return "检查顶点输入、纹理、每批实例分段数以及 GPU 存储和调度上限。";
  if (reason === "position-input") return "检查 positionNode 读取的 UV、法线及自定义属性是否覆盖所有顶点。";
  if (reason === "positionNode" || reason === "geometryNode" || reason === "vertexNode" || reason === "displacementMap" || reason === "depthNode")
    return "为光线提供实际变形后的顶点，例如蒙皮、形变目标或已更新的 position 属性。";
  if (reason.startsWith("index-") || reason === "position-attribute" || reason === "draw-range")
    return "检查顶点、索引和绘制区间，确保三角形引用的顶点有效。";
  if (reason.startsWith("transmission")) return "使用可追踪的玻璃表面及可在命中点求值的透射参数，并启用反射或间接光。";
  if (reason === "shadow-transmission") return "将 renderer.shadowMap.transmitted 设为 true，让阴影颜色参与计算。";
  if (reason === "texture") return "检查贴图类型、UV 通道、格式与纹理预算。保留可采样的二维或立方体纹理。";
  if (reason === "approximation") return "对照材质在主视图和反射中的外观，必要时提供简化的命中材质。";
  if (reason === "area-light") return "矩形面光源使用投影立体角和代表方向近似。主视图仍用 Three 的 LTC，高光形状和掠射角可能不同。";
  if (reason === "scene-light") return "有光源或投影纹理未参与二次命中着色。请核对该物体在反射中的照明。";
  if (reason === "material-model") return "二次命中无法复现该着色模型。请检查倒影，或为光追提供可求值的颜色输出。";
  if (reason === "toon-step") return "光追命中没有屏幕导数，默认卡通分界使用硬边。可提供 gradientMap 控制色阶。";
  if (reason === "material-feature") return "此物理特性仅由主视图评估。可用粗糙度、金属度和颜色提供近似。";
  if (reason === "node" || reason === "node-fallback")
    return "查看缺失输入。可用 rayTraced(raster, traced) 为该节点提供只依赖命中点的分支。";
  return "当前绘制保留光栅结果。请检查对应的视图、几何或材质设置。";
}

export function problem(reason: string, slot?: string, needs?: string[]): HybridIssue {
  return { reason, slot, needs, action: action(reason) };
}

const safeRaster = new Set(["transparent", "depthWrite", "custom-blend", "wireframe", "lines", "transmission", "decal-visibility","effect-visibility","effect-blend","effect-count"]);

function objectPath(object: THREE.Object3D) {
  const path: string[] = [];
  for (let o: THREE.Object3D | null = object; o; o = o.parent) path.push(o.name || o.type + "#" + o.id);
  return path.reverse().join("/");
}

type Drawable = THREE.Mesh | THREE.Sprite | THREE.Line | THREE.Points;

export function compositeOnly(object: THREE.Object3D, material: THREE.Material) {
  return object.userData.threeRTComposite === true || material.userData.threeRTComposite === true;
}

// Created only for an explicit diagnostic pass. Reports contain plain values,
// never scenes, GPU handles, code snippets or references to game objects.
export class HybridInspector {
  readonly visual: boolean;
  private entries: HybridDraw[] = [];
  private readonly lookup = new Map<THREE.Object3D, Map<THREE.Material, HybridDraw>>();
  private readonly colors = new Map<string, { material: THREE.NodeMaterial; frame: number }>();
  private frame = 0;
  report: HybridReport | null = null;

  constructor(visual = false) { this.visual = visual; }

  begin() {
    this.entries = [];
    this.lookup.clear();
    this.frame++;
    this.report = null;
  }

  record(o: Drawable, m: THREE.Material, group: number, start: number, count: number, reason?: string) {
    const overlay = reason === "overlay" || reason === "camera-layers";
    const coverage: Coverage = overlay ? "overlay" : !reason ? "full" : safeRaster.has(reason) ? "raster" : "risk";
    const row: HybridDraw = {
      object: o.name || o.type, objectId: o.id, path: objectPath(o),
      material: m.name || m.type, materialId: m.id, materialType: m.type,
      group: group < 0 ? null : group, materialIndex: group < 0 ? null : o.geometry.groups[group]?.materialIndex ?? null,
      start, count, instances: drawInstances(o),
      coverage, role: overlay ? "overlay" : reason ? "raster" :
        transmits(m) ? "transmission" : "surface",
      alphaTest: m.alphaTest, compiled: [], packedTextures: [], issues: reason ? [problem(reason)] : [],
    };
    this.entries.push(row);
    let list = this.lookup.get(o);
    if (!list) this.lookup.set(o, list = new Map());
    list.set(m, row);
    return row;
  }

  /** Only the camera draws this, as it should be. */
  keep(row: HybridDraw, reason: string) {
    this.reject(row, reason);
    row.coverage = "raster";
  }

  reject(row: HybridDraw, reason: string) {
    row.coverage = "risk";
    row.role = "raster";
    row.issues.push(problem(reason));
  }

  /** The shader of the rays does not know it yet. `solid`: it has its shadow. */
  wait(row: HybridDraw, solid: boolean) {
    if (!solid) return this.reject(row, "surface-compiling");
    row.coverage = "partial";
    row.issues.push(problem("surface-compiling"));
  }

  other(o: THREE.Object3D, reason?: string) {
    if (o instanceof THREE.Mesh) {
      drawSections(o, (m, group, start, count) => this.record(o, m, group, start, count, reason));
    } else if (o instanceof THREE.Line || o instanceof THREE.Points || o instanceof THREE.Sprite) {
      const materials = Array.isArray(o.material) ? o.material : [o.material];
      const count = o.geometry.index?.count ?? o.geometry.getAttribute("position")?.count ?? 0;
      for (const m of materials) if (m.visible) this.record(o, m, -1, 0, count, reason ??
        (o instanceof THREE.Line && !compositeOnly(o, m) ? "lines" : "overlay"));
    }
  }

  shade(row: HybridDraw, compiled: CompiledNodeMaterial | undefined, applied: boolean, notes: HybridIssue[]) {
    if (compiled) {
      if (applied) row.compiled = Array.from(new Set([...row.compiled,...compiled.used]));
      for (const d of compiled.dropped) {
        if (!row.issues.some(i=>i.reason==="node" && i.slot===d.slot)) notes.push(problem("node", d.slot, d.needs));
      }
      for (const a of compiled.approximations) notes.push(problem("approximation", undefined, [a]));
    }
    row.issues.push(...notes);
    if (notes.length && row.coverage !== "risk") row.coverage = notes.some(n => n.reason === "node-fallback" || n.reason === "material-model") ? "risk" : "partial";
  }

  finish(scene: THREE.Scene, camera: THREE.Camera, stats: HybridStats) {
    const counts: HybridReport["counts"] = {full: 0, partial: 0, raster: 0, risk: 0, overlay: 0};
    const reason = stats.rasterReason;
    if (reason && !this.entries.length) {
      scene.traverseVisible(o => {
        if (o.layers.test(camera.layers)) this.other(o, reason);
      });
    }
    const materials = new Set<number>();
    for (const row of this.entries) {
      if (reason) delete row.reflectionInput;
      else if (row.reflectionInput === "surface" && !stats.reflectionGuide) row.reflectionInput = "fallback";
      if (reason && row.role !== "raster" && row.role !== "overlay") {
        row.coverage = "risk";
        row.role = "raster";
        row.issues.push(problem(reason));
      }
      counts[row.coverage]++;
      materials.add(row.materialId);
    }
    this.report = { version: 1, scene: scene.name || scene.type, camera: camera.name || camera.type,
      active: stats.active, rasterReason: reason, stats: { ...stats }, counts, materials: materials.size,
      objects: this.lookup.size, draws: this.entries };
    for (const [key, entry] of this.colors) {
      if (entry.frame + 1 < this.frame) {
        entry.material.dispose();
        this.colors.delete(key);
      }
    }
  }

  // Debug material replacements are local to the view. Preserve primitive
  // topology, depth, coverage, and the game's vertex placement where possible.
  color(o: THREE.Object3D, source: THREE.Material) {
    const row = this.lookup.get(o)?.get(source);
    if (!this.visual || !row) return source;
    const key = [o.type, source.id, source.version, row.coverage].join(",");
    let entry = this.colors.get(key);
    const mat = source as Surface;
    if (!entry) {
      const m = o instanceof THREE.Sprite ? new THREE.SpriteNodeMaterial()
        : o instanceof THREE.Points ? new THREE.PointsNodeMaterial()
        : o instanceof THREE.Line ? new THREE.LineBasicNodeMaterial()
        : new THREE.MeshBasicNodeMaterial();
      const c = new THREE.Color(coverageColors[row.coverage]);
      m.outputNode = vec4(c.r, c.g, c.b, 1);
      m.toneMapped = m.fog = false;
      m.side = mat.side;
      m.positionNode = mat.positionNode ?? null;
      m.vertexNode = mat.vertexNode ?? null;
      m.depthWrite = mat.depthWrite;
      m.depthTest = mat.depthTest;
      m.transparent = mat.transparent;
      m.polygonOffset = mat.polygonOffset;
      m.polygonOffsetFactor = mat.polygonOffsetFactor;
      m.polygonOffsetUnits = mat.polygonOffsetUnits;
      if (mat.alphaTest > 0) Object.assign(m, { map: mat.map, alphaMap: mat.alphaMap, vertexColors: mat.vertexColors });
      if (m instanceof THREE.PointsNodeMaterial) m.size = (source as THREE.PointsMaterial).size ?? 1;
      this.colors.set(key, entry = { material: m, frame: this.frame });
    }
    entry.frame = this.frame;
    entry.material.alphaTest = source.alphaTest;
    entry.material.opacity = source.opacity;
    return entry.material;
  }

  dispose() {
    for (const entry of this.colors.values()) entry.material.dispose();
    this.colors.clear();
    this.begin();
  }
}
