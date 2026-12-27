import { strict as assert } from "node:assert";

export type Frame = {
  i: number;
  full: number;
  refits: number;
  reused: number;
  quality: number;
  top: string;
  changed: number;
  triangles: number;
  vertices: number;
  poseBytes: number;
};

export function verifyRefit(scenario:string,samples:Frame[],mode:string,n:number) {
  const frame=(i:number)=>samples.find(s=>s.i===i)!;
  const update=mode!=="build",top=mode==="all"?"update":"build";
  assert.equal(samples[0].refits,0);
  assert.equal(samples[0].top,"build");
  for(const f of samples) {
    // Every tree has its turn after 16 updates, and the actors share the frames.
    assert.ok(f.quality<=f.full && f.quality<=(update && f.i>15?Math.ceil(n/16):0));
  }
  if(scenario!=="events") {
    for(const f of samples.slice(1)) {
      assert.equal(f.full+f.refits,n);
      assert.equal(f.changed,n);
      assert.equal(f.refits,update?n-f.quality:0);
      assert.equal(f.top,top);
      assert.ok(f.poseBytes && f.vertices);
    }
    return;
  }
  // (Without the builds that take turns.)
  const refits=(i:number)=>frame(i).refits+frame(i).quality,full=(i:number)=>frame(i).full-frame(i).quality;
  assert.equal(full(16),update?n-1:n);
  assert.equal(frame(16).top,"build");
  for(const i of [22,25]) {
    const f=frame(i);
    assert.equal(f.full+f.refits,n-1);
    assert.equal(refits(i),update?n-1:0);
    assert.equal(f.changed,n-1);
  }
  for(const i of [33,35]) {
    const f=frame(i);
    assert.equal(f.full+f.refits+f.poseBytes+f.vertices,0);
    assert.equal(f.changed,1);
    assert.equal(f.top,top);
  }
  for(const i of [30,37]) {
    const f=frame(i);
    assert.equal(f.full+f.refits+f.changed+f.poseBytes+f.vertices,0);
    assert.equal(f.top,"skip");
  }
  for(const i of [38,46,53,59,63,67,70,75]) {
    assert.equal(refits(i),update?n:0);
    assert.equal(frame(i).top,top);
  }
  for(const i of [54,55,56,60,62,64,66])assert.equal(frame(i).top,"build");
  for(const i of [58,60,62])assert.equal(full(i),n);
  for(const i of [64,66])assert.equal(full(i),update?Math.ceil(n/3):n);
}
