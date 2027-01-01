import test from "node:test";
import assert from "node:assert/strict";
import * as T from "three/webgpu";
import { batchColor, cubeTexture, float, instanceColor, instanceIndex, positionGeometry, screenUV, texture, vec3, vec4 } from "three/tsl";
import { createHybridPass, coverageColors } from "@threert/three/hybrid";
import { compileNodeMaterial } from "../src/tsl.ts";
import type { NodeMaterialFrame } from "../src/types.ts";
import { drawnCorners, drawnTriangle } from "../src/virtual/drawn.ts";
import { RayGeometry } from "../src/hybrid/tables/rays/geometry.ts";
import { drawSections, geometryIssue, materialIssue, sectionPacket, type DrawSection } from "../src/hybrid/scene/sections.ts";
import { decalSettings } from "../src/hybrid/scene/decals.ts";
import { HybridInspector } from "../src/hybrid/tables/diagnostics.ts";
import { MotionTable } from "../src/hybrid/tables/motion.ts";

function sections(o: T.Mesh) {
  const out: DrawSection[] = [];
  drawSections(o, (material, group, start, count) => out.push({ material, group, start, count }));
  return out;
}

test("groups follow Three's individual draws, including hidden and absent slots", () => {
  const g = new T.BoxGeometry(), m = new T.MeshStandardMaterial();
  const a = new T.MeshStandardMaterial({ alphaTest: 0.5 });
  const hidden = new T.MeshStandardMaterial({ visible: false });
  const one = new T.Mesh(g, m);
  assert.deepEqual(sections(one), [{ material: m, group: -1, start: 0, count: 36 }]);
  assert.equal(sectionPacket(g, sections(one), false), undefined);
  const many = new T.Mesh(g, [m, hidden, a, m]);
  g.setDrawRange(3, 21);
  const parts = sections(many);
  assert.deepEqual(parts.map(p => [p.group,p.start,p.count]), [[0,3,3],[2,12,6],[3,18,6]]);
  assert.deepEqual(Array.from(sectionPacket(g, parts, false)!), [3,3,0,12,6,1,18,6,0]);
  g.clearGroups();
  assert.equal(sections(many).length, 0);
  assert.equal(sections(one)[0].count, 21);
});

test("misaligned draw starts share the original vertices and cache only the index slice", () => {
  for (const g of [new T.BoxGeometry(), new T.BoxGeometry().toNonIndexed()]) {
    const o = new T.Mesh(g, new T.MeshStandardMaterial());
    const table = new RayGeometry();
    g.setDrawRange(1, 8);
    table.begin();
    const parts = sections(o);
    const slice = table.align(o, table.get(o), parts);
    assert.equal(parts[0].start, 0);
    assert.equal(parts[0].count, 6);
    assert.equal(slice.getAttribute("position"), g.getAttribute("position"));
    assert.deepEqual(Array.from(slice.index!.array), g.index ? Array.from(g.index.array.slice(1,7)) : [1,2,3,4,5,6]);
    table.end();
    table.begin();
    assert.equal(table.align(o, g, sections(o)), slice);
    assert.equal(table.preparedBytes, 0);
    g.setDrawRange(2,6);
    assert.notEqual(table.align(o, g, sections(o)).index, slice.index);
    table.dispose();
  }
});

test("unsupported draw properties retain per-group reasons without hiding valid siblings", () => {
  const base = new T.MeshStandardNodeMaterial();
  const warped = new T.MeshStandardNodeMaterial();
  warped.positionNode = positionGeometry.mul(0.7);
  assert.equal(materialIssue(base,true),undefined);
  assert.equal(materialIssue(warped,true),"positionNode");
  base.alphaTest = 0.3;
  base.opacityNode = screenUV.x;
  // A node-driven cutout is validated by the hit compiler per geometry.
  assert.equal(materialIssue(base,true),undefined);
  const hit = compileNodeMaterial(base,{hybrid:{}});
  assert.deepEqual(hit.dropped.map(d=>d.slot),["opacityNode"]);
  assert.ok(hit.dropped[0].needs.some(reason=>reason.includes("screen")));
  const g = new T.PlaneGeometry();
  const o = new T.Mesh(g,base);
  assert.equal(geometryIssue(o), undefined);
  g.index!.setX(0, 999);
  g.index!.needsUpdate = true;
  assert.equal(geometryIssue(o), "index-out-of-bounds");
});

test("opaque, glass and projected groups have separate ray participation", () => {
  const solid = new T.MeshStandardMaterial();
  const glass = new T.MeshPhysicalMaterial({ transmission: 0.4 });
  const ink = new T.MeshBasicMaterial({ transparent: true, depthWrite: false });
  const o = new T.Mesh(new T.BoxGeometry(), [solid,glass,ink]);
  assert.equal(decalSettings(o,ink), undefined);
  assert.equal(materialIssue(ink,true),"transparent");
  ink.userData.threeRTDecal = { depth: 0.08, minNormalDot: 0.65 };
  o.renderOrder = 8;
  const decal = decalSettings(o,ink);
  assert.deepEqual(decal, { depth:0.08,minNormalDot:0.65,order:8 });
  assert.equal(materialIssue(ink,true,decal), undefined);
  assert.equal(materialIssue(ink,false,decal), "decal-visibility");
  const parts = sections(o);
  parts[2].decal = decal;
  assert.deepEqual(Array.from(sectionPacket(o.geometry,parts,true)!), [0,6,0,6,6,1,12,6,1]);
  o.userData.threeRTDecal = false;
  assert.equal(decalSettings(o,ink), undefined);
});

