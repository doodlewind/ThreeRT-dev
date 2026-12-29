/// <reference types="@webgpu/types" />
import test from "node:test";
import assert from "node:assert/strict";
import * as T from "three/webgpu";
import { Fn, attribute, billboarding, float, instanceIndex, instancedArray, instancedBufferAttribute, materialOpacity, modelWorldMatrix, positionGeometry,
  positionLocal, range, screenUV, shapeCircle, spritesheetUV, texture, texture3D, time, uniform, userData, uv, vec2, vec3, vec4,
  vertexIndex } from "three/tsl";
import { softParticles } from "three/addons/tsl/utils/SoftParticles.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { Line2 } from "three/addons/lines/webgpu/Line2.js";
import { ParticlePass, compileParticles, particleDraw } from "../src/hybrid/passes/prepare/particles.ts";
import { compileVolume, volumeShape } from "../src/hybrid/tables/materials/volumes.ts";
import { effectSettings } from "../src/hybrid/scene/effects.ts";
import { blendLayer, materialIssue } from "../src/hybrid/scene/sections.ts";
import { HitNormals } from "../src/hybrid/tables/normals.ts";

function preview() {
  const p=new ParticlePass();
  p.begin(new T.Scene(),new T.PerspectiveCamera(),.25,800,480,.002);
  return p;
}
function ok<A extends object>(value:A) {
  if ("reason" in value) assert.fail(JSON.stringify(value));
  return value as Exclude<A,{reason:string}>;
}

test("Object selections of an effect take precedence over shared materials, and a large one needs a selection",()=>{
  const m=new T.SpriteNodeMaterial();
  const a=new T.Sprite(m),b=new T.Sprite(m);
  assert.equal(effectSettings(a,m),undefined);
  assert.deepEqual(effectSettings(a,m,Infinity),{});
  m.userData.threeRTEffect={batch:true};
  a.userData.threeRTEffect=false;
  assert.equal(effectSettings(a,m,Infinity),undefined);
  assert.deepEqual(effectSettings(b,m),{batch:true});
  a.userData.threeRTEffect={diameter:.1};
  assert.deepEqual(effectSettings(a,m),{diameter:.1});
  assert.ok(particleDraw(a,m));
  assert.ok(!particleDraw(new T.Mesh(),new T.MeshBasicMaterial()));
  delete m.userData.threeRTEffect;
  b.count=5;
  assert.deepEqual(effectSettings(b,m,5),{});
  assert.equal(effectSettings(b,m,4),undefined);
  const cloud=new T.Points(new T.BufferGeometry().setAttribute("position",new T.Float32BufferAttribute(30,3)),new T.PointsMaterial());
  assert.equal(effectSettings(cloud,cloud.material,9),undefined);
  cloud.geometry.setDrawRange(0,9);
  assert.deepEqual(effectSettings(cloud,cloud.material,9),{});
  cloud.userData.threeRTEffect=true;
  assert.deepEqual(effectSettings(cloud,cloud.material,1),{});
});

test("single sprites with a material are one batch, unless their color asks for the sprite", () => {
  const p = preview(), scene = new T.Scene();
  const plain = new T.SpriteMaterial(), placed = new T.SpriteNodeMaterial(), own = new T.SpriteNodeMaterial(), matrix = new T.SpriteNodeMaterial();
  placed.scaleNode = userData("size", "float") as unknown as T.Node<"float">;
  placed.colorNode = vec3(materialOpacity);
  let compiled = 0;
  own.colorNode = Fn(() => {
    compiled++;
    return vec3(userData("glow", "float") as unknown as T.Node<"float">);
  })();
  matrix.colorNode = modelWorldMatrix.mul(vec4(0)).xyz;
  const sprite = (m: T.Material) => {
    const o = new T.Sprite(m as T.SpriteMaterial);
    o.userData = { size: 1, glow: 1 };
    scene.add(o);
    return o;
  };
  const all = [plain, placed, plain, placed, plain].map(sprite);
  const batches = () => [...p.joined()].map(({ sprite, batch }) => [sprite, ok(batch).count]);
  for (const [i, o] of all.entries()) assert.ok(p.join(o, o.material, i === 4));
  assert.deepEqual(batches(), [[all[0], 2], [all[4], 1], [all[1], 2]], "the last one is met by other rays");
  for (const { batch } of p.joined()) ok(batch).block = {} as never;
  p.end();
  assert.deepEqual(batches(), []);
  const lone = [own, matrix].map(sprite);
  const counts = [0, 1, 2].map(() => {
    p.begin(scene, new T.PerspectiveCamera(), 0, 800, 480, 0.002);
    for (const o of lone) assert.equal(p.join(o, o.material, false), false);
    p.end();
    return compiled;
  });
  assert.ok(counts[0] && counts[2] === counts[0], "compiled once, not in every frame");
  // Each is a batch where diagnostics ask for a row of each.
  p.begin(scene, new T.PerspectiveCamera(), 0, 800, 480, 0.002);
  for (const o of all) assert.ok(p.join(o, o.material, false, o));
  assert.equal(batches().length, 5);
  const reads = new T.SpriteNodeMaterial();
  reads.positionNode = screenUV.xyx;
  const failed = p.join(sprite(reads), reads, false);
  assert.ok(failed && !Array.isArray(failed) && failed.slot === "positionNode");
  p.dispose();
});

