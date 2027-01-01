// Geometry: moving and deformed meshes, copies and batches, and which of them are drawn.
import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { verifyRefit, type Frame as RefitFrame } from "../refit-checks.ts";
import { check, compare, edges, entry, equivalent, file, fixture, out, picture, readings, run, sample, say, sequence } from "./harness.ts";

fixture("render-alignment", /render alignment checks passed/, () => {
  // Sample the three reflected panels well inside their edges. They use
  // a texture-backed irradiance node, an analytic direct light and both.
  const panels = (name:string) => {
    const p=picture("alignment-"+name);
    return [105,320,530].map(x=>[0,1,2].map(c=>Number(p.data[(200*p.width+x)*4+c])));
  };
  const [field, both, uniform, fill, off] = ["field","both","uniform","fill","off"].map(panels);
  assert.ok(field[0][0]>150 && field[0][1]<5 && field[1].every(x=>x<5));
  assert.ok(fill[1][1]>150 && fill[1][0]<5 && fill[0].every(x=>x<5));
  assert.ok(both[2][0]>60 && both[2][1]>60 && both[2][2]<5);
  assert.ok(uniform[2][0]>both[2][0]+45 && uniform[2][1]>both[2][1]+45);
  assert.deepEqual(uniform.slice(0,2),both.slice(0,2));
  assert.ok(off.flat().every(x=>x<5));
  assert.ok(panels("probe").flat().every(x=>x<5), "r188 ignores scene light probes");
  const [instances,shift,shrink,empty] = ["instances","shift","shrink","empty"].map(panels);
  assert.ok(instances.every((row,i)=>row.every((c,j)=>i===j ? c>150 : c<5)));
  assert.ok(shift[0][2]>150 && shift[1].every(x=>x<5) && shift[2][2]>150);
  assert.ok(shrink[0][0]>15 && shrink[0][0]<120 && shrink[2].every(x=>x<5));
  assert.ok(empty.flat().every(x=>x<5));
  const gradient = panels("footprint")[1];
  assert.ok(gradient[0]>220 && Math.abs(gradient[0]-gradient[1])<5 && gradient[2]<5);
  const cut=picture("alignment-cutout");
  const solid=picture("alignment-uncut");
  for (const x of [250,320,390]) {
    const pixel=(200*cut.width+x)*4;
    assert.ok(solid.data[pixel]>220);
    assert.ok(x===320 ? cut.data[pixel]>220 : cut.data[pixel]<5);
  }
  const firstColor = panels("storage")[1], nextColor = panels("compute")[1];
  assert.ok(firstColor[0]>220 && firstColor[1]<5 && firstColor[2]>220);
  assert.ok(nextColor[0]<5 && nextColor[1]>220 && nextColor[2]>220);
  for (const [name,i] of [["atlas",0],["repaint",1],["swap",2],["packed",2],["packed-update",0]] as const) {
    const image=picture("alignment-"+name);
    for (const x of [250,390]) for (let c=0;c<3;c++) {
      const level=image.data[(200*image.width+x)*4+c];
      assert.ok(x===390 && c===i ? level>220 : level<5,name+" cutout at "+x);
    }
  }
});
fixture("deformation", /deformation checks passed/, () => {
  for (const effect of ["reflection","shadow","diffuse"]) {
    const name = "deform-"+effect;
    compare(name,name+"-rest");
    compare(name+"-same",name+"-rest",true);
    compare(name,name+"-again",true);
    equivalent(name,name+"-baked");
  }
  compare("deform-height-before","deform-height-static",true);
  compare("deform-height-before","deform-height-offset");
  compare("deform-height-offset","deform-height");
  compare("deform-height","deform-height-baked",true);
  compare("deform-height-texel","deform-height-baked",true);
  compare("deform-height-texel","deform-height-texel-steady",true);
  compare("deform-receiver","deform-receiver-baked",true);
  compare("deform-extra","deform-extra-baked",true);
  compare("deform-shared-initial", "deform-shared-full");
  compare("deform-shared-full", "deform-shared-prefix");
  compare("deform-shared-prefix", "deform-shared-hidden");
  compare("deform-shared-prefix", "deform-shared-replay", true);
  compare("deform-shared-prefix", "deform-shared");
  compare("deform-shared", "deform-shared-baked", true);
  compare("deform-height-flat","deform-height-relief");
  compare("deform-height-relief","deform-height-relief-baked",true);
  // Where two layers share a plane, a ray may meet either of them, and a ray structure that is updated in place chooses
  // others than a new one. Any mixture of the two is right there. Elsewhere all of the baked pictures are the same.
  {
    const [fold, ...layers] = ["", "-baked", "-left", "-right"].map(name =>
      picture("deform-height-fold" + name).data);
    let error = 0;
    for (let i = 0; i < fold.length; i++) {
      const values = layers.map(layer => layer[i]);
      error += Math.max(0, fold[i] - Math.max(...values), Math.min(...values) - fold[i]);
    }
    assert.ok(error / fold.length < 0.01, "coplanar fold mismatch " + error / fold.length);
  }
});
fixture("vertex-stack", /vertex stack checks passed/, () => {
  for (const [prefix,poses] of [["stack-",2],["stack-instanced-",4],["stack-prefix-",5],
    ["stack-morph-",3],["stack-groups-",3]] as const) {
    for (let i=0;i<poses;i++) {
      equivalent(prefix+"raw"+i,prefix+"camera"+i);
      const reflected=picture(prefix+"mirror"+i);
      const baked=picture(prefix+"baked"+i);
      assert.deepEqual([reflected.width,reflected.height],[baked.width,baked.height]);
      // Allow a few pixels exactly on a triangle edge. Morph and skin
      // transforms use JS doubles on the reference and f32 on the device.
      let changed=0;
      for(let k=0;k<reflected.data.length;k+=4) {
        if ([0,1,2].some(c=>Math.abs(reflected.data[k+c]-baked.data[k+c])>2)) changed++;
      }
      assert.ok(changed<12,prefix+i+" vs baked "+changed);
    }
    compare(prefix+"mirror0",prefix+"mirror1");
  }
});
fixture("placed-history", /placed history checks passed/);
fixture("skin-motion", /skin motion checks passed/, () => {
  for (let i=0;i<3;i++) equivalent("skin-mirror"+i,"skin-baked"+i);
  compare("skin-mirror0","skin-mirror1");
});
check("vertex-refit", async () => {
  for (const [mode, policy] of [["build", "build"], ["blas", "update"]]) {
    const script = await sample("vertex-refit-test", { as: "vertex-refit-" + policy, define: { __THREERT_POLICY__: JSON.stringify(policy) } });
    const result = await run(["--script", script], true, { THREERT_RT_UPDATE: mode });
    assert.ok(result.includes("vertex refit checks passed " + policy));
  }
  for (const name of ["first", "moving", "short", "partial", "spread", "none", "none-all"])
    equivalent("vertex-build-" + name, "vertex-update-" + name);
  compare("vertex-update-first", "vertex-update-moving");
  for (const name of ["none", "none-all"]) equivalent("vertex-update-" + name, "vertex-update-" + name.replace("none", "kept"));
  compare("vertex-update-none", "vertex-update-none-all");
});
fixture("draw-ranges", /draw range checks passed/, () => {
  const steps = ["fine","middle","moved","cut","less","more","coarse","again"].map(name => "draw-ranges-"+name);
  for (const [i,name] of steps.entries()) {
    equivalent(name,name+"-apart",0.01,2,edges);
    if (i) compare(steps[i-1],name);
  }
});
check("refit", async () => {
  // Same camera, rays and poses, including off-screen actors, restarts,
  // simultaneous hide/show and same-size index edits.
  let reference: RefitFrame[] = [];
  for (const mode of ["build","blas"]) {
    const shots=join(out,"test","refit-"+mode);
    mkdirSync(shots,{recursive:true});
    const settings={count:10,frames:76,scenario:"events",shots};
    const script=await sample("refit-test",{as:"refit-"+mode,define:{__THREERT_REFIT__:JSON.stringify(settings)}});
    const result=await run(["--script",script,"--fps","1000"],true,{THREERT_RT_UPDATE:mode});
    const samples:RefitFrame[]=JSON.parse(result.match(/\[log\] refit (\[.*\])/)![1]);
    verifyRefit("events",samples,mode,10);
    if(mode==="build") { reference=samples; continue; }
    assert.deepEqual(samples.map(s=>[s.i,s.triangles,s.vertices]),reference.map(s=>[s.i,s.triangles,s.vertices]));
    for(const {i} of samples) {
      const a=picture("refit-build/"+i);
      const b=picture("refit-"+mode+"/"+i);
      assert.deepEqual([a.width,a.height],[b.width,b.height]);
      let changed=0;
      for(let j=0;j<a.data.length;j+=4) {
        if(Math.max(...[0,1,2].map(k=>Math.abs(a.data[j+k]-b.data[j+k])))>2) changed++;
      }
      assert.ok(changed<12,"refit "+mode+" frame "+i+" changed "+changed+" pixels");
    }
  }
  compare("refit-build/0","refit-build/17");
  compare("refit-blas/46","refit-blas/53");
});
fixture("animated-surface", /animated surface checks passed/, () => {
  for (const kind of ["shared","copies","absolute","single","resize"]) {
    const prefix="animated-"+kind+"-";
    for(let i=0;i<3;i++) {
      if (kind==="shared" || kind==="copies") equivalent(prefix+"raw"+i,prefix+"camera"+i);
      equivalent(prefix+"camera"+i,prefix+"reference"+i);
      equivalent(prefix+"mirror"+i,prefix+"baked"+i);
    }
    compare(prefix+"mirror0",prefix+"mirror1");
  }
});
fixture("attributes", /attribute checks passed/, () => {
  equivalent("attribute-inputs","attribute-baked");
  equivalent("attribute-inputs","attribute-steady");
  equivalent("attribute-dynamic","attribute-reference");
  compare("attribute-inputs","attribute-dynamic");
});
fixture("early-draws", /early draws checks passed/, () => {
  for (const path of ["frame","late","compile"]) equivalent("early-"+path,"early-control");
  compare("early-before","early-frame");
  equivalent("early-mirror-steady","early-mirror-first");
  equivalent("early-mirror-order","early-mirror-edit");
  compare("early-mirror-first","early-mirror-edit");
});
fixture("depth-seed", /depth seed checks passed/, () => {
  for (let i=0;i<12;i++) compare("seed-all"+i,"seed-all"+i+"-without",true);
  for (const odd of ["colour","offset","stencil","blend","hidden","callback","output","glow","bundle"])
    for (const i of [0,1]) compare("seed-"+odd+i,"seed-"+odd+i+"-without",true);
});
fixture("visible-triangles", /visible triangles checks passed/, () => {
  // A ray and the raster can disagree about a pixel on an edge.
  for (const name of ["seen", "chunks"]) equivalent("visible-all", "visible-" + name, 0.02, 255);
  equivalent("visible-raster", "visible-covered");
});
fixture("copies-in-view", /copies in view checks passed/, () => {
  equivalent("copies-whole", "copies-view");
});
fixture("crowds", /crowd checks passed/, () => {
  for (const at of ["", "-21", "-40"]) equivalent("crowds-split" + at, "crowds-crowd" + at, 0.01, 16);
  compare("crowds-split", "crowds-untraced");
});
fixture("one-sided", /one-sided checks passed/, () => {
  for (const name of ["mirror", "queue", "occlusion", "coarse", "probes"]) {
    const probes = name === "probes", none = `sides-${name === "queue" ? "mirror" : name}-none`;
    // The world probes see hidden sides as black.
    equivalent(none, `sides-${name}-hidden`, probes ? 1 : 0.01, probes ? 8 : 2);
    equivalent(`sides-${name}-both`, `sides-${name}-shown`, probes ? 0.1 : 0.01, 2);
    compare(none, `sides-${name}-shown`);
  }
});
fixture("outlines", /outline checks passed/, () => {
  for (let i = 0; i < 2; i++) equivalent(`outlines-by-hand-${i}`, `outlines-found-${i}`, 0.01, 2);
});
fixture("batched-mesh", /batched mesh checks passed/, () => {
  // The pixels on an edge can go to the other side of it.
  for (let step = 0; step < 6; step++) equivalent(`batched-meshes-${step}`, `batched-batch-${step}`, 0.01, 255);
  compare("batched-batch-5", "batched-untraced");
  for (let step = 0; step < 5; step++) equivalent(`batched-fade-meshes-${step}`, `batched-fade-batch-${step}`);
  // Every object has a history of its own, whatever the order of the draws. With that of another it leaves stripes.
  equivalent("batched-moving-meshes", "batched-moving-batch", 0.15, 255);
});
fixture("batched-vertices", /batched vertices checks passed/, () => {
  for (let step = 0; step < 7; step++) equivalent(`batched-vertices-copies-${step}`, `batched-vertices-batch-${step}`, 0.01, 255);
  equivalent("batched-vertices-plain", "batched-vertices-still", 0.01, 255);
  // The noise of two runs differs by as much, and a history without the motion of the vertices by four times that.
  equivalent("batched-vertices-moving-copies", "batched-vertices-moving-batch", 0.25, 255);
});
fixture("gpu-vertices", /gpu vertices checks passed/, () => {
  // Two of the sheets have rounded normals, so that a few rays go another way.
  for (let step = 0; step < 4; step++) equivalent(`gpu-vertices-cpu-${step}`, `gpu-vertices-gpu-${step}`, 0.03, 255);
});
fixture("vertex-node", /vertex node checks passed/, () => {
  for (let step = 0; step < 4; step++) equivalent(`vertex-node-cpu-${step}`, `vertex-node-gpu-${step}`, 0.05, 255);
});
// These checks compare two pictures pixel by pixel. The order in which rays
// reach the radiance cache varies, so they run without it.
const exact = { quality: "medium", upscaler: "off", radianceCache: false } as const;
check("instance-history", async () => {
  // Compare an overridden transform getter (always recompute) with
  // cached instances on both standard and meshlet drawing pipelines.
  const bundled = (mode: string) => entry("instance-history", exact, { as: mode, before: `globalThis.historyMode=${JSON.stringify(mode)};\n` });
  const frames = 32;
  const baseline: Buffer[] = [];
  for (const mode of ["rescan", "tracked", "meshlet", "visibility"]) {
    const readThrough = mode === "rescan";
    const { log, images } = await sequence(mode, frames, ["--script", await bundled(mode)]);
    const samples = readings(log);
    assert.ok(samples.every(f => f.active));
    // The floor is retained either way. Stock getters additionally retain
    // one small mesh and a pool large enough to reach the range path.
    assert.equal(samples.at(-1)!.instances, 38);
    assert.equal(samples.at(-1)!.reusedInstances, readThrough ? 1 : 38);
    for (const [i, { data }] of images.entries()) {
      if (readThrough) baseline.push(data);
      else if (mode === "tracked") assert.ok(data.equals(baseline[i]), mode + " instance mismatch at frame " + i);
      // Every pipeline rounds the depth in its own way, and a history can carry that to the next level of a pixel.
      else assert.ok(data.every((v, k) => Math.abs(v - baseline[i][k]) <= 1), mode + " instance mismatch at frame " + i);
    }
  }
  say("Recomputed, retained, meshlet and visibility buffer instance images match for", frames, "frames");
  // The images would also match if every frame silently fell back. A single
  // copy moves in frame 2, then the parent moves all 36 copies in frame 4.
  const motionLog = await run(["--script", await bundled("tracked"), "--frames", "6", "--cpu-profile"], true);
  const movement = [...motionLog.matchAll(/\[cpu-profile\] (\{[^\n]+\})/g)].map(m => JSON.parse(m[1]));
  assert.deepEqual(movement.map(f => f.rayRetainedUpdates), [0, 0, 1, 0, 36, 0]);
  assert.deepEqual(movement.map(f => f.rayBatchBytes), [0, 0, 4, 0, 4, 0]);
  assert.equal(movement[4].rayBytes, 4, "parent motion resent per-copy ray packets");
  if (movement[0].bundleBytes !== undefined) {
    assert.ok(movement.some(f => f.bundleBytes > 0 && f.bundleWorkNs > 0), "missing native bundle recording");
    assert.ok(movement.every(f => f.bundleBytes <= f.commandBytes));
    assert.equal(movement[4].bundleBytes, 0, "stable commands were recorded again after parent motion");
  }
});
check("retained-prepass", async () => {
  // Compare full native G-buffer replay against the same scene and shaders
  // with retention disabled. Counters prevent an all-fallback false positive.
  const prepassFrames = 24;
  const reference: Buffer[] = [];
  for (const retainedPrepass of [false, true]) {
    const name = retainedPrepass ? "prepass-retained" : "prepass-direct";
    const script = await entry("retained-prepass", { ...exact, retainedPrepass }, { as: name });
    const { log, images } = await sequence(name, prepassFrames, ["--script", script]);
    const samples = readings(log);
    assert.ok(samples.every(s => s.active));
    assert.equal(samples[0].prepassReusedDraws, 0);
    assert.equal(samples.at(-1)!.prepassReusedDraws, retainedPrepass ? 3 : 0);
    for (const [i, { data }] of images.entries()) {
      if (!retainedPrepass) reference.push(data);
      else assert.ok(data.equals(reference[i]), "retained prepass mismatch at frame " + i);
    }
  }
  say("Native bundle and direct G-buffer images match for", prepassFrames, "frames");
});
check("swaying-copies", async () => {
  // The GPU places copies. Nothing of it is to be seen.
  const source = await entry("swaying-copies", exact), swayFrames = 40, images: Buffer[][] = [];
  for (const placing of [false, true]) {
    const env = { THREERT_RT_PLACING: placing ? "1" : "0" };
    images.push((await sequence(placing ? "sway-gpu" : "sway-host", swayFrames, ["--script", source], env)).images.map(image => image.data));
    // In the last of these frames a copy appears among a hundred that move. The host has to submit all of them for it.
    const log = await run(["--script", source, "--frames", "27", "--cpu-profile"], true, env);
    const { rayRetainedUpdates } = JSON.parse([...log.matchAll(/\[cpu-profile\] (\{[^\n]+\})/g)].at(-1)![1]);
    assert.equal(rayRetainedUpdates, placing ? 105 : 6);
  }
  // A shader rounds the pose of a copy whose parent is turned in another way, and a history keeps that for a while.
  for (const [i, host] of images[0].entries()) {
    let apart = 0;
    for (const [k, v] of host.entries()) if (Math.abs(v - images[1][i][k]) > 1) apart++;
    assert.ok(apart < 100, apart + " values of copies placed by the GPU differ in frame " + i);
  }
  say("Copies placed by the GPU and by the host match for", swayFrames, "frames");
});
check("stand-in", async () => {
  // The floor that rays meet lies over the one that is drawn. Rays that know of it begin on its outside, and the picture is
  // the one of a floor that rays meet where it is. Without, all of the floor lies in its own shadow.
  for (const materialBinning of [false, true]) {
    const drawn = async (name: string, off: number, proxyTolerance: number) => {
      const defaults = { ...exact, materialBinning, proxyTolerance, denoiser: "off" as const, globalIllumination: false, shadowSamples: 1, reflectionSamples: 4, renderScale: 1 };
      const source = await entry("stand-in", defaults, { as: name + (materialBinning ? "-bins" : ""), before: `globalThis.STAND_IN=${off};\n` });
      assert.ok(readings(await run(["--script", source, "--frames", "2", "--shot", file(name)], true)).every(s => s.active));
      return picture(name).data;
    };
    const there = await drawn("stand-in-there", 0, 0), left = await drawn("stand-in-left", 0.03, 0.1), inside = await drawn("stand-in-inside", 0.03, 0);
    const differs = (image: Buffer) => { let n = 0; for (let i = 0; i < image.length; i += 4) if ([0, 1, 2].some(c => Math.abs(image[i + c] - there[i + c]) > 12)) n++; return n / (image.length / 4); };
    say("a stand-in above its surface, share of the picture that differs", { materialBinning, left: differs(left), inside: differs(inside) });
    assert.ok(differs(left) < 0.02);
    assert.ok(differs(inside) > 0.2);
  }
});
fixture("tessellation", /tessellation checks passed/, () => {
  // Off, there is nothing of it. On, a closed surface stays closed.
  assert.ok(picture("tessellation-raster-off").data.equals(picture("tessellation-raster-before").data), "The picture is another one after tessellation");
  for (let k = 0; k < 3; k++) {
    const { data } = picture("tessellation-room-" + k);
    let holes = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] > 8) holes++;
    assert.equal(holes, 0, holes + " pixels show what is behind a closed surface");
  }
});