test("independent motion identities follow materials through group reorder", () => {
  const a = new T.MeshStandardMaterial({ roughness:0.1 });
  const b = new T.MeshStandardMaterial({ roughness:0.9 });
  const o = new T.Mesh(new T.BoxGeometry(),[a,b]);
  const motion = new MotionTable(true);
  const frame = (order: T.Material[]) => {
    motion.begin();
    return order.map(m => {
      const batch = motion.register(o,1,m);
      motion.add(o,batch,0,o.matrixWorld,undefined,undefined,m);
      return { offset:batch.offset, rough:batch.receiver, id:batch.instances[0].id };
    });
  };
  const [x,y] = frame([a,b]);
  const [v,u] = frame([b,a]);
  assert.notEqual(x.id,y.id);
  assert.deepEqual([v.id,u.id],[y.id,x.id]);
  assert.deepEqual([v.rough,u.rough],[0.9,0.1]);
  assert.deepEqual([x.offset,y.offset],[0,1]);
  assert.deepEqual([v.offset,u.offset],[1,0]);
});

test("hybrid compiles shared TSL expressions once, including the instance index and preserving slots on raster-only input", () => {
  const m = new T.MeshPhysicalNodeMaterial();
  const t = new T.Texture();
  const film = texture(t).r.mul(0.6);
  m.colorNode = vec3(film);
  m.roughnessNode = film.mul(0.7);
  m.clearcoatNode = film;
  const shared = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(shared.used, ["colorNode", "roughnessNode", "clearcoatNode"]);
  assert.equal(shared.code.match(/\bmsample\(/g)?.length, 1);
  assert.deepEqual(shared.textures, [t]);
  assert.deepEqual(shared.dropped, []);
  m.roughnessNode = float(instanceIndex).mul(0.1);
  const copies = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(copies.used, shared.used);
  assert.match(copies.code, /hit\.inst/);
  assert.match(compileNodeMaterial(m).code, /object_copy_index/);
  m.roughnessNode = screenUV.x;
  const partial = compileNodeMaterial(m, { hybrid: {} });
  assert.deepEqual(partial.used, ["colorNode", "clearcoatNode"]);
  assert.deepEqual(partial.dropped.map(d => d.slot), ["roughnessNode"]);
  assert.doesNotMatch(partial.code, /object_copy_index|hit\.inst/);
});

test("a material that shows its triangles shows those that a ray meets", () => {
  const m = new T.MeshStandardNodeMaterial(), frame = { mesh: () => false };
  m.userData.threeRTDrawn = true;
  m.colorNode = vec3(drawnCorners as never).mul(float(drawnTriangle as never));
  const program = compileNodeMaterial(m, { hybrid: frame });
  assert.deepEqual([program.dropped, program.hybridSurface, program.used], [[], true, ["colorNode"]]);
  // A cluster's triangle has a mark in the highest bit of its number.
  assert.match(program.code, /hit\.tri & 0x7fffffffu/);
  assert.match(program.code, /hit\.bary/);
});

test("a program reads the color of the instance, and has that of the material itself where no node says it", () => {
  const has = (...traits: string[]) => ({ hybrid: { mesh: (trait: string) => traits.includes(trait) } });
  const m = new T.MeshStandardNodeMaterial({ color: 0xff0000 }), frame = { material: m } as unknown as NodeMaterialFrame;
  for (const [node, trait, value] of [[instanceColor, "instanceColor", "rayTint.rgb"], [batchColor.rgb, "batchColor", "rayTint"]] as const) {
    m.colorNode = vec3(node).mul(0.5);
    m.emissiveNode = null;
    const colored = compileNodeMaterial(m, has("instances", trait));
    assert.deepEqual([colored.dropped, colored.hybridSurface, colored.inputs.tint, colored.ownColor], [[], true, true, undefined]);
    assert.ok(colored.code.includes(value));
    // Three.js has black for a mesh without such colors.
    const plain = compileNodeMaterial(m, has("instances"));
    assert.deepEqual([plain.dropped, plain.inputs.tint], [[], false]);
    assert.doesNotMatch(plain.code, /rayTint/);
    m.colorNode = null;
    m.emissiveNode = vec3(node);
    const glows = compileNodeMaterial(m, has("instances", trait));
    assert.deepEqual([glows.used, glows.ownColor], [["emissiveNode"], true]);
    assert.match(glows.code, /o\.base \*= m\.mp\[0\]\.xyz;/);
    assert.deepEqual(glows.params(frame).slice(0, 3), [1, 0, 0]);
  }
});

test("a final color is not multiplied by the colors of vertices or instances, which stand in the unit of a hit", () => {
  const m = new T.MeshBasicNodeMaterial();
  m.fragmentNode = vec4(0, 1, 0, 1);
  assert.doesNotMatch(compileNodeMaterial(m, { hybrid: {} }).code, /base\.emissive/);
  assert.match(compileNodeMaterial(m).code, /\* base\.emissive;/);
  m.fragmentNode = null;
  m.colorNode = vec3(0, 1, 0);
  assert.match(compileNodeMaterial(m, { hybrid: {} }).code, /\* base\.emissive;/);
});

test("new material shaders fall back cleanly on older desktop hosts", () => {
  let destroyed = 0, draws = 0;
  const device = { createRayScene: () => ({ library: "old", destroy() { destroyed++; } }) };
  const renderer = { backend: { device }, getRenderTarget: () => null, render() { draws++; } } as unknown as T.WebGPURenderer;
  const pass = createHybridPass(renderer, { reflectionSamples: 1, diagnostics: true });
  assert.equal(pass.available, false);
  pass.render(new T.Scene(), new T.PerspectiveCamera());
  assert.equal(pass.stats.rasterReason, "native-library");
  assert.equal(draws, 1);
  pass.dispose();
  assert.equal(destroyed, 1);
});

test("hybrid clearcoat, local probes and explicit mip stay independent of screen-only slots", () => {
  const m = new T.MeshPhysicalNodeMaterial();
  const t = new T.CubeRenderTarget(32).texture;
  m.emissiveNode = cubeTexture(t,positionGeometry).level(float(1.25)).rgb;
  m.envNode = vec3(screenUV,0);
  m.clearcoatNode = float(0.65);
  m.clearcoatRoughnessNode = float(0.1);
  const hit = compileNodeMaterial(m, { hybrid:{} });
  assert.deepEqual(hit.used, ["emissiveNode","clearcoatNode","clearcoatRoughnessNode"]);
  assert.deepEqual(hit.dropped.map(d => d.slot), ["envNode"]);
  assert.ok(hit.dropped[0].needs.some(n => n.includes("screen space")));
  assert.equal(hit.textures[0], t);
  assert.match(hit.code, /msample_cube\(.+1\.25/);
  assert.match(hit.code, /object_local_position\(hit\)/);
  assert.deepEqual(hit.approximations, []);
  const partial = compileNodeMaterial(m, { hybrid:{ unavailable:new Set([t]) } });
  assert.deepEqual(partial.used, ["clearcoatNode","clearcoatRoughnessNode"]);
  assert.equal(partial.textures.length, 0);
  const original = compileNodeMaterial(m);
  assert.doesNotMatch(original.code, /msample_cube|coat\.x/);
});

test("diagnostics are opt-in, immutable across gathers and honest about hardware fallback", () => {
  const renderer = { backend: {}, getRenderTarget: () => null, render() {} } as unknown as T.WebGPURenderer;
  const pass = createHybridPass(renderer);
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera();
  const m = new T.MeshStandardMaterial();
  const mesh = new T.Mesh(new T.BoxGeometry(),[m,m,m,m,m,m]);
  scene.add(mesh);
  pass.render(scene,camera);
  assert.equal(pass.diagnostics,null);
  pass.setDiagnostics("report");
  pass.render(scene,camera);
  const last = () => pass.diagnostics;
  const report = last()!;
  assert.equal(report.rasterReason,"ray-query-unavailable");
  assert.equal(report.counts.risk, 6);
  assert.equal(report.materials,1);
  assert.equal(report.objects,1);
  assert.equal(report.draws[5].group,5);
  const encoded = JSON.stringify(report);
  mesh.name = "renamed";
  pass.render(scene,camera);
  assert.equal(JSON.stringify(report),encoded);
  assert.equal(last()!.draws[0].object, "renamed");
  pass.setDiagnostics("off");
  assert.equal(last(), null);
  pass.dispose();
  assert.throws(() => pass.setDiagnostics("report"),/disposed/);
});

test("diagnostics distinguish requested compositing, valid groups and omitted node inputs", () => {
  const inspector = new HybridInspector(true);
  const a = new T.MeshPhysicalNodeMaterial(), b = new T.MeshBasicMaterial();
  const o = new T.Mesh(new T.BoxGeometry(), [a,b]);
  inspector.begin();
  const row = inspector.record(o,a,0,0,6);
  const overlay = inspector.record(o,b,1,6,6,"overlay");
  a.roughnessNode = float(0.5);
  a.emissiveNode = vec3(screenUV, 0);
  const result = compileNodeMaterial(a, {hybrid:{}});
  inspector.shade(row,result,true,[]);
  assert.equal(row.coverage,"partial");
  assert.equal(overlay.coverage,"overlay");
  assert.equal(row.compiled[0],"roughnessNode");
  assert.equal(row.issues[0].slot,"emissiveNode");
  assert.notEqual(inspector.color(o,b),b);
  assert.equal(new Set(Object.values(coverageColors)).size,5);
  inspector.dispose();
});