/** A device that keeps what is written into the buffers of the sprites. */
function recorder(written: Float32Array[]) {
  Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 1, COPY_DST: 2, UNIFORM: 4 } });
  return {
    limits: { maxStorageBufferBindingSize: 1 << 27, maxBufferSize: 1 << 28, maxStorageBuffersPerShaderStage: 8, maxComputeWorkgroupsPerDimension: 65535 },
    createBuffer: ({ size }: GPUBufferDescriptor) => ({ size, destroy() {} }),
    createShaderModule: () => ({}),
    queue: { writeBuffer: (_: GPUBuffer, at: number, data: Float32Array, from: number, length: number) => { written.push(data.slice(from, from + length)); } },
  } as unknown as GPUDevice;
}

test("a sprite is uploaded with what its placement reads of it, and only after a change", () => {
  const written: Float32Array[] = [];
  const p = new ParticlePass({} as T.WebGPURenderer, recorder(written), () => ({}) as GPUBuffer), camera = new T.PerspectiveCamera();
  const material = new T.SpriteMaterial({ rotation: 0.5 }), sprites = [0, 1, 2].map(() => new T.Sprite(material));
  sprites[1].position.set(3, 4, 5);
  sprites[1].scale.set(2, 3, 1);
  sprites[1].center.set(0.25, 1);
  const frame = (seen = sprites) => {
    p.begin(new T.Scene(), camera, 0, 800, 480, 0.002);
    written.length = 0;
    for (const o of seen) {
      o.updateMatrixWorld();
      p.join(o, material, false);
    }
    const [{ batch }] = p.joined();
    ok(batch).block = {} as never;
    p.end();
    return [ok(batch).count, written.length];
  };
  assert.deepEqual(frame(), [3, 1]);
  const [rows] = written, own = rows.length / 3 - 16;
  assert.deepEqual([...rows.subarray(16 + own, 32 + own)], sprites[1].matrixWorld.elements, "its matrix");
  assert.deepEqual([...rows.subarray(32 + own, 32 + 2 * own)].filter(Boolean).sort(), [0.25, 0.5, 1], "its center and the rotation");
  assert.deepEqual(frame(), [3, 0]);
  sprites[2].position.x = 1;
  assert.deepEqual(frame(), [3, 1]);
  sprites[0].center.x = 0;
  assert.deepEqual(frame(), [3, 1]);
  material.rotation = 1;
  assert.deepEqual(frame(), [3, 1]);
  // Each has values of its own next to those of the material.
  sprites[2].center.set(0, 0.75);
  assert.deepEqual(frame(), [3, 1]);
  for (const [i, { center }] of sprites.entries()) {
    const to = (i + 1) * (16 + own), values = written[0].slice(to - own, to).filter(Boolean).sort();
    assert.deepEqual([...values], [center.x, center.y, material.rotation].filter(Boolean).sort());
  }
  // The rows of the others stay as they are if the last one leaves.
  assert.deepEqual(frame(sprites.slice(0, 2)), [2, 0]);
  assert.deepEqual(frame(), [3, 0]);
  assert.deepEqual(frame(sprites.slice(1)), [2, 1]);
  p.dispose();
});

