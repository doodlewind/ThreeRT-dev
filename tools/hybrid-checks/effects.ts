// Particles, lines, sprites and air.
import { strict as assert } from "node:assert";
import { compare, edges, equivalent, fixture, picture, split } from "./harness.ts";

fixture("layers", /layer checks passed/, () => {
  // Check a patch in the mirror (also in the two-light footprint). This
  // excludes the camera pass, silhouette, and specular highlights.
  for (const [cases,ref] of [
    ["red order node","red"],["green","green"],["add add-unmarked","add"],["four empty","four"],
    ["clear ignored node-clear backface","clear"],["sprite sprite-unmarked points","spark"],
    ["sprite-ui sprite-screen moved","blue"],["shadow","shadow"],["shadow-one","shadow-one"],
    ["half","half"],["half-one","half-one"],
    ["gray","gray"],["gray-one","gray-one"]
  ]) {
    const expected = picture("layer-"+ref+"-ref");
    for (const label of cases.split(" ")) {
      const actual = picture("layer-"+label);
      let delta = 0, peak = 0;
      for (let y = 268; y < 292; y++) for (let x = 300; x < 340; x++) {
        for (let c = 0; c < 3; c++) {
          const i = (y*actual.width+x)*4+c;
          const error = Math.abs(actual.data[i]-expected.data[i]);
          delta += error;
          peak = Math.max(peak,error);
        }
      }
      const mean = delta/(24*40*3);
      const half = label.startsWith("half");
      assert.ok(mean <= (half ? 4 : 1) && peak <= (half ? 12 : 3), label+" mean "+mean+" peak "+peak);
    }
  }
  compare("layer-red","layer-green");
  compare("layer-sprite","layer-sprite-ui");
  compare("layer-shadow","layer-shadow-one");
});
fixture("vfx", /vfx checks passed/, () => {
  const image=(state:string,view:string)=>picture("vfx-"+state+"-"+view);
  for(const state of ["still","move","gpu","updated","mesh","short","rain","copies","nonindexed","blend","range","points","line","dash"]) {
    equivalent("vfx-"+state+"-direct","vfx-"+state+"-camera");
    const a=image(state,"direct"),b=image(state,"mirror");
    if (state==="points") {
      // Two native one-pixel points, explicitly enlarged for the ray
      // query. Index 1 is outside drawRange and must stay black.
      for(const [x,channel] of [[160,0],[320,-1],[480,2]]) {
        for(const t of [a,b]) {
          const i=4*(184*t.width+x);
          for(let c=0;c<3;c++) assert.ok(c===channel ? t.data[i+c]>230 : t.data[i+c]<5,"point "+x);
        }
      }
      continue;
    }
    let signal=0,total=0,bad=0;
    for(let i=0;i<a.data.length;i+=4) {
      const delta=Math.max(...[0,1,2].map(c=>Math.abs(a.data[i+c]-b.data[i+c])));
      if (Math.max(a.data[i],a.data[i+1],a.data[i+2])>45) signal++;
      if (delta>24) bad++;
      total+=delta;
    }
    // A glossy mirror has a Fresnel response and some edge jitter.
    // A centered dot or a missing quadrant cannot pass this comparison.
    assert.ok(signal>15000 && bad<2000 && total/(a.width*a.height)<3.6,state+" "+signal+" "+bad+" "+total);
  }
  for (const [x,y] of [["still","move"],["gpu","updated"],["mesh","short"],["copies","nonindexed"],["line","dash"]]) {
    const a=image(x,"mirror"),b=image(y,"mirror");
    let changed=0;
    for(let i=0;i<a.data.length;i+=4) {
      if ([0,1,2].some(c=>Math.abs(a.data[i+c]-b.data[i+c])>35)) changed++;
    }
    assert.ok(changed>15000,"unchanged particle reflection "+x+" "+changed);
  }
});
fixture("vfx-soft", /soft particle checks passed/, () => {
  const blue=["far","middle","edge","contrast","hidden","short","large"].map(state=>{
    const image=picture("vfx-soft-"+state);
    const reds=image.data.filter((x,i)=>i%4===0 && x>200).length;
    assert.ok(state==="hidden" || state==="short" ? reds===0 : reds>8000,"random instances "+state);
    return image.data[4*(image.width*200+320)+2];
  });
  const [far,middle,edge,contrast,hidden,short,large]=blue;
  assert.ok(short===0 && Math.abs(large-middle)<10,"world-scale soft particle "+blue);
  // A fixed world-space offset can round back onto the same billboard
  // and blend it twice. The centre ray alone can miss that pattern.
  const nearSheet = picture("vfx-soft-middle");
  const farSheet = picture("vfx-soft-large");
  let peak = 0;
  for (let y = 170; y < 230; y++) for (let x = 290; x < 350; x++) {
    const i = 4*(nearSheet.width*y+x)+2;
    peak = Math.max(peak, Math.abs(nearSheet.data[i]-farSheet.data[i]));
  }
  assert.ok(peak < 10, "soft particle interior changed with scene scale: " + peak);
  assert.ok(far>230 && middle>155 && middle<210 && edge<35 && contrast>70 && contrast<125 && hidden===0,"depth fade "+blue);
});
fixture("vfx-volume", /volume graph checks passed/, () => {
  equivalent("vfx-volume-dark","vfx-volume-empty");
  equivalent("vfx-volume-unlit","vfx-volume-skip");
  equivalent("vfx-volume-behind","vfx-volume-behind-reversed");
  equivalent("vfx-volume-overlap","vfx-volume-overlap-reversed");
  equivalent("vfx-volume-dark","vfx-volume-blocked");
  equivalent("vfx-volume-lit","vfx-volume-clear-path");
  equivalent("vfx-volume-jitter","vfx-volume-lit");
  {
    const lit=picture("vfx-volume-lit");
    const cut=picture("vfx-volume-slice");
    const skip=picture("vfx-volume-skip");
    const dark=picture("vfx-volume-dark");
    const hot=4*(200*lit.width+480), cold=4*(200*lit.width+130)+2;
    const local=picture("vfx-volume-local");
    const shadow=picture("vfx-volume-shadow-path");
    const right=4*(200*lit.width+200)+2;
    assert.ok(lit.data[cold]-shadow.data[cold]>120 &&
      Math.abs(shadow.data[right]-lit.data[right])<=2 && shadow.data[hot]===lit.data[hot],
      "an edge-on caster must attenuate only the occluded volume samples");
    const [far,inside,near]=["behind","overlap","ahead"].map(s=>
      picture("vfx-volume-"+s).data[cold-2]);
    assert.ok(far+5<inside && inside+5<near,"incorrect attenuation between bounded volume graphs");
    assert.ok(Math.abs(local.data[cold]-lit.data[cold])<4 && local.data[hot]===lit.data[hot],
      "lightsNode selects a point light outside the scene");
    // A point light still contributes a primary specular highlight without the volume.
    assert.ok(lit.data[cold]>dark.data[cold]+100 && skip.data[cold]===dark.data[cold],
      "scatter lit / skipped / dark "+[lit.data[cold],skip.data[cold],dark.data[cold]]);
    assert.ok(lit.data[hot]>160 && skip.data[hot]===lit.data[hot],"independent volume emission");
    assert.ok(cut.data[hot]>20 && cut.data[hot]<lit.data[hot]/2);
  }
});
fixture("vfx-fields", /3D texture checks passed/, () => {
  equivalent("vfx-fields-green","vfx-fields-back");
  equivalent("vfx-fields-empty","vfx-fields-pending");
  equivalent("vfx-fields-green","vfx-fields-restore");
  {
    const rgb=(name:string,x:number,y=200)=>{
      const p=picture("vfx-fields-"+name);
      const start=4*(p.width*y+x);
      return [p.data[start],p.data[start+1],p.data[start+2]] as number[];
    };
    const r=rgb("green",160);
    assert.ok(r[0]>175 && r[0]<210 && r[1]+r[2]===0,"one half of the 3D field is occupied");
    assert.deepEqual(rgb("ready",160),r);
    const a=rgb("green",480), b=rgb("red",480);
    const swapped=rgb("swap",480);
    assert.ok(swapped[0]+swapped[1]===0 && swapped[2]>230,"texture3D uniform swap");
    assert.ok(a[0]===0 && a[1]>230 && b[0]>230 && b[1]===0 && a[2]===b[2],"3D storage updates");
    assert.ok(rgb("one",480,134)[2]-rgb("one",480,266)[2]>150,"volume Y gradient");
    assert.deepEqual(rgb("one",480),a);
    assert.deepEqual(rgb("one",160),[0,0,0]);
    assert.deepEqual(rgb("empty",480),[0,0,0]);
  }
});
fixture("unmarked-effects", /unmarked effect checks passed/, () => {
  // On the left a mirror, on the right a matte wall that only takes light from an effect if somebody asked for it.
  for (const kind of ["sprites", "points", "lines", "mesh", "copies", "volume"]) {
    split(`unmarked-${kind}-default`, `unmarked-${kind}-world`, false, true);
    split(`unmarked-${kind}-default`, `unmarked-${kind}-marked`, true, false);
  }
  for (const effects of ["marked", "world"]) for (const kind of ["marked", "excluded"]) split(`unmarked-${kind}-default`, `unmarked-${kind}-${effects}`, false, false);
  split("unmarked-many-default", "unmarked-many-marked", false, false);
  split("unmarked-many-default", "unmarked-many-world", true, true);
});
fixture("shared-effects", /shared effect checks passed/, () => {
  for (const step of ["first", "moved", "rested", "turned", "grown", "left", "faded", "quiet", "aside"]) {
    equivalent(`effects-shared-${step}`, `effects-apart-${step}`);
  }
});
fixture("single-sprites", /single sprite checks passed/, () => {
  for (const step of ["first", "moved", "fewer", "more", "turned", "quiet"]) {
    equivalent(`sprites-joined-${step}`, `sprites-alone-${step}`);
    // Rays add up the sprites with 32 bits. Drawn, each one is rounded into a frame buffer of 16, on some GPUs always down.
    equivalent(`sprites-joined-${step}`, `sprites-drawn-${step}`, 0.05, 2, edges);
  }
});
fixture("volume", /volume checks passed/, () => {
  for (const label of ["box","clipped","linear","exp","split","box-split"]) {
    equivalent("volume-"+label,"volume-reference");
  }
  for(const label of ["near","far","overlap","coincident"]) {
    const shot="volume-"+label;
    equivalent(shot,shot+"-reorder");
    equivalent(shot,shot+"-baked");
    equivalent(shot+"-camera",shot+"-camera-baked");
  }
  equivalent("volume-glass","volume-glass-baked");
  equivalent("volume-fog-glass","volume-fog-baked");
  equivalent("volume-glass-hidden","volume-empty");
  compare("volume-glass-alpha","volume-glass-hidden");
  compare("volume-mono","volume-dispersion");
  for (const [a,b] of [["volume-camera","volume-reference"],["volume-sphere-camera","volume-sphere"]]) {
    const x = picture(a), y = picture(b);
    // The camera path is outside the mirror's Fresnel response. A small
    // brightness difference and subpixel sphere rim shifts are expected.
    let err = 0;
    for (let i=0;i<x.data.length;i++) err += Math.abs(x.data[i]-y.data[i]);
    assert.ok(err < x.data.length*1.8,a+" camera vs reflected volume");
  }
});
fixture("light-volume", /light volume checks passed/);
fixture("volumetric-fog", /volumetric fog checks passed/);
