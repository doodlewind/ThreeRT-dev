// Materials: what a ray finds on a surface has to look as the raster draws it.
import { strict as assert } from "node:assert";
import type { PNG } from "pngjs";
import { check, compare, edges, entry, equivalent, file, fixture, halves, picture, run, sampleRGB, say, split, written } from "./harness.ts";

check("material-coverage", async () => {
  const coverage = await entry("material-coverage", { quality: "medium", upscaler: "off" });
  const reportLog = await run(["--script",coverage,"--analyze","--analyze-all","--mode","hybrid","--frames","3",
    "--shot",file("material-coverage")],true);
  const reports = Array.from(reportLog.matchAll(/^\[log\] threeRT-coverage (\{[^\n]+\})/gm));
  assert.equal(reports.length, 1);
  const report = JSON.parse(reports[0][1]);
  assert.deepEqual(report.counts, { full: 1, partial: 1, risk: 1, raster: 1, overlay: 1 });
  assert.equal(report.stats.blasBuilds, 0, "analysis discarded the warmed acceleration structures");
  assert.ok(report.draws[0].compiled.includes("positionNode"));
  assert.ok(report.draws[1].compiled.includes("roughnessNode"));
  assert.equal(report.draws[1].issues[0].slot, "emissiveNode");
  assert.equal(report.draws[3].issues[0].reason, "vertexNode");
  const timeline = JSON.parse(reportLog.match(/^\[log\] threeRT-timeline (\{[^\n]+\})/m)![1]);
  assert.equal(timeline.frames.length,3);
  const flash = timeline.findings.find((f: {draw: {object: string}}) => f.draw.object === "Transient");
  assert.deepEqual([flash.first,flash.last,flash.frames],[2,2,1]);
  const coverageImage = picture("material-coverage");
  for (const [i, expected] of [[39,217,135],[255,218,65],[255,139,41],[239,51,77],[57,148,255]].entries()) {
    const at = (200*641 + 64 + i*128)*4;
    assert.ok(expected.every((x, c) => Math.abs(x - coverageImage.data[at+c]) <= 2), "coverage color " + i);
  }
  const noRT = await run(["--script",coverage,"--analyze","--mode","hybrid","--frames","2"],false);
  assert.match(noRT, /threeRT-coverage .*"rasterReason":"ray-query-unavailable"/);
});
async function analyzeSamples(name:string) {
  const script = await entry(name, { quality: "medium", upscaler: "off", effects: "world", reflectionSamples: 1 });
  const log = await run(["--script",script,"--analyze","--mode","hybrid","--frames","2"],true);
  return JSON.parse(log.match(/^\[log\] threeRT-coverage (\{[^\n]+\})/m)![1]);
}
check("material-catalog", async () => {
  const inventory = await analyzeSamples("material-catalog");
  const draws = inventory.draws.filter((d:{object:string})=>d.object!=="floor");
  assert.equal(draws.length,29);
  assert.equal(new Set(draws.map((d:{materialType:string})=>d.materialType)).size,29);
  assert.equal(draws.filter((d:{coverage:string})=>d.coverage==="full").length,15);
  assert.equal(draws.filter((d:{coverage:string})=>d.coverage==="partial").length,14);
  assert.equal(inventory.stats.skippedMeshes,0);
});
check("material-parameters", async () => {
  const parameters = await analyzeSamples("material-parameters");
  assert.deepEqual(parameters.counts,{full:21,partial:9,raster:0,risk:3,overlay:0});
  const risks = parameters.draws.filter((d:{coverage:string})=>d.coverage==="risk");
  assert.deepEqual(risks.map((d:{object:string})=>d.object).sort(),
    ["NodeMaterial screenUV","custom depthNode","standard screen UV"]);
});
fixture("materials", /material checks passed/, () => {
  for (const name of ["mirror", "shadow", "ambient", "diffuse", "nonindexed"]) {
    // Mask filtering and subpixel coverage can move a silhouette slightly.
    // Compare against physically trimmed meshes, including the lower half.
    const a = picture("material-" + name);
    const b = picture("material-" + name + "-split");
    assert.equal(a.data.length, b.data.length);
    let changed = 0, sum = 0;
    for (let i = 0; i < a.data.length; i += 4) {
      const gap = Math.max(...[0,1,2].map(c => Math.abs(a.data[i+c] - b.data[i+c])));
      sum += gap;
      changed += Number(gap > 2);
    }
    say("material vs split", name, changed, sum * 4 / a.data.length);
    assert.ok(changed < a.width * a.height * 0.005 && sum < a.width * a.height * 0.2, name);
  }
  compare("material-before", "material-restored", true);
  compare("material-before", "material-faded");
  compare("material-before", "material-clipped");
  const colorAt = (name: string, y: number, x = 320) => {
    const { width, data } = picture("material-" + name);
    const start = (width*y + x) * 4;
    return Array.from(data.subarray(start, start + 3) as Uint8Array);
  };
  const faces = [[1,0,0],[0,1,1],[0,1,0],[1,0,1],[0,0,1],[1,1,0],[1,0,1],[0,1,0]];
  for (const [i, expected] of faces.entries()) {
    const name = i < 6 ? "cube"+i : i === 6 ? "mip" : "probe-update";
    // Upper pixel goes through Three, lower pixel through the hardware hit.
    for (const y of [150,273]) assert.deepEqual(colorAt(name,y).map(x => Number(x>150)), expected, name);
  }
  assert.ok(colorAt("coated",273)[1] > colorAt("bare",273)[1] + 70);
  assert.deepEqual(colorAt("coated",273), colorAt("screen",273));
  assert.notDeepEqual(colorAt("coated",150), colorAt("screen",150));
  const label = (name: string, x: number) => colorAt(name,273,x);
  assert.ok(label("label",270)[0] > 200 && label("label",370)[2] > 200);
  assert.ok(label("blend",370).every(c => c > 120 && c < 210));
  assert.ok(label("separated",370)[0] > 200 && colorAt("separated",150,370)[0] < 10);
  assert.ok(label("moved",270)[2] > 200 && label("moved",370)[0] > 200);
  assert.ok(label("over",270)[2] < 10 && label("under",270)[2] > 200);
});
fixture("material-guide", /material guide checks passed/);
fixture("texture-bias", /texture bias checks passed/, () => {
  // The default coordinates, own ones and own gradients: four texels for a pixel are the second level, and at half
  // size the built-in upscaler asks for 1.3 levels less than the third.
  for (const [name, level] of [["native", 2], ["enlarged", 1.7]] as const) {
    const shot = picture("texture-bias-" + name);
    const red = (x: number) => shot.data[(Math.floor(shot.height / 2) * shot.width + Math.floor(shot.width / 2 + x * shot.height / (8 * Math.tan(Math.PI / 6)))) * 4]! / 255;
    for (const x of [-2.1, -0.7, 0.7]) {
      const read = ((red(x) + 0.055) / 1.055) ** 2.4 * 255 / 28;
      assert.ok(Math.abs(read - level) < 0.1, `${name} texture at ${x} is read at level ${read}`);
    }
    // The prepass and the camera pass keep the same part of a cutout, and the light on it.
    assert.ok(red(2.1) > 0.7, name + " cutout");
  }
});
fixture("specular-aa", /specular sampling checks passed/, () => {
  compare("spec-aa-off", "spec-aa-on");
  compare("spec-aa-native", "spec-aa-full", true);
  const widths = (name: string) => picture("spec-aa-width-" + name);
  const originalWidths = widths("before"), filteredWidths = widths("after");
  for (const channel of [0, 1]) {
    let wider = 0;
    for (let i = channel; i < originalWidths.data.length; i += 4) {
      const diff = filteredWidths.data[i] - originalWidths.data[i];
      assert.ok(diff >= -1, "specular filtering sharpened a lobe");
      if (diff > 2) wider++;
    }
    assert.ok(wider > 500, "missing filtered lobe " + channel);
  }
});
fixture("rough-glass", /rough glass checks passed/);
fixture("receiver", /reflection surface checks passed/, () => {
  for (const name of ["receiver-paint", "receiver-paint-thin", "receiver-paint-glass"]) {
    const [r, g, b] = sampleRGB(name);
    const sky = sampleRGB(name, 0.63);
    assert.ok(r < 15 && g > 30 && b > 40, name + " missed the cyan panel " + [r, g, b]);
    assert.ok(sky[0] > 40 && sky[1] < 8 && sky[2] < 8, name + " missed the red sky " + sky);
  }
  for (const [solid, pane, x] of [["tinted", "thin-tinted", 0.5], ["tinted", "thin-tinted", 0.63], ["ambient", "deeper", 0.63], ["ambient", "behind", 0.5], ["ambient", "behind", 0.63]] as const) {
    const expected = sampleRGB("receiver-paint-" + solid, x), actual = sampleRGB("receiver-paint-" + pane, x);
    assert.ok(expected.every((v, i) => Math.abs(v - actual[i]) <= 5), `${pane} reflects another sky than ${solid} at ${x}: ${actual}, ${expected}`);
  }
  assert.ok(Math.max(...sampleRGB("receiver-paint-hidden")) < 5, "clearcoat leaked hidden specular");
  assert.ok(sampleRGB("receiver-paint-local")[0] > 40, "clearcoat lost its material environment");
  for (const name of ["mapped", "uniform", "product", "implicit", "override", "restored", "groups", "callback", "wrapped", "function"]) {
    equivalent("receiver-scalar", "receiver-" + name);
  }
  equivalent("receiver-polished", "receiver-polished-map");
  equivalent("receiver-normal", "receiver-normal-map", 0.01, 2, edges);
  equivalent("receiver-tangent", "receiver-tangent-node", 0.01, 2, edges);
  equivalent("receiver-fragment", "receiver-environment");
  // An application that replaces its output also replaces the reflection.
  equivalent("receiver-output", "receiver-fragment");
  halves("receiver-matte", "receiver-change-0", false, false);
  compare("receiver-matte", "receiver-matte-tint");
  compare("receiver-matte-tint", "receiver-custom-width");
  equivalent("receiver-dielectric", "receiver-varnish");
  equivalent("receiver-dielectric", "receiver-coat");
  compare("receiver-mapped", "receiver-geometry-only");
  for (const mode of ["off", "spatial"]) {
    split("receiver-mixed-" + mode + "-false", "receiver-mixed-" + mode + "-true", false, true);
  }
  compare("receiver-scalar", "receiver-fragment");
  compare("receiver-scalar", "receiver-rough");
  compare("receiver-scalar", "receiver-normal");
  compare("receiver-coat", "receiver-coat-normal");
  compare("receiver-coat-off", "receiver-coat-on");
  halves("receiver-change-0", "receiver-wet-dry", false, true);
  halves("receiver-change-0", "receiver-dry-wet", true, false);
  halves("receiver-change-0", "receiver-change-3", false, false);
  for (const step of [2, 4]) compare("receiver-change-0", "receiver-change-" + step);
  split("receiver-cutout-reference", "receiver-cutout", true, false);
  split("receiver-cutout-reference", "receiver-cutout-moved", true, false);
  halves("receiver-cutout-bare", "receiver-cutout-restored", false, false);
});
fixture("object-color", /object color checks passed/);
fixture("path-budget", /path budget checks passed/, () => {
  const pick=(name:string,right:boolean)=>{
    const p=picture("budget-"+name);
    const i=4*(Math.floor(p.width*(right ? .75 : .25))+Math.floor(p.height/2)*p.width);
    return [...p.data.subarray(i,i+3)];
  };
  equivalent("budget-6-6","budget-12-12");
  assert.deepEqual(pick("1-2",true),pick("6-2",true));
  assert.deepEqual(pick("6-2",false),pick("6-6",false));
  assert.deepEqual(pick("1-6",true),pick("6-6",true));
  assert.ok(pick("6-6",false)[0]-pick("1-2",false)[0]>70,"missing layers");
  const blue=pick("6-2",true)[2];
  assert.ok(blue>160 && blue-pick("6-6",true)[2]>35,"refraction limit lost background or attenuation");
});
fixture("material-compat", /material compatibility checks passed/, () => {
  equivalent("compat-surface","compat-steady");
  equivalent("compat-surface","compat-custom-restored");
  compare("compat-surface","compat-normal-blend");
  equivalent("compat-edited","compat-gpu-wire");
  equivalent("compat-edited","compat-nonindexed-wire");
  const view = (name:string) => picture("compat-"+name);
  const pixel = (p: PNG, x:number, y=0) => {
    const at = 4*(Math.floor((x/9+.5)*p.width) + Math.floor((.5-y/6)*p.height)*p.width);
    return [...p.data.subarray(at,at+3)];
  };
  const coverage = (p: PNG, x:number) => {
    let total=0, hit=0;
    for (let y=0;y<p.height;y++) for (let i=0;i<p.width;i++) {
      if (Math.abs((i/p.width-.5)*9-x)>=1.1 || Math.abs((.5-y/p.height)*6-1.5)>=1.1) continue;
      total++;
      if (p.data[4*(y*p.width+i)]>128) hit++;
    }
    return hit/total;
  };
  const surface=view("surface"), edited=view("edited"), direct=view("direct");
  assert.ok(Math.abs(coverage(surface,-3)-.34)<.035 && Math.abs(coverage(edited,-3)-.72)<.035,"alpha hash coverage");
  // Similar total coverage can hide dotted lines. Six grid cells
  // require seven continuous horizontal edges, including both borders.
  let rows=0;
  for(let y=0;y<surface.height/2;y++){
    let count=0;
    for(let x=231;x<=409;x++) if(surface.data[4*(y*surface.width+x)]>128) count++;
    if(count>=175) rows++;
  }
  assert.ok(rows>=7,"dotted or missing wire boundaries "+rows);
  const wire=coverage(surface,0);
  assert.ok(wire>.04 && wire<.2 && Math.abs(wire-coverage(direct,0))<.04,"wire edges "+wire);
  assert.ok(coverage(surface,3)<.001 && coverage(edited,3)>.999,"alpha-to-coverage threshold");
  for (const x of [-3,0,3]) {
    const expected=pixel(direct,-x,-1.5), actual=pixel(surface,x,-1.5);
    assert.ok(actual.every((c,i)=>Math.abs(c-expected[i])<9),"custom blend "+x+" "+actual+" vs "+expected);
  }
  for (const [name,left] of [["shared",true],["swapped",false]] as const) {
    const raw=view(name+"-direct"), reflected=view(name);
    for (const x of [-2,0,1,3]) {
      const expected=pixel(raw,-x);
      assert.ok(pixel(reflected,x).every((c,i)=>Math.abs(c-expected[i])<9),"shared material "+name+" "+x);
    }
    assert.ok(Math.max(...pixel(reflected,left?-2:1))<5 && Math.min(...pixel(reflected,left?1:-2))>235,"shadow mask "+name);
    assert.ok(pixel(reflected,left?0:3)[left?0:1]>235,"per-instance reference "+name);
  }
  const faded=view("faded"), disabled=view("disabled");
  assert.ok(pixel(faded,1).every(c=>c>172 && c<195) && pixel(faded,3)[2]>235,"shadow opacity and edited reference");
  assert.ok(Math.min(...pixel(disabled,1))>235,"disabled shadow receiver");
});
fixture("material-models", /material model checks passed/, () => {
  const delta=(a:number[],b:number[])=>Math.max(...a.map((v,c)=>Math.abs(v-b[c])));
  const panels=(state:string,count:number)=>{
    const base="models-"+state;
    const colors=(view:"direct"|"camera"|"mirror")=>{
      const mirror=view==="mirror";
      const p=picture(base+"-"+view);
      return Array.from({length:9},(_,i)=>{
        // Turning the camera around reverses the columns.
        const x=Math.floor(((mirror?i%3:2-i%3)+.5)*p.width/3);
        const y=Math.floor((Math.floor(i/3)+.5)*p.height/3);
        const k=4*(x+y*p.width);
        return [...p.data.subarray(k,k+3)];
      });
    };
    const direct=colors("direct"),camera=colors("camera"),mirror=colors("mirror");
    // Allow for mirror reflectance and the traced gloss of a rough panel.
    for(let i=0;i<9;i++) assert.ok(delta(direct[i],camera[i])<=8,
      base+" panel "+i+" direct "+direct[i]+" traced "+camera[i]);
    for(let i=0;i<count;i++) assert.ok(delta(direct[i],mirror[i])<=8,
      base+" panel "+i+" direct "+direct[i]+" reflected "+mirror[i]);
    return mirror;
  };
  const red=panels("red",9),blue=panels("blue",9);
  for(let i=0;i<9;i++) assert.ok(delta(red[i],blue[i])>40,"stale model input on panel "+i);
  const before=panels("front",6),edited=panels("edited",6),back=panels("back",6);
  for(const i of [0,3,4]) assert.ok(delta(before[i],edited[i])>40,"map transform or shininess "+i);
  assert.ok(delta(edited[2],back[2])>30,"missing signed toon gradient");
  assert.ok(edited[5][0]<20 && back[5][0]>160,"missing SSS back light");
  for (const colors of [before,edited,back]) {
    assert.ok(delta(colors[7],[128,128,255])<10,"normal material must encode its view normal independently of lighting "+colors[7]);
  }
  assert.ok(Math.max(...before[6])<20 && before[8][1]>200,"screen-dependent fallback or ray override");
  const three=panels("three",9),four=panels("four",9);
  panels("restore",9);
  equivalent("models-three-mirror","models-restore-mirror");
  assert.ok(three[0][2]<5 && four[0][2]>125,"fourth scene light ignored on secondary hits");
  assert.ok(Math.max(...four[1])<5 && four[2][1]>125 && four[2][2]<5,"scene list replaced a local override");
});
fixture("material-scheduling", /material scheduling checks passed/, () => {
  for (const step of ["start", "edit", "empty"]) {
    // Without room for its hits all rays are shaded where they were traced.
    equivalent("limited-" + step, "inline-" + step);
    for (const path of ["auto", "bins"]) equivalent(path + "-" + step, "inline-" + step, 0.01, 2, edges);
    // The queue also rounds the light of a ray to half floats.
    equivalent("multi-bins-" + step, "multi-inline-" + step, 0.05, 2, 50);
    equivalent("mixed-bins-" + step, "mixed-inline-" + step, 0.05, 2, 50);
  }
  compare("multi-bins-start", "multi-bins-edit");
  compare("multi-bins-edit", "multi-bins-empty");
  compare("bins-start", "bins-edit");
  compare("bins-edit", "bins-empty");
});
fixture("physical", /physical checks passed/, () => {
  equivalent("physical-constant","physical-node");
  // Only the scene with constants has a program, and with it a queue. Its glass ball shows the rounded directions.
  equivalent("physical-constant","physical-mapped",0.01,2,edges);
  equivalent("physical-detail","physical-detail-node",0.01,2,edges);
  // What a pixel covers of the second coordinates comes from the corners of the triangle, and is rounded in another way.
  equivalent("physical-relief-flat","physical-relief-uv1",0.01,2,edges);
  equivalent("physical-relief","physical-relief-both",0.01,2,edges);
  equivalent("physical-baked-tint","physical-instance-tint",0.01,2,edges);
  const plainFinish = picture("physical-flat");
  const finish = picture("physical-constant");
  // An equality check on two black images is meaningless. Require a
  // visible change in each lobe's own region when its controls are removed.
  const changes = Array<number>(8).fill(0);
  for (let y=0;y<finish.height;y++) for (let x=0;x<finish.width;x++) {
    const at = 4*(y*finish.width+x);
    const id = Math.floor(4*x/finish.width)+4*Math.floor(2*y/finish.height);
    if ([0,1,2].some(c=>Math.abs(finish.data[at+c]-plainFinish.data[at+c])>2)) changes[id]++;
  }
  assert.ok(changes.every(n=>n>100),"physical lobe changes "+JSON.stringify(changes));
});
fixture("node-coverage", /node coverage checks passed/, () => {
  for (const mode of ["reflection","camera","shadow"]) {
    const prefix = "cut-"+mode+"-";
    const baked = picture(prefix+"baked");
    for (const label of ["mask","alpha"]) {
      const hit = picture(prefix+label);
      let different = 0;
      for (let i=0;i<hit.data.length;i+=4) {
        if ([0,1,2].some(c=>Math.abs(hit.data[i+c]-baked.data[i+c])>2)) different++;
      }
      // At a threshold through a pixel center rasterization and a ray
      // need not include exactly the same edge.
      assert.ok(different <= hit.height,prefix+label+" edge error "+different);
    }
    compare(prefix+"mask",prefix+"edited");
    equivalent(prefix+"ink",prefix+"ink-reference");
    if (mode==="shadow") {
      for (const suffix of ["only","inverse","stencil"]) equivalent(prefix+"mask",prefix+suffix);
      const [r,g,b]=sampleRGB(prefix+"red",.7);
      assert.ok(r>170 && g<15 && b<15,"wrong castShadowNode tint "+[r,g,b]);
    } else {
      for(const suffix of ["only","stencil","red"]) equivalent(prefix+"whole",prefix+suffix);
      compare(prefix+"mask",prefix+"inverse");
    }
    if (mode !== "camera") equivalent(prefix+"sheet",prefix+"sheet-baked");
  }
});
fixture("bad-programs", /bad program checks passed/, () => {
  for (const name of ["unlit","lit","cutout","vertices","shadow","particles","volume","light"]) {
    for (const path of ["draw","prepared","background"]) equivalent("bad-"+name+"-"+path,"bad-"+name+"-reference");
  }
  equivalent("bad-front-draw","bad-front-reference");
});
fixture("program-names", /program name checks passed/, () => {
  equivalent("names-written","names-direct");
});
fixture("local-values", /local value checks passed/, () => {
  // A bias and a sine round differently from one GPU to the next, by one level of 255.
  equivalent("local-written","local-direct",0.02);
});
fixture("wgsl-textures", /handed texture checks passed/, () => {
  for (const name of ["read","texel","offset","gradient","nested","layout","volume","cube","vertices","gathered"]) {
    equivalent("wgsl-"+name,"wgsl-"+name+"-direct");
  }
});
fixture("storage-buffers", /storage buffer checks passed/, () => {
  for (const name of ["writable","nested","members","frames","matrices","columns","loop","eight","instances","swapped","particles"]) {
    equivalent("stored-"+name,"stored-"+name+"-plain");
  }
});
fixture("hit-textures", /hit texture checks passed/, () => {
  for (const name of ["layers", "layers-loaded", "layers-gathered", "layers-far", "layers-level", "layers-shifted", "layers-drawn", "integers",
    "integers-volume", "depths", "depths-compared", "depths-gathered", "depths-cube", "gathered", "written", "stored", "drawn", "floats", "functions",
    "holes", "swapped"]) {
    equivalent("hit-" + name, "hit-" + name + "-plain");
  }
  // (On some GPUs single pixels of particles lose a channel, at random. A wrong layer would change most of the 290,000 values.)
  equivalent("hit-particles", "hit-particles-plain", 4, 2, 30_000);
});
fixture("texture-levels", /texture level checks passed/, () => {
  // On the left the camera sees a panel, on the right a mirror shows one like it. A quarter of a level is the least step.
  for (const name of ["far", "far-perspective", "far-nearest", "far-nearest-perspective", "seam", "seam-perspective", "seam-mirrored",
    "seam-mirrored-perspective", "leaning", "cutout", "sheet", "nodes", "nodes-perspective",
    "nodes-cutout", "nodes-cutout-own", "nodes-cutout-leaning", "nodes-sheet", "nodes-sheet-own", "uneven", "uneven-perspective", "posed",
    "posed-perspective", "distant", "distant-perspective", "distant-cutout", "distant-posed", "distant-posed-perspective", "second", "second-perspective", "second-leaning", "second-cutout", "second-nodes", "second-nodes-perspective",
    "second-uneven", "second-uneven-perspective", "second-posed", "second-bump", "second-bump-perspective", "sprite", "sprite-perspective",
    "sprite-map", "sprite-sheet", "sprite-sheet-perspective", "points", "levels", "levels-perspective", "levels-perspective-enlarged",
    // Only with a table for all textures.
    ...written("levels-crowd") ? ["crowd", "crowd-perspective"] : []]) {
    const shot = picture("levels-" + name), unit = Math.floor(shot.width / 6.4);
    let difference = 0, detail = 0, count = 0;
    for (let y = Math.round(shot.height / 2 - 1.1 * unit); y < shot.height / 2 + 1.1 * unit; y++) {
      for (let x = Math.round(0.6 * unit); x < 2.8 * unit; x++) for (let c = 0; c < 3; c++, count++) {
        const at = 4 * (y * shot.width + x) + c;
        difference += Math.abs(shot.data[at]! - shot.data[at + 4 * Math.round(3 * unit)]!);
        detail += shot.data[at]!;
      }
    }
    assert.ok(detail / count > 5, name + " panel is black");
    assert.ok(difference / count < 6, `${name} looks different in a mirror: ${(difference / count).toFixed(2)}`);
  }
});