test("sprites in the same plane have a layer each, in the order in which the camera draws them", () => {
  const written: Float32Array[] = [], camera = new T.PerspectiveCamera(), all: T.Sprite[] = [];
  const p = new ParticlePass({} as T.WebGPURenderer, recorder(written), () => ({}) as GPUBuffer);
  const add = (material: T.SpriteMaterial, x: number, order = 0, count = 1) => {
    const o = new T.Sprite(material);
    o.position.set(x, 0.1, -x);
    o.renderOrder = order;
    o.count = count;
    all.push(o);
    return o;
  };
  /** The layers of the single sprites by their materials, and the bytes of the frame. */
  const frame = () => {
    p.begin(new T.Scene(), camera, 0, 800, 480, 0.002);
    written.length = 0;
    for (const o of all) {
      o.updateMatrixWorld();
      if (o.count === 1) assert.ok(p.join(o, o.material, false));
      else ok(p.add(o, o.material, {})).block = {} as never;
    }
    for (const { batch } of p.joined()) ok(batch).block = {} as never;
    p.end();
    return written.map(rows => Array.from({ length: rows.length / 20 }, (_, i) => rows[20 * i + 3]));
  };
  const core = new T.SpriteMaterial(), halo = new T.SpriteMaterial();
  for (const x of [1, 2, 0.3]) add(core, x);
  assert.deepEqual(frame(), [[0, 0, 0]], "each has a plane of its own");
  for (const x of [1, 2, 0.3]) add(halo, x);
  assert.deepEqual(frame(), [[1, 1, 1]], "over the ones that were there");
  all[4].renderOrder = -1;
  assert.deepEqual(frame(), [[0, 1, 0], [1, 0, 1]], "under it");
  assert.deepEqual(frame(), []);
  add(core, 1);
  add(core, 1);
  assert.deepEqual(frame(), [[0, 1, 0, 2, 3]], "alike or not");
  // Beside another one, but as far from the camera.
  all[7].position.y = 0.6;
  assert.deepEqual(frame(), [[0, 1, 0, 2, 3]]);
  all[7].position.z = -1.5;
  assert.deepEqual(frame(), [[0, 1, 0, 2, 0]]);
  all[7].position.z = -1;
  // The first particles of an emitter have layers of their own.
  add(new T.SpriteNodeMaterial() as unknown as T.SpriteMaterial, 0.3, -1, 4);
  assert.deepEqual(frame(), [[0, 1, 5, 2, 3], [1, 0, 6]]);
  // The camera has the second half of the layers behind the first one. So a core and its halo are in the same half.
  all.length = 0;
  for (let i = 0; i < 15; i++) add(core, 0).position.x = i;
  const pair = [add(core, 0), add(halo, 0)];
  for (const o of pair) o.position.x = 20;
  assert.deepEqual(frame(), [[...Array(15).keys(), 16], [17]]);
  p.dispose();
});

test("coverage and blend mode of a billboard stay independent of ordinary mesh policy",()=>{
  const m=new T.SpriteNodeMaterial({transparent:true,depthWrite:false,alphaToCoverage:true});
  const o=new T.Sprite(m);
  m.opacityNode=shapeCircle();
  assert.equal(blendLayer(o,m),undefined);
  assert.equal(blendLayer(o,m,true),"node");
  assert.equal(materialIssue(m,true,undefined,true,"node"),undefined);
  assert.ok(ok(compileParticles(o,m)).program.used.includes("opacityNode"));
  m.alphaToCoverage=false;
  m.blending=T.AdditiveBlending;
  assert.equal(blendLayer(o,m),undefined);
  assert.equal(blendLayer(o,m,false,Infinity),"additive");
  for (const [mode,result] of [[T.MultiplyBlending,"multiply"],[T.SubtractiveBlending,"subtract"]] as const) {
    m.blending=mode;
    m.premultipliedAlpha=false;
    assert.equal(blendLayer(o,m,true),undefined);
    m.premultipliedAlpha=true;
    assert.equal(blendLayer(o,m,true),result);
  }
  m.blending=T.CustomBlending;
  m.blendEquation=T.AddEquation;m.blendSrc=T.OneFactor;m.blendDst=T.OneFactor;
  assert.equal(blendLayer(o,m,true),"additive");
  m.blendDst=T.OneMinusSrcAlphaFactor;
  assert.equal(blendLayer(o,m,true),"node");
  m.blendEquation=T.MaxEquation;
  assert.equal(blendLayer(o,m,true),undefined);
  m.blending=T.NormalBlending;
  m.depthTest=false;
  assert.equal(blendLayer(o,m,true),undefined);
});

