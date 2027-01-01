// Reflections, and what they keep from one frame to the next.
import { strict as assert } from "node:assert";
import type { PNG } from "pngjs";
import { check, compare, equivalent, file, fixture, linear, picture, readings, run, say, uncached } from "./harness.ts";

fixture("reflections", /reflection checks passed/, () => {
  const cases = ["cold","warm","tinted","cyan","outside","right","far","hidden","vertex","scroll"];
  const variants = ["hardware","screen-first","hit-reuse"];
  // Unlit constant colors should agree even on the frame that the
  // source changes or leaves the frustum. Interior hits are asserted on GPU.
  for (const mode of variants.slice(1)) for (const name of cases) {
    equivalent(mode + "-" + name, "hardware-" + name);
  }
  compare("hardware-outside", "hardware-hidden");
  compare("hardware-warm", "hardware-cyan");
  compare("hardware-vertex", "hardware-scroll");
});
fixture("virtual-rays", /virtual ray checks passed/);
fixture("reflected-brightness", /reflected brightness checks passed/);
fixture("reflected-shadows", /reflected shadow checks passed/);
fixture("reflected-reliefs", /reflected relief checks passed/);
fixture("same-place", /same place checks passed/);
function reflectionError(a: PNG, b: PNG, green = true) {
  assert.equal(a.width, b.width);
  assert.equal(a.height, b.height);
  let sum = 0, count = 0;
  for (let y = 20; y < a.height - 20; y++) for (let x = 20; x < a.width - 20; x++) {
    const i = 4 * (y * a.width + x);
    sum += Math.max(Math.abs(a.data[i] - b.data[i]), green ? Math.abs(a.data[i+1] - b.data[i+1]) : 0,
      Math.abs(a.data[i+2] - b.data[i+2]));
    count++;
  }
  return sum / count;
}
fixture("pose-history", /pose history checks passed/, () => {
  for (const kind of ["bone","morph","instance"]) for (let i=0;i<6;i++) {
    const a=picture("pose-"+kind+i);
    const b=picture("pose-rigid"+i);
    let peak=0;
    for(let k=0;k<a.data.length;k++) peak=Math.max(peak,Math.abs(a.data[k]-b.data[k]));
    // Rounding a half-float motion vector can address an adjacent gradient
    // texel. A bright silhouette or a repeated offset after stopping cannot.
    assert.ok(peak<=8 && reflectionError(a,b)<.02,"deformed reprojection "+kind+i+" peak "+peak);
    if (i===2 || i===3) equivalent("pose-"+kind+i,"pose-rigid"+i);
  }
});
fixture("emitter-ranking", /emitter ranking checks passed/);
fixture("reflection-history", /reflection history checks passed/);
fixture("history-motion", /reflection motion checks passed/, reflectedLog => {
  for (const method of ["sobol","adaptive"]) {
    const image=(name:string)=>picture(`motion-${method}-${name}`);
    const error=(a:PNG,b:PNG)=>reflectionError(a,b,false);
    const reference=image("reference");
    const cold=error(image("cold"),reference), edit=error(image("edit"),reference);
    const stable=error(image("still"),image("steady")), late=error(image("late"),reference), stale=error(image("still"),reference);
    say("reflected animation",method,{stale,cold,edit,late,stable});
    // Beside an edge, some of the past fits the surroundings for a few frames. A sharp mirror has little noise of its own, so
    // that is measured against the past itself.
    assert.ok(cold>0 && edit<stale*.4 && late<cold+stale*.05 && stable<cold*.3,"stale reflection or loss of temporal stability");
  }
  // Integrate the whole lobe in linear space. A single bright pixel or a
  // vanishing reflection must not pass just because the image is stable.
  const reflectedEnergy = (name: string) => {
    const { data } = picture("emitter-" + name);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) sum += linear(data[i]);
    return sum;
  };
  const visibleEnergy = reflectedEnergy("visible"), referenceEnergy = reflectedEnergy("reference");
  assert.ok(referenceEnergy > 1 && Math.abs(visibleEnergy / referenceEnergy - 1) < 0.4,
    "small emitter reflection energy " + visibleEnergy + " vs " + referenceEnergy);
  assert.ok(reflectedEnergy("blocked") < 0.01 * referenceEnergy, "occluded emitter leaked through a blocker");
  if (reflectedLog.includes("emitter grid captured")) {
    const single = reflectedEnergy("single");
    const cells = (frame: number) => {
      const { data, width, height } = picture("emitter-grid-" + frame);
      const energy = Array<number>(32).fill(0);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++)
        energy[8 * Math.floor(4*y/height) + Math.floor(8*x/width)] += linear(data[4 * (y*width + x)]);
      return energy;
    };
    const a = cells(28), b = cells(31);
    // Every cell should retain a comparable lobe. Aggregate brightness
    // alone cannot distinguish a stable bank from a few noisy highlights.
    assert.ok(single > 1 && [...a, ...b].every(v => v > 0.45 * single && v < 1.6 * single),
      "lost a reflected light " + JSON.stringify({ single, a, b }));
    assert.ok(a.every((v, i) => Math.abs(v - b[i]) < 0.3 * single), "unstable reflection after emitter changes");
    assert.ok(reflectedEnergy("grid-blocked") < 0.01 * single, "stale reflection behind a blocker");
    for (const grid of ["one-ray", "one-ray-full"]) {
      const oneRay = reflectedEnergy(grid) / 32;
      assert.ok(oneRay > 0.8 * single && oneRay < 1.2 * single,
        grid + " reflection energy " + oneRay + " vs " + single);
    }
    const queued = reflectedEnergy("one-ray-queue") / reflectedEnergy("one-ray");
    assert.ok(Math.abs(queued - 1) < 0.02, "a queue changes the light of the lamps by " + queued);
    for (const frame of [11, 25, 35]) {
      const merged = reflectedEnergy("merged-" + frame);
      const copies = reflectedEnergy("instanced-" + frame);
      assert.ok(merged > 0.5 * 32 * single && Math.abs(copies / merged - 1) < 0.15,
        "reflection changed with batching at " + frame + " (" + merged + " vs " + copies + ")");
    }
  }
});
fixture("history-reprojection", /mirror reprojection checks passed/, () => {
  compare("reproject-ref-1", "reproject-ref-4");
  for (const method of ["sobol", "adaptive"]) for (const scale of ["full", "half"]) {
    const load = (name: string) => picture("reproject-" + name);
    const frame = (i: number | string) => load(`${method}-${scale}-${i}`);
    // Balance subpixel stability against over-blurring and trails when
    // moving the camera, replacing the occluder and revealing the poster.
    const moving = [1, 4, 7].map(i => reflectionError(frame(i), load("ref-" + i)));
    const stable = reflectionError(frame(-1), frame(0));
    const reset = reflectionError(frame("reset"), load("ref-7"));
    say("moving mirror", method, scale, { moving, stable, reset });
    assert.ok(reset > 0 && stable < 5 && Math.max(...moving) < reset * 1.3 &&
      moving.reduce((sum, v) => sum + v) / moving.length < (scale === "full" ? 23 : 32),
      "mirror reprojection lost detail, ghosted or became unstable");
  }
});
fixture("sampling", /sampling checks passed/, () => {
  compare("sampling-cold", "sampling-reset", true);
  compare("sampling-cold", "sampling-split", true);
  // A bright box leaves the frustum but still reflects in the floor.
  // On deletion, even a very dim lingering outline is a regression.
  function lit(name: string, threshold: number) {
    const { data, width, height } = picture("sampling-" + name);
    const counts = [0, 0];
    for (let i = 0; i < data.length; i += 4) {
      if (Math.max(data[i], data[i+1], data[i+2]) > threshold) counts[+(i >= 2 * width * height)]++;
    }
    return counts;
  }
  const warm = lit("warm", 80), outside = lit("outside", 80);
  assert.ok(warm[0] > 1000 && warm[1] > 1000 && !outside[0] && outside[1] > 1000, "off-screen mirror");
  assert.deepEqual(lit("gone", 2), [0, 0], "ghost on mirror after deletion");
  const mirror = picture("sampling-outside");
  let orange = 0;
  for (let i = 0; i < mirror.data.length; i += 4) {
    const [r, g, b] = mirror.data.subarray(i, i + 3);
    if (r > 80 && r > g + 45 && g > b + 8) orange++;
  }
  assert.ok(orange > 900, "offscreen hit lost vertex colour");
  for (const name of ["packed-green","packed-blue","direct-blue","node-blue"]) {
    const {data} = picture("sampling-" + name);
    const c = name.endsWith("blue") ? 2 : 1;
    let matched = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i+c] > 80 && data[i+c] > Math.max(data[i],data[i+3-c]) + 45) matched++;
    }
    assert.ok(matched > 900, name + " lost reflected texture");
  }

  // The box is above the frustum. Measure its orange reflection in the
  // lower half of the image using the same GPU for the 64-sample reference.
  const glossy = (n: number | string) => picture("sampling-glossy-" + n);
  type Image = ReturnType<typeof glossy>;
  const redError = (a: Image, b: Image) => {
    let sum = 0;
    const start = Math.floor(a.height / 2) * a.width;
    for (let i=start * 4; i<a.data.length; i+=4) sum += Math.abs(a.data[i] - b.data[i]);
    return sum / (a.width * a.height - start);
  };
  const coldGloss = glossy(0), warmGloss = glossy(13), referenceGloss = glossy("reference");
  const initial = redError(coldGloss,glossy(1)), settled = redError(glossy(12),warmGloss);
  const noisy = redError(coldGloss,referenceGloss), filtered = redError(warmGloss,referenceGloss);
  say("glossy temporal change",initial,settled,"reference error",noisy,filtered);
  const shared = glossy("shared-13");
  say("temporal change without the filter",redError(glossy("shared-12"),shared),
    "reference error",redError(shared,referenceGloss));
  // Against the noise of a single frame. The change between the first two is no measure of it: a better start makes that smaller.
  assert.ok(initial > 1 && settled < noisy * 0.4, "rough reflection did not stabilize");
  assert.ok(noisy > 1 && filtered < noisy * 0.75, "lost energy or detail in rough reflection");
  for (const name of ["glossy-dark","glossy-off"]) {
    assert.deepEqual(lit(name,2),[0,0],"residual light after source went dark");
  }

  const partial = picture("sampling-partial-orange");
  let tinted = 0;
  for (let i = 0; i < partial.data.length; i += 4) {
    const [r,g,b] = partial.data.subarray(i,i+3);
    if (r > 80 && r > g + 45 && g > b + 8) tinted++;
  }
  assert.ok(tinted > 900, "unsupported pixel-space slot altered the remaining TSL channels");
});
check("counters", async () => {
  // Both probes can be enabled with the largest binding layout. Reading
  // them must not change the image or the requested cap.
  const traced = ["--scene","orrery","--live","--ray-scale","0.5","--shadow-ray-scale","0.5","--upscaler","off","--frames","6","--ray-sampling","adaptive",
    "--reflection-samples","3","--reflection-mode","screen-first","--at","0","--duration","0.1"];
  const script = await uncached();
  await run([...traced,"--script",script,"--shot",file("uncounted")],true);
  const diagnostic = await run([...traced,"--script",script,"--sampling-counters","--reflection-counters","--shot",file("counted")],true);
  compare("counted","uncounted",true);
  const budgets = [...diagnostic.matchAll(/\[log\] sampling-counters (\{.*\})/g)].map(m=>JSON.parse(m[1]));
  const queries = [...diagnostic.matchAll(/\[log\] reflection-counters (\{.*\})/g)].map(m=>JSON.parse(m[1]));
  assert.equal(budgets.length,6);
  assert.equal(queries.length,6);
  for (const [i,b] of budgets.entries()) {
    assert.equal(b.reflectionLimit,b.receivers*3);
    assert.ok(b.reflectionLimit >= b.reflectionSamples && b.reflectionSamples >= queries[i].rays && queries[i].rays > 0);
  }

  const cached = readings(await run([...traced, "--shot", file("cached-orrery")], true)).at(-1);
  assert.partialDeepStrictEqual(cached, { active: true, radianceCache: true, radianceCacheReason: null });
  const spatial = readings(await run([...traced, "--denoiser", "spatial",
    "--shot", file("spatial-orrery")], true)).at(-1);
  assert.partialDeepStrictEqual(spatial, { active: true, radianceCache: false, radianceCacheReason: "temporal-required" });
});
