// Lights, their shadows, and light that comes from somewhere else.
import { strict as assert } from "node:assert";
import type { PNG } from "pngjs";
import { compare, equivalent, fixture, linear, picture, sampleRGB } from "./harness.ts";

fixture("shadow-layers", /shadow layer checks passed/, () => {
  // The left half of the shadow proxy is cut out. On the right half
  // only the lights selecting its layers should be blocked. Reverse the
  // material's light list for the reflected receiver.
  for (const [name,blocked] of [["red","r"],["green","g"],["both","rg"],
    ["none",""],["blue","b"],["mirror","r"]] as const) {
    const shot=picture("layers-"+name);
    for (const x of [190,440]) for (const [c,channel] of ["r","g","b"].entries()) {
      const level=shot.data[(200*shot.width+x)*4+c];
      assert.ok(x===440 && blocked.includes(channel) ? level<5 : level>170,
        name+" shadow layer at "+x+" "+channel+"="+level);
    }
  }
});
fixture("finite-light", /finite light checks passed/, () => {
  equivalent("disk-coat-wide", "disk-coat-restored");
  equivalent("disk-base-lit", "disk-base-restored");
  equivalent("disk-mirror-base-wide", "disk-mirror-base-hidden");
  const centerRGB = (name: string) => {
    const image = picture("disk-" + name);
    const i = 4 * ((image.height >> 1) * image.width + (image.width >> 1));
    return image.data.subarray(i, i + 3);
  };
  assert.ok(Math.max(...centerRGB("coat-hidden")) < 2, "direct clearcoat survived");
  const hidden = centerRGB("base-hidden");
  assert.ok(hidden[0] > 30 && hidden[1] < 2 && hidden[2] < 2, "diffuse isolation " + hidden.join(","));
  assert.ok(centerRGB("base-lit")[1] > 100, "missing direct highlight");
  for (const kind of ["point", "spot", "coat", "mirror-base", "mirror-coat"]) {
    const hasControl = kind === "point" || kind === "spot";
    const prefix = "disk-" + kind + "-";
    const point = picture(prefix + "zero");
    const wide = picture(prefix + "wide");
    if (hasControl) equivalent(prefix + "zero", prefix + "removed");
    const center = 4 * ((point.height >> 1) * point.width + (point.width >> 1));
    assert.ok(point.data[center] > 160 && wide.data[center] < 0.75 * point.data[center], kind + " sharp peak");
    const shoulder = center + 4 * (kind.startsWith("mirror-") ? 18 : 48);
    assert.ok(wide.data[shoulder] > point.data[shoulder] + 5, kind + " missing shoulder");
    // Inspect linear energy as well as the peak. Simply darkening a light
    // cannot pass, and the other light (green) must remain unaffected.
    let before = 0, after = 0, leak = 0;
    for (let i = 0; i < point.data.length; i += 4) {
      before += linear(point.data[i]);
      after += linear(wide.data[i]);
      leak = Math.max(leak, Math.abs(point.data[i + 1] - wide.data[i + 1]));
    }
    if (hasControl) assert.ok(point.data[center + 1] > 120 && leak <= 1, kind + " changed unrelated light");
    assert.ok(Math.abs(after / before - 1) < 0.05, kind + " highlight energy " + after / before);
  }
});
fixture("shadow-api", /shadow API checks passed/, () => {
  for (const name of ["cast","steady","cast-world","sample"]) equivalent("shadow-right","shadow-"+name);
  for (const name of ["cast-edited","sample-edited"]) equivalent("shadow-left","shadow-"+name);
  for (const name of ["cancel","reset"]) equivalent("shadow-base","shadow-"+name);
  for (const name of ["left","right","tint","bypass"]) compare("shadow-base","shadow-"+name);
  equivalent("shadow-bypass","shadow-lit");
  equivalent("shadow-mirror-plain","shadow-mirror-shifted");
  for (const scope of ["shadow-scope-", "shadow-scope-local-"]) {
    equivalent(scope + "off", scope + "return");
    assert.deepEqual(sampleRGB(scope + "off", .45), sampleRGB(scope + "on", .45));
    assert.ok(sampleRGB(scope + "off", .55)[0] > 150 && sampleRGB(scope + "on", .55)[0] < 10,
      scope + "receiver did not follow the application's shadow toggle");
  }
  // Temporal filtering softens the boundary. Check both sides of the offset
  // shadow while the receiver exports its world origin and motion together.
  for (const x of [.15,.30,.5,.7]) {
    assert.deepEqual(sampleRGB("shadow-motion",x),sampleRGB("shadow-left",x),
      "moving receiver lost its shadow origin at x="+x);
  }
  assert.deepEqual(sampleRGB("shadow-tint"),[0,0,0],"renderer hook replaced ray shadow");
  assert.ok(sampleRGB("shadow-tint",.15)[1]<100,"renderer hook was ignored");
  for(const [suffix,channels] of Object.entries({
    red:[1,0,0],green:[0,1,0],blue:[0,0,1],both:[0,1,1],empty:[0,0,0],
    "backdrop-half":[1,1,0],"backdrop-red":[1,0,0],
  })) {
    const rgb=sampleRGB("shadow-lights-"+suffix);
    assert.ok(channels.every((on,k)=>on?rgb[k]>150:rgb[k]<8),suffix+" "+rgb);
  }
  equivalent("shadow-lights-red","shadow-lights-static");
  equivalent("shadow-lights-blue","shadow-lights-hooks");
  equivalent("shadow-lights-green","shadow-lights-backdrop-zero");
});
fixture("shadow-mask", /shadow mask checks passed/, () => {
  for (const frame of [10, 19]) equivalent("mask-culled-" + frame, "mask-full-" + frame);
});
fixture("light-visibility", /light visibility checks passed/);
fixture("near-lights", /near lights checks passed/);
fixture("many-lamps", /many lamps checks passed/);
fixture("projected-light", /projected light checks passed/);
fixture("projected-rays", /projected rays checks passed/);
/** The noise of a capture: its root mean square difference from a clean one. */
function noise(a: string, clean: string) {
  const x = picture(a), y = picture(clean);
  assert.deepEqual([x.width, x.height], [y.width, y.height]);
  let sum = 0;
  for (let i = 0; i < x.data.length; i++) if (i % 4 < 3) sum += (x.data[i] - y.data[i]) ** 2;
  return Math.sqrt(sum / (0.75 * x.data.length));
}
fixture("shadow-channels", /shadow channel checks passed/, () => {
  // Without a history the noise is twice as large. Every lamp has a pattern of its own, so the pictures are not the same.
  const [near, far] = [0, 8].map(dark => noise("shadow-channels-" + dark, "shadow-channels-reference"));
  assert.ok(near < 0.75 && far < 1.25 * near, "noise of the first lamps " + near + ", behind eight others " + far);
});
fixture("shadow-slots", /shadow slot checks passed/, () => {
  compare("slots-motion-2", "slots-motion-3");
  equivalent("slots-motion-3", "slots-motion-5");
  equivalent("slots-maps-true", "slots-maps-false");
  for (const count of [1, 4]) {
    const base = "slots-" + count + "-";
    for (const step of [0, 1, 2]) equivalent(base + "explicit-" + step, base + "uniform-" + step);
    compare(base + "uniform-0", base + "uniform-1");
    equivalent(base + "uniform-0", base + "uniform-2");
  }
});
fixture("light-grid", /light grid checks passed/);
fixture("hit-lighting", /hit lighting checks passed/, () => {
  const pick=(name:string)=>{
    const p=picture("hit-light-"+name);
    return (x:number,y=100)=>{
      const start=4*(y*p.width+x);
      return [...p.data.subarray(start,start+3)];
    };
  };
  equivalent("hit-light-holes","hit-light-restored");
  const holes=pick("holes"), raw=pick("raw"), moved=pick("moved"), clipped=pick("prepass");
  for(const [i,x] of [106,320,534].entries()){
    for(const dx of [-58,0,58]) for(const y of [140,205,260]){
      const original=raw(640-x-dx,y);
      assert.ok(holes(x+dx,y).every((v,k)=>Math.abs(v-original[k])<8),"discard at "+[x+dx,y]);
    }
    assert.ok(holes(x,205)[i]>245 && moved(x,205)[i]===0 && moved(x-58,205)[i]>245,"animated discard");
    assert.ok(clipped(x,140)[i]>245 && clipped(x,205)[i]===0,"normal-pass discard");
  }
  const lit=pick("lit"), gain=pick("gain"), area=pick("area");
  const direct=pick("direct"), narrow=pick("narrow"), back=pick("back");
  const [dim,soon,bright]=["dim","soon","bright"].map(name=>pick("private-"+name)(106)[0]) as [number,number,number];
  assert.ok(bright-dim>40 && Math.abs(soon-bright)<8,"a changed light of one material in a reflection "+[dim,soon,bright]);
  for(const x of [106,320,534]) for(const y of [100,300]){
    const ref=direct(640-x,y);
    assert.ok(lit(x,y).every((v,k)=>Math.abs(v-ref[k])<9),"direct versus mirrored light at "+[x,y]);
  }
  assert.ok(lit(106)[0]-lit(158,120)[0]>35,"post-lighting UVs");
  assert.ok(gain(106)[2]-lit(106)[2]>90 && gain(320)[2]-lit(320)[2]>80,"lit and unlit output gains");
  assert.ok(gain(534)[0]-lit(534)[0]>110 && lit(534)[2]-gain(534)[2]>100,"post-lighting alpha");
  assert.deepEqual(area(106),[0,0,0]);
  assert.deepEqual(area(320),gain(320));
  assert.deepEqual(area(106,300),gain(106,300));
  assert.deepEqual(area(534,300),[0,0,0]);
  for(const x of [106,320]){
    assert.ok(area(x,300)[0]-narrow(x,300)[0]>85 && narrow(x,300)[0]>20,"rectangle size");
    assert.deepEqual(back(x,300),[0,0,0]);
  }
});
fixture("thin-shadow", /thin shadow checks passed/, () => {
  for (const lights of [2, 4]) {
    for (const scale of [1, 0.5]) {
      const shot = picture("thin-" + lights + "-" + scale);
      const lit = (x: number, channel: number) => {
        const i = (200 * shot.width + x) * 4 + channel;
        return shot.data[i]! > 80;
      };
      // One-pixel receivers with a different normal, a floating strip and
      // a shadow in a second array layer. Do not borrow the wall's shadow.
      for (const x of [241, 297, 399]) {
        assert.equal(lit(x, 0), x !== 241);
        assert.equal(lit(x, 1), x !== 399);
        assert.equal(lit(x, 2), lights === 4 && x !== 241);
      }
    }
  }
});
fixture("extra-shadows", /extra shadow checks passed/, () => {
  for (const scale of ["full", "half"]) {
    const read = (name: string) => picture("shadows-" + scale + "-" + name);
    const pixel = (shot: PNG, x: number, channel: number) => {
      const i = Math.floor((x + 3.2) * shot.width / 6.4);
      return shot.data[(Math.floor(shot.height / 2) * shot.width + i) * 4 + channel]!;
    };
    const all = read("all"), four = read("four"), three = read("three");
    assert.deepEqual(read("back").data, all.data, scale + " shadow array after 11 → 4 → 3 → 11 lights");
    // Unshadowed red fill. The fourth (green) and eleventh (blue) lights
    // project the card onto different parts of the same receiver.
    for (const image of [all, four, three])
      for (const x of [-2.2, 0, 0.9]) assert.ok(pixel(image, x, 0) > 120, scale + " red fill");
    assert.ok(pixel(three, 0, 1) < 5 && pixel(four, 0, 1) > 130, scale + " fourth light");
    assert.ok(pixel(four, 0.9, 1) < 5 && pixel(all, 0.9, 1) < 5 && pixel(all, 0.9, 2) > 130);
    assert.ok(pixel(four, 0, 2) < 5 && pixel(all, -2.2, 2) < 5 && pixel(all, -2.2, 1) > 130);
    const half = pixel(read("strength"), -2.2, 2);
    const clear = pixel(read("layers"), -2.2, 2);
    assert.ok(half > 80 && half + 25 < clear && clear > 145, scale + " shadow intensity and layers");
  }
});
fixture("reflected-light", /reflected light checks passed/, () => {
  function mean(name: string, channel = 0) {
    const image = picture("reflected-" + name);
    let sum = 0;
    for (let i = channel; i < image.data.length; i += 4) sum += image.data[i]!;
    return sum / (image.width * image.height);
  }
  // A mirror, a red card, and the sky. Neither single-segment budget
  // can deliver the full path. Blocking the sky must still take effect.
  const red = mean("budget-22");
  assert.ok(red > 80 && red > 2 * mean("budget-22", 1));
  assert.ok(mean("budget-12") < 5 && mean("budget-21") < 5);
  assert.ok(mean("metal") > 2 * Math.max(mean("sheltered"), mean("dim")));
  // The rays reach the radiance cache in another order each time.
  equivalent("reflected-metal", "reflected-restored", 0.001, 4);
  // In the reverse scene a white wall receives colour from the metal.
  assert.ok(mean("white-2") > mean("white-1") + 40);
  assert.ok(Math.abs(mean("white-probes") / mean("white-2") - 1) < 0.15);
  // The rough metal sends back as much light, but spreads it.
  assert.ok(mean("white-2") > mean("white-rough") + 4);
  assert.ok(mean("white-rough") > mean("white-rough", 1) + 20);
  assert.ok(Math.abs(mean("white-open") - mean("white-open", 1)) < 1);
});
fixture("furnace", /furnace checks passed/);
fixture("radiance", /radiance checks passed/);
fixture("probes", /probes checks passed/);
fixture("own-sky", /own sky checks passed/);
fixture("own-environment", /own environment checks passed/);