test("GPU attributes can feed both placement and shading without per-particle host columns",()=>{
  const p=preview();
  const positions=instancedArray(128,"vec3"),speed=instancedArray(128,"vec4");
  const m=new T.SpriteNodeMaterial();
  m.positionNode=positions.toAttribute();
  m.rotationNode=speed.element(instanceIndex).x;
  m.scaleNode=vec2(1,2);
  m.colorNode=speed.element(instanceIndex);
  const o=new T.Sprite(m);
  o.count=128;
  const batch=ok(p.add(o,m,{}));
  assert.equal(batch.count,128);
  assert.equal(batch.plan.inputs.length,2);
  assert.deepEqual(batch.preview?.gpu,[0,1]);
  assert.equal(batch.preview?.stride,0);
  assert.equal(batch.stride,3);
  assert.equal(batch.preview?.cpu.length,0);
  assert.deepEqual(batch.plan.carried,[1]);
  assert.match(batch.plan.program.code,/particleAttribute\(hit/);
  assert.match(batch.plan.program.particle!.code,/partInput\(/);
  o.count++;
  assert.deepEqual(p.add(o,m,{}),{reason:"effect-range",slot:"",needs:[]});
  o.count=0;
  assert.equal((p.add(o,m,{}) as {reason:string}).reason,"effect-range");
  p.dispose();
});

test("a particle has its color from any element of a buffer, its place only from its own, and no screen-space vertex",()=>{
  const m=new T.SpriteNodeMaterial();
  const o=new T.Sprite(m);
  const other=instancedArray(8,"vec4").element(instanceIndex.add(1));
  m.colorNode=other;
  assert.equal(ok(compileParticles(o,m)).program.storage?.length,1);
  m.positionNode=other.xyz;
  const bad=compileParticles(o,m);
  assert.ok("reason" in bad && bad.slot==="positionNode" && bad.needs?.some(n=>n.includes("storage")));
  m.colorNode=m.positionNode=null;
  m.vertexNode=vec4(screenUV,0,1);
  assert.deepEqual(compileParticles(o,m),{reason:"effect-input",slot:"vertexNode",needs:[]});
  m.vertexNode=billboarding({horizontalRotation:true});
  m.opacityNode=softParticles({opacity:shapeCircle() as T.Node<"float">,distance:uniform(.1),contrast:2});
  const graph=ok(compileParticles(o,m)).program;
  assert.ok(graph.used.includes("vertexNode"));
  assert.ok(graph.used.includes("opacityNode"));
  assert.match(graph.code,/hit\.power/);
  assert.equal(graph.inputs.particleDepth, true);
  assert.ok(graph.approximations.some(n=>n.includes("soft particle")));
  m.opacityNode=softParticles({viewportDepth:screenUV.x});
  const custom=compileParticles(o,m);
  assert.ok("reason" in custom && custom.slot==="opacityNode");
  m.opacityNode=screenUV.x;
  const screen=compileParticles(o,m);
  assert.ok("reason" in screen && screen.slot==="opacityNode");
});

test("particle placement and hit shading keep independent clocks", () => {
  const m = new T.SpriteNodeMaterial();
  const o = new T.Sprite(m);
  m.positionNode = vec3(time, 0, 0);
  m.colorNode = vec3(positionGeometry.xy, 1);
  const moving = ok(compileParticles(o, m)).program;
  assert.equal(moving.particle?.inputs.time, true);
  assert.equal(moving.inputs.time, false);
  assert.equal(moving.inputs.uv, true);
  m.positionNode = vec3(0);
  m.colorNode = vec3(time);
  const tint = ok(compileParticles(o, m)).program;
  assert.equal(tint.particle?.inputs.time, false);
  assert.equal(tint.inputs.time, true);
  assert.equal(tint.inputs.uv, false);
});

test("r188 billboarding accepts a common translation on either side of a corner",()=>{
  const pos=instancedArray(12,"vec3").toAttribute();
  const m=new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false});
  const o=new T.Mesh(new T.PlaneGeometry(),m);
  o.count=12;
  assert.equal(particleDraw(o,m),false);
  m.vertexNode=billboarding({horizontalRotation:true});
  for(const node of [positionGeometry.add(pos),vec3(pos).add(positionLocal)]){
    m.positionNode=node;
    assert.equal(particleDraw(o,m),true);
    const plan=ok(compileParticles(o,m));
    assert.equal(plan.inputs.length,1);
    assert.ok(plan.program.used.includes("vertexNode")&&plan.program.used.includes("positionNode"));
  }
  m.positionNode=positionGeometry.mul(pos);
  assert.ok("reason" in compileParticles(o,m));
});

