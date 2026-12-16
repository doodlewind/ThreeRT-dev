// Build-time AST module planner for ThreeRT PlayStation Vita (`threert-vita-console`).
// Adapts `android/tools/plan.ts` for PS Vita's QuickJS + hardware GXM (`__gxm3d`) runtime:
// - Rewrites ESM import/export/import()/import.meta/static-blocks into ModulePlan offsets
//   (no publisher source or assets are packaged; only verified SHA-256 digests and UTF-16 edit spans).
// - Substitutes BOTH `WebGLRenderer` and `WebGPURenderer` with `globalThis.__threeRTCreateRenderer`
//   so neither WebGL context creation nor slow WGSL NodeBuilder string compilation runs on QuickJS.
// - Substitutes `PMREMGenerator` with `globalThis.__threeRTCreatePMREM`.
// - Hooks `RenderPipeline` & `PassNode` constructors via `globalThis.__threeRTGraph(this)`.
// - Hooks `GLTFLoader.setMeshoptDecoder` to substitute `globalThis.__threeRTMeshopt` (native ARMv7 Rust).

import { parse } from "acorn";
import { ancestor, simple } from "acorn-walk";
import { createHash } from "node:crypto";
import { applyPlan, type Edit, type ModulePlan } from "../../../android/runtime/modules.ts";

const parseModule = (code: string) =>
  parse(code, { ecmaVersion: "latest", sourceType: "module" });

const literal = (n: any) =>
  n.type === "Literal"
    ? n.value
    : n.type === "TemplateLiteral" && !n.expressions.length
      ? n.quasis[0].value.cooked
      : null;

const key = (n: any) => (n?.computed ? literal(n.property) : n?.property?.name);