test("translated copies reuse an indexed or unindexed prototype and preserve ordinary displacement",()=>{
  const view=preview();
  const m=new T.MeshBasicNodeMaterial({transparent:true,depthWrite:false});
  const prototype=new T.BoxGeometry();
  const o=new T.Mesh<T.BufferGeometry>(prototype,m);
  m.positionNode=positionGeometry.add(vec3(.5,0,0));
  assert.equal(particleDraw(o,m),false);
  const stream=instancedArray(17,"vec3");
  m.positionNode=positionGeometry.add(stream.toAttribute());
  assert.equal(particleDraw(o,m),true);
  o.count=17;
  const a=ok(view.add(o,m,{}));
  assert.equal(a.vertices,36*17);
  assert.equal(a.stride,1);
  o.geometry=prototype.toNonIndexed();
  assert.equal(ok(view.add(o,m,{})).vertices,36*17);
  o.geometry.setDrawRange(0,3);
  assert.ok("reason" in view.add(o,m,{}));
  o.geometry=prototype;
  o.count=18;
  assert.ok("reason" in view.add(o,m,{}));
  m.positionNode=positionGeometry.add(positionGeometry.mul(.1));
  assert.ok("reason" in compileParticles(o,m));
});

test("Mesh.count and geometry.instanceCount match r188. Reject overlapping triangles, partial draws and stale layouts",()=>{
  const p=preview();
  const m=new T.SpriteNodeMaterial();
  m.positionNode=vec3(float(instanceIndex),0,0);
  const g=new T.PlaneGeometry(3,2).translate(.5,-.2,0);
  const o=new T.Mesh(g,m);
  o.count=5;
  assert.equal(ok(p.add(o,m,{})).count,5);
  o.count=12;
  assert.equal(ok(p.add(o,m,{})).count,12);
  assert.equal(g.boundingBox,null);
  g.setDrawRange(0,3);
  assert.ok("reason" in p.add(o,m,{}));
  g.setDrawRange(0,6);
  g.setIndex([0,2,1,0,2,3]); // two CCW triangles, both on the same side of edge 0->2
  assert.ok("reason" in p.add(o,m,{}));
  g.setIndex([0,2,3,0,3,1]);
  assert.equal(ok(p.add(o,m,{})).count,12);
  g.getAttribute("uv").setX(2,.6);
  assert.ok("reason" in p.add(o,m,{}));
  const instanced=new T.InstancedBufferGeometry();
  const plane=new T.PlaneGeometry();
  instanced.setIndex(plane.index);
  instanced.setAttribute("position",plane.getAttribute("position"));
  instanced.setAttribute("uv",plane.getAttribute("uv"));
  instanced.instanceCount=9;
  const alternate=new T.Mesh(instanced,m);
  alternate.count=43;
  assert.equal(ok(p.add(alternate,m,{})).count,9);
  p.dispose();
});

test("sprite flipbooks, range, mixed storage and divided CPU attributes retain separate strides",()=>{
  const m=new T.SpriteNodeMaterial();
  const palette=instancedArray(24,"vec4");
  const centers=new T.InstancedBufferAttribute(new Float32Array(12*3),3,false,2);
  m.positionNode=instancedBufferAttribute(centers,"vec3") as T.Node<"vec3">;
  m.scaleNode=range(.2,.73);
  const map=new T.DataTexture(new Uint8Array(64),4,4);
  const index=float(instanceIndex).add(uniform(2));
  m.colorNode=texture(map,spritesheetUV(vec2(4),uv(),index)).mul(palette.element(instanceIndex));
  const o=new T.Sprite(m);
  o.count=24;
  const p=preview();
  const plan=ok(p.add(o,m,{}));
  assert.ok(plan.plan.program.textures.length===1);
  const l=plan.preview!;
  assert.equal(l.steps[l.sources.indexOf(centers)],2);
  assert.equal(l.gpu.length,1);
  assert.ok(l.cpu.includes(l.sources.indexOf(centers)));
  assert.ok(plan.plan.program.used.includes("scaleNode"));
  p.dispose();
});

test("indexed native points preserve vertexIndex and drawRange, including range changes and invalid indices",()=>{
  const m=new T.PointsNodeMaterial();
  const g=new T.BufferGeometry();
  const positions=new T.Float32BufferAttribute([1,2,3,4,5,6,7,8,9],3);
  g.setAttribute("position",positions);
  g.setAttribute("gain",new T.Uint8BufferAttribute([0,127,255],1,true));
  g.setIndex([4,2,1,0]);
  g.setDrawRange(1,2);
  const o=new T.Points(g,m);
  m.colorNode=vec3(attribute("gain","float"),float(vertexIndex),float(instanceIndex));
  m.sizeNode=float(9);
  const p=preview();
  const batch=ok(p.add(o,m,{}));
  assert.equal(batch.count,2);
  assert.equal(batch.preview?.first,1);
  assert.equal(batch.preview?.index,g.index);
  assert.match(batch.plan.program.code,/hit\.tri/);
  assert.ok(batch.plan.program.dropped.some(d=>d.slot==="sizeNode"));
  assert.ok("reason" in p.add(o,m,{diameter:0}));
  g.setDrawRange(0,2);
  assert.ok("reason" in p.add(o,m,{}));
  g.index!.setX(0,2);g.index!.needsUpdate=true;
  assert.equal(ok(p.add(o,m,{})).count,2);
  g.setDrawRange(-1,2);
  assert.ok("reason" in p.add(o,m,{}));
  p.dispose();
});

test("thin lines, segments, loops and thick lines use the appropriate segment ranges",()=>{
  const p=preview();
  const g=new T.BufferGeometry();
  g.setAttribute("position",new T.Float32BufferAttribute(new Float32Array(24),3));
  const m=new T.LineBasicMaterial();
  for(const [line,count] of [[new T.Line(g,m),7],[new T.LineSegments(g,m),4],[new T.LineLoop(g,m),8]] as const) {
    assert.equal(ok(p.add(line,m,{})).count,count);
  }
  const g2=new LineGeometry();
  g2.setPositions([1,1,0,2,2,0,3,3,0,4,4,0]);
  const fat=new T.Line2NodeMaterial({dashed:true});
  fat.dashScaleNode=uniform(.6); fat.offsetNode=uniform(.1);
  const trail=new Line2(g2,fat);
  trail.computeLineDistances();
  const plan=ok(p.add(trail,fat,{}));
  assert.equal(plan.count,3);
  assert.ok(plan.plan.program.used.includes("offsetNode"));
  assert.ok(plan.plan.program.used.includes("dashScaleNode"));
  g2.instanceCount=2;
  assert.equal(ok(p.add(trail,fat,{})).count,2);
  fat.positionNode=vec3(screenUV,0);
  fat.needsUpdate=true;
  assert.ok("reason" in p.add(trail,fat,{}));
  p.dispose();
});