export function planVitaModule(bytes: Uint8Array, renderer?: string) {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const ast = parseModule(source);
  const edits: Edit[] = [];
  const imports: string[] = [];
  const exports: [string, string][] = [];
  const children = new Set<string>();
  const classes = new Map<string, { node: any; ctor: any; name: string }>();
  const plan: ModulePlan = {
    length: source.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    edits,
  };

  function replace(n: any, code: string) {
    edits.push([n.start, n.end, code]);
  }

  function instrumentGeometryAndLoaders(n: any) {
    const methods = new Set(n.body.body.map((m: any) => m.key?.name));
    if (
      methods.has("setDRACOLoader") &&
      methods.has("setKTX2Loader") &&
      methods.has("setMeshoptDecoder")
    ) {
      const setMeshopt = n.body.body.find(
        (m: any) => m.key?.name === "setMeshoptDecoder",
      )?.value;
      const paramName = setMeshopt?.params?.[0]?.name;
      if (setMeshopt?.body && paramName) {
        const at = setMeshopt.body.start + 1;
        edits.push([
          at,
          at,
          `${paramName}=globalThis.__threeRTMeshopt||${paramName};`,
        ]);
      }
    }
    if (
      methods.has("computeVertexNormals") &&
      methods.has("computeBoundingBox") &&
      methods.has("computeBoundingSphere")
    ) {
      for (const [mName, hook] of [
        ["computeVertexNormals", "__threeRTComputeNormals"],
        ["computeBoundingBox", "__threeRTComputeBBox"],
        ["computeBoundingSphere", "__threeRTComputeBSphere"],
      ] as const) {
        const fn = n.body.body.find((m: any) => m.key?.name === mName)?.value;
        if (fn?.body) {
          const at = fn.body.start + 1;
          edits.push([at, at, `if(globalThis.${hook}?.(this))return;`]);
        }
      }
    }
  }

  let statics = 0;
  ancestor(ast, {
    ClassExpression(n: any) {
      const methods = new Set(n.body.body.map((m: any) => m.key?.name));
      if (
        renderer &&
        methods.has("fromCubemap") &&
        methods.has("fromEquirectangular") &&
        methods.has("fromScene")
      ) {
        replace(n, "globalThis.__threeRTCreatePMREM");
        return;
      }
      instrumentGeometryAndLoaders(n);
    },
    ClassDeclaration(n: any) {
      instrumentGeometryAndLoaders(n);
    },
    MetaProperty(n: any) {
      if (n.meta.name === "import") replace(n, "__trtMeta");
    },
    ImportExpression(n: any) {
      const path = literal(n.source);
      if (!path) throw Error("Bundle dynamic import specifiers before packaging");
      children.add(path);
      edits.push([n.start, n.source.start, "__trtLoad("]);
    },
    ImportDeclaration(n: any) {
      const path = n.source.value;
      const index = imports.push(path) - 1;
      children.add(path);
      const declarations = n.specifiers.map((item: any) => {
        const name =
          item.type === "ImportDefaultSpecifier"
            ? "default"
            : item.imported?.name;
        const getter = name === undefined ? "" : "[" + JSON.stringify(name) + "]";
        return item.local.name + "=__trtDeps[" + index + "]" + getter;
      });
      replace(n, declarations.length ? "const " + declarations.join(",") + ";" : ";");
    },
    ExportNamedDeclaration(n: any) {
      if (n.source) throw Error("Re-exports require bundled modules");
      if (n.declaration) {
        edits.push([n.start, n.declaration.start, ""]);
        for (const d of n.declaration.declarations ?? [n.declaration]) {
          if (!d.id?.name) throw Error("Destructured export");
          exports.push([d.id.name, d.id.name]);
        }
      } else {
        replace(n, ";");
        for (const spec of n.specifiers) {
          exports.push([spec.exported.name, spec.local.name]);
        }
      }
    },
    ExportDefaultDeclaration(n: any) {
      const name = n.declaration.id?.name;
      edits.push([
        n.start,
        n.declaration.start,
        name ? "" : "const __trtDefault=",
      ]);
      exports.push(["default", name ?? "__trtDefault"]);
    },
    ExportAllDeclaration() {
      throw Error("Bundle star exports before packaging");
    },
    StaticBlock(n: any) {
      const start = source.indexOf("{", n.start);
      edits.push([n.start, start, "static __trtBlock" + statics++ + "=(()=>"]);
      edits.push([n.end, n.end, ")();"]);
    },
    AssignmentExpression(n: any, path: any[]) {
      const name = key(n.left);
      if (
        n.left.object?.type !== "ThisExpression" ||
        !/^is(?:RenderPipeline|PassNode|WebGLRenderer|WebGLRenderTarget|WebGPUBackend|WebGLBackend|WebGPURenderer)$/.test(
          name,
        )
      ) {
        return;
      }
      const cls = path.findLast(
        (m) => m.type === "ClassExpression" || m.type === "ClassDeclaration",
      );
      if (!cls) return;
      const parent = path[path.indexOf(cls) - 1];
      const varName = parent?.id?.name ?? cls.id?.name;
      const ctor = cls.body.body.find((m: any) => m.kind === "constructor")?.value;
      if (!varName || !ctor) return;
      if (!classes.has(name)) {
        classes.set(name, { node: cls, ctor, name: varName });
      }
    },
  } as any);

  if (imports.length) plan.imports = imports;
  if (exports.length) plan.exports = exports;

  if (renderer) {
    for (const marker of ["isRenderPipeline", "isPassNode"]) {
      const cls = classes.get(marker);
      if (!cls) continue;
      const at = cls.ctor.body.end - 1;
      edits.push([at, at, ";globalThis.__threeRTGraph?.(this);"]);
    }

    const gl = classes.get("isWebGLRenderer");
    const gpu = classes.get("isWebGPURenderer");
    const oldBackend = classes.get("isWebGLBackend");
    const gpuBackend = classes.get("isWebGPUBackend");
    const target = classes.get("isWebGLRenderTarget");

    const substitute = (cls: NonNullable<typeof gl>, expr: string) => {
      if (cls.node.type !== "ClassExpression") {
        throw Error("Expected bundled class expression for " + cls.name);
      }
      replace(cls.node, expr);
    };

    if (target && target.node.superClass?.type === "Identifier") {
      substitute(target, target.node.superClass.name);
    }
    if (oldBackend && oldBackend.node.type === "ClassExpression") {
      substitute(oldBackend, "null");
    }
    if (gpuBackend && gpuBackend.node.type === "ClassExpression") {
      substitute(gpuBackend, "null");
    }

    if (renderer === "webgl" && gl) {
      plan.path = "migrated";
      substitute(gl, "globalThis.__threeRTCreateRenderer");
    } else if (renderer === "webgpu" && gpu) {
      plan.path = "webgpu";
      substitute(gpu, "globalThis.__threeRTCreateRenderer");
    } else {
      throw Error(
        "Unsupported Vita renderer graph " + JSON.stringify([...classes.keys()]),
      );
    }
  }

  edits.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let previous = -1;
  plan.edits = edits.filter(([start, end]) => {
    if (start < previous) {
      if (end > previous) throw Error("Conflicting Vita module transformations");
      return false;
    }
    previous = end;
    return true;
  });

  const result = applyPlan(source, plan);
  const checked = parseModule(result);
  simple(checked, {
    AssignmentExpression(n: any) {
      if (
        n.left.object?.type === "ThisExpression" &&
        /^isWebG(?:L|PU)(?:Backend|Renderer)$/.test(key(n.left))
      ) {
        throw Error("Unconverted GL/WebGPU renderer in Vita module plan");
      }
    },
  });

  return { plan, children };
}