test("volume fields use the local bounds, independent world inputs, and a documented jitter fallback",()=>{
  const m=new T.VolumeNodeMaterial();
  const volume=new T.Mesh(new T.BoxGeometry(4,2,1).translate(.5,0,0),m);
  assert.deepEqual(volumeShape(volume)!.center.toArray(),[.5,0,0]);
  const before=volumeShape(volume);
  assert.equal(volumeShape(volume),before);
  volume.geometry.translate(.4,0,0);
  assert.notEqual(volumeShape(volume),before);
  assert.ok(volumeShape(new T.Mesh(new T.SphereGeometry(2),m))!.sphere);
  assert.equal(volumeShape(new T.Mesh(new T.TorusGeometry(),m)),undefined);
  m.offsetNode=screenUV.x;
  m.scatteringNode=({positionRay})=>positionRay.mul(.88);
  Object.assign(m,{scatteringEmissiveNode:()=>vec3(.5),scatteringAnisotropyNode:float(.3)});
  const graph=compileVolume(m);
  assert.ok(graph.used.includes("scatteringNode") && graph.used.includes("scatteringEmissiveNode"));
  assert.ok(graph.jitter);
  assert.ok(graph.program.approximations.some(n=>n.includes("midpoint")));
  assert.ok(graph.program.approximations.some(n=>n.includes("scatteringAnisotropyNode")));
  assert.ok(!graph.used.includes("scatteringAnisotropyNode"));
  m.scatteringNode=()=>vec3(screenUV,1);
  assert.throws(()=>compileVolume(m),/scatteringNode/);
  for (const input of [vec3(uv(), 1), vec3(instanceIndex), attribute("normal", "vec3"), attribute("color", "vec3")]) {
    m.scatteringNode = () => input;
    assert.throws(() => compileVolume(m), /surface attributes/);
  }
});

test("TSL texture3D retains XYZ and LOD with independent density and storage views",()=>{
  const a=new T.Data3DTexture(new Uint8Array(8),2,2,2);
  const b=new T.Storage3DTexture(2,2,2);
  const m=new T.VolumeNodeMaterial();
  const dye=texture3D(b);
  m.scatteringNode=({positionRay:p})=>texture3D(a,p,0).rgb.mul(dye.sample(p).level(float(1)).r);
  const {program}=compileVolume(m);
  assert.equal(program.bindings?.fields, "surface");
  assert.equal(program.textures.length,2);
  assert.ok(program.textures.includes(a)&&program.textures.includes(b));
  assert.match(program.code,/sampleField\(m\.mt\[0\]\.x/);
  assert.match(program.code,/sampleField\(m\.mt\[0\]\.y/);
  assert.doesNotMatch(program.code,/engine_uv/);
  const other=new T.Storage3DTexture(2,2,2);
  dye.value=other;
  assert.ok(program.textures.includes(other)&&!program.textures.includes(b));
  dye.value=b;
  assert.ok(program.textures.includes(b)&&!program.textures.includes(other));
});

test("normal uploads never span a device-owned particle block, even for a short clean gap",()=>{
  const table=new HitNormals();
  const writes:number[][]=[];
  const d={
    limits:{maxStorageBufferBindingSize:8192},
    createBuffer:({size}:{size:number})=>({size,destroy(){}}),
    queue:{writeBuffer(_b:GPUBuffer,offset:number,_data:Uint32Array,_at:number,length:number){
      writes.push([offset,length*4]);
    }},
  } as unknown as GPUDevice;
  const global=globalThis as typeof globalThis & { GPUBufferUsage?:unknown };
  const usage=Object.getOwnPropertyDescriptor(global,"GPUBufferUsage");
  if (!usage) Object.defineProperty(global,"GPUBufferUsage",{value:{COPY_DST:8,STORAGE:128},configurable:true});
  const a=new T.PlaneGeometry(),b=new T.PlaneGeometry(),c=new T.PlaneGeometry();
  function populate(){
    table.begin();
    table.add(a);
    const block=table.particles(b,3);
    table.add(c);
    table.layout(8192);
    assert.equal(block.offset,2);
    return table.upload(d);
  }
  try {
    assert.equal(populate(),64);
    assert.deepEqual(writes,[[0,32],[80,32]]);
    writes.length=0;
    assert.equal(populate(),0);
    a.getAttribute("normal").needsUpdate=c.getAttribute("normal").needsUpdate=true;
    assert.equal(populate(),64);
    assert.deepEqual(writes,[[0,32],[80,32]]);
  } finally {
    if (!usage) Reflect.deleteProperty(global,"GPUBufferUsage");
    table.dispose();
  }
});
