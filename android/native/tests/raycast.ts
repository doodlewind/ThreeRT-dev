// Bundled into the real JSC test host by tests::native_mesh_matches_three.
import './center-tree.ts';
import './geometry.ts';
import {
  BackSide, BoxGeometry, BufferAttribute, BufferGeometry, DoubleSide, DynamicDrawUsage, FrontSide, InterleavedBuffer,
  InterleavedBufferAttribute, Mesh, MeshBasicMaterial,
  Matrix4, PlaneGeometry, Raycaster, Vector3
} from 'three';
import { installRaycast, raycastStats } from '../../runtime/raycast';

const g = globalThis as any;
// Keep the periodic diagnostic at its first sample even on a busy test host.
// The optional timing pass below uses Date.now() independently.
g.performance = {now: () => 0};
function check(value:unknown, reason:string) {
  if (!value) throw Error(reason);
}
const material = new MeshBasicMaterial({side:DoubleSide});
const grid = new PlaneGeometry(10, 10, 40, 40);
const wider = grid.clone();
const indices = new Uint32Array(wider.index!.array.length + 5);
indices.set(wider.index!.array, 4);
wider.setIndex(new BufferAttribute(indices.subarray(4, -1), 1));
const positions = new Float32Array(wider.attributes.position.array.length + 7);
positions.set(wider.attributes.position.array, 3);
wider.setAttribute('position', new BufferAttribute(positions.subarray(3, -4), 3));
const custom = new BoxGeometry(8, 8, 8, 8, 8, 8);
custom.groups.reverse();
custom.addGroup(6, 942, 2);
custom.setDrawRange(15, 2179);
const meshes = [
  new Mesh(grid, material), new Mesh(wider, material), new Mesh(grid.toNonIndexed(), material),
  new Mesh(custom, Array(6).fill(material)), new Mesh(custom.toNonIndexed(), Array(6).fill(material))
];
for (const ArrayType of [Int16Array, Uint16Array, Float32Array]) {
  const geometry = grid.clone();
  const p = grid.attributes.position;
  const data = new ArrayType(p.count * 5);
  const interleaved = new InterleavedBuffer(data, 5);
  const attribute = new InterleavedBufferAttribute(interleaved, 3, 1, ArrayType !== Float32Array);
  const shift = ArrayType === Uint16Array ? .5 : 0;
  for (let i = 0; i < p.count; i++) {
    const divisor = shift ? 10 : 5;
    attribute.setXYZ(i, p.getX(i) / divisor + shift, p.getY(i) / divisor + shift, 0);
  }
  if (ArrayType === Int16Array) data[1] = -32768;
  geometry.setAttribute('position', attribute);
  const mesh = new Mesh(geometry, material);
  mesh.scale.setScalar(shift ? 10 : 5);
  if (shift) mesh.position.set(-5, -5, 0);
  mesh.updateMatrixWorld();
  meshes.push(mesh);
}
meshes[1].scale.set(2.5, 0.8, 1.4);
meshes[1].rotation.y = 0.15;
meshes[1].updateMatrixWorld();
const posed = grid.clone();
posed.morphTargetsRelative = true;
const offsets = new Float32Array(posed.attributes.position.count * 3);
for (let i = 2; i < offsets.length; i += 3) offsets[i] = .125;
posed.morphAttributes.position = [new BufferAttribute(offsets, 3)];
const idle = new Mesh(posed, material), active = new Mesh(posed, material);
active.morphTargetInfluences![0] = .5;
meshes.push(idle);
const rays = [
  [0, 0, 10, 0, 0, -1], [0, 0, 0, 0, 0, -1], [2.5, 2.5, -2, 0, 0, 1],
  [5, 5, 5, -1, -1, -1], [4.975, -4.9, 8, 0, 0, -1], [0, 0, 1, 1, 0, 0],
  [5, -5, 12, 0, 0, -1], [-1, 1, 10, 0, 0, -1, 2, 8],
  [3, -2, -4, 0.23, 0.8, 0.3], [4, 4, 4, 1, 0, 0], [-6, -2, 1, 0, 0, -1]
];
function run(mesh:Mesh) {
  return rays.map(([x,y,z,dx,dy,dz,near=0,far=Infinity]) => {
    const r = new Raycaster(new Vector3(x,y,z), new Vector3(dx,dy,dz).normalize(), near, far);
    const hits = r.intersectObject(mesh, false);
    return JSON.stringify(hits.map(({object, ...rest}) => {
      check(object === mesh, 'hit points to a temporary mesh');
      return rest;
    }));
  });
}
const expected = meshes.map(run);
const moved = run(active);
active.morphTargetInfluences![0] = .03429355281207131;
const changed = run(active);
posed.morphTargetsRelative = false;
const absolute = run(active);
posed.morphTargetsRelative = true;
active.morphTargetInfluences![0] = .5;
const original = (Mesh.prototype as any)._computeIntersections;
installRaycast({Mesh}, {tune:'stock'});
check((Mesh.prototype as any)._computeIntersections === original, 'stock wrapper');
const options = {diagnostic:true,game:{revision:{}}};
installRaycast({Mesh}, options);
installRaycast({Mesh}, {diagnostic:true});
for (let i = 0; i < meshes.length; i++) {
  const actual = run(meshes[i]);
  actual.forEach((value, j) => check(value === expected[i][j], 'mismatch ' + i + ', ray ' + j + ' ' + value));
}
const before = raycastStats();
check(JSON.stringify(run(active)) === JSON.stringify(moved), 'active morph used stale geometry');
check(raycastStats().rays > before.rays && !raycastStats().reasons.moving, 'known pose burst did a JS walk');
const firstPose=raycastStats().builds;
const channel=posed.morphAttributes.position![0];
channel.getZ=channel.getZ.bind(channel);
check(JSON.stringify(run(active))===JSON.stringify(moved) && raycastStats().reasons.morph>0,
  'custom morph accessor was bypassed');
delete (channel as any).getZ;
check(JSON.stringify(run(idle)) === JSON.stringify(expected[meshes.length - 1]), 'shared pose changed');
active.morphTargetInfluences![0] = .03429355281207131;
check(JSON.stringify(run(active)) === JSON.stringify(changed), 'changed weight');
check(raycastStats().builds===firstPose,'intermediate morph rebuilt the tree');
posed.morphTargetsRelative = false;
check(JSON.stringify(run(active)) === JSON.stringify(absolute), 'absolute morph');
offsets[2] = .375;
run(active);
check(raycastStats().invalidated === 1, 'unversioned morph edit');
const priorBuilds = raycastStats().builds;
check(before.active === meshes.length && before.classes === 1 && before.rays > 50, JSON.stringify(before));
check(before.candidates < 0.01 * before.triangles && before.hits > 15, 'candidates ' + JSON.stringify(before));
grid.attributes.position.array[2] = -0.1;
run(meshes[0]);
check(raycastStats().invalidated === 2, 'unversioned position edits');
grid.attributes.position.needsUpdate = true;
run(meshes[0]);
check(raycastStats().builds === priorBuilds + 1, 'position version change');
grid.index!.array[0] += 1;
run(meshes[0]);
check(raycastStats().invalidated === 3, 'unversioned index edits');
grid.index!.needsUpdate = true;
run(meshes[0]);
check(raycastStats().builds === priorBuilds + 2, 'index version change');
meshes[5].geometry.attributes.position.array[1] = 0;
run(meshes[5]);
check(raycastStats().invalidated === 4, 'unversioned interleaved position edits');
meshes[5].geometry.attributes.position.needsUpdate = true;
run(meshes[5]);
check(raycastStats().builds === priorBuilds + 3, 'interleaved version change');

const raysBefore = raycastStats().rays;
(grid as any).boundsTree = {};
run(meshes[0]);
delete (grid as any).boundsTree;
grid.setDrawRange(1, 100);
run(meshes[0]);
grid.setDrawRange(0, Infinity);
grid.morphAttributes.position = [grid.attributes.position];
run(meshes[0]);
delete grid.morphAttributes.position;
meshes[0].getVertexPosition = meshes[0].getVertexPosition.bind(meshes[0]);
run(meshes[0]);
delete (meshes[0] as any).getVertexPosition;
const firstMesh = meshes[0] as any;
firstMesh.getVertexAttribute = firstMesh.getVertexAttribute.bind(firstMesh);
run(firstMesh);
delete firstMesh.getVertexAttribute;
(grid.attributes.position as BufferAttribute).setUsage(DynamicDrawUsage);
run(meshes[0]);
check(raycastStats().rays === raysBefore, 'unsupported geometry accelerated');
for (const mesh of meshes) mesh.geometry.dispose();
check(raycastStats().active === 0 && raycastStats().bytes === 0, 'dispose leaked a tree');

// A nested pick on the same object must not replace the outer compact index.
// Likewise a failed lookup must leave the view available for the next pick.
const nested = new Mesh(new PlaneGeometry(10, 10, 8, 8), material);
const outer = new Raycaster(new Vector3(1.7, .85, 10), new Vector3(0, 0, -1));
const inner = new Raycaster(new Vector3(-2.9, -3.25, 10), new Vector3(0, 0, -1));
function pick(caster:Raycaster) {
  const hits:any[] = [];
  (nested as any)._computeIntersections(caster,hits,caster.ray);
  return hits.map(hit => hit.faceIndex).join();
}
const expectedOuter = pick(outer), expectedInner = pick(inner);
check(expectedOuter && expectedInner && expectedOuter !== expectedInner, 'nested ray setup');
const attr = nested.geometry.index!;
const read = attr.getX;
let called = false;
attr.getX = function (i:number) {
  if (!called) {
    called = true;
    check(pick(inner) === expectedInner, 'nested faces');
  }
  return read.call(this,i);
};
check(pick(outer) === expectedOuter && called, 'outer faces');
attr.getX = () => { throw Error('lookup'); };
let threw = false;
try { pick(outer); } catch (e:any) { threw = e.message === 'lookup'; }
attr.getX = read;
check(threw && pick(inner) === expectedInner, 'post-throw faces');
nested.geometry.dispose();

// A stack of two-sided sheets exercises the detailed hit path without
// fetching a publisher scene. Compare every field, including normals,
// barycentrics, face indices, ordering, ties and world-space near/far cuts.
const richBefore = raycastStats();
const layers = 128;
for (const packed of [true, false]) {
  const g = new BufferGeometry();
  const positions = new Float32Array(layers * 9);
  const normals = new Int16Array(layers * 12);
  for (let i = 0; i < layers; i++) {
    const z = (i >> 1) / layers - .25;
    positions.set([-2,-2,z, 2,-2,z + i % 3 * .01, 0,2,z], i * 9);
    normals.set([0,-32768,0,29014, 0,15000,-21000,31001, 0,3024,14560,31890], i * 12);
  }
  g.setAttribute('position',new BufferAttribute(positions,3));
  if (packed) {
    g.setAttribute('normal',new InterleavedBufferAttribute(new InterleavedBuffer(normals,4),3,1,true));
    const index = new Uint16Array(layers * 3);
    for (let i=0;i<layers;i++) index.set([3*i,3*i+1+(i%2),3*i+2-(i%2)],3*i);
    g.setIndex(new BufferAttribute(index,1));
  } else {
    g.setAttribute('normal',new BufferAttribute(new Float32Array(layers * 9).fill(.375),3));
  }
  const mesh = new Mesh(g,new MeshBasicMaterial({side:DoubleSide}));
  function parity(x:number, sign:number, near=0, far=Infinity, axis=2) {
    const local = axis===0 ? new Vector3(sign,0,.6) :
      axis===1 ? new Vector3(0,sign,.7) : new Vector3(.02,.021,-sign);
    const o = new Vector3(x,.041,0).addScaledVector(local,-2).applyMatrix4(mesh.matrixWorld);
    const d = local.transformDirection(mesh.matrixWorld);
    const caster = new Raycaster(o,d,near,far);
    const ray = caster.ray.clone().applyMatrix4(new Matrix4().copy(mesh.matrixWorld).invert());
    const run = (fn:any) => {
      const out:any[] = [];
      fn.call(mesh,caster,out,ray);
      return JSON.stringify(out.map(({object,...hit}) => {
        check(object === mesh && hit.point instanceof Vector3 && hit.normal instanceof Vector3 &&
          hit.barycoord instanceof Vector3 && hit.face.normal instanceof Vector3, 'hit identities');
        return hit;
      }));
    };
    check(run(original) === run((mesh as any)._computeIntersections),'native hit data differs');
  }
  parity(.05,1);
  const before = raycastStats().resolvedRays;
  for (let i=0;i<12;i++) {
    if (i===4) {
      mesh.scale.set(-1.2,.6,1.4);
      mesh.rotation.set(.2,.33,.15);
      mesh.position.set(.05,-.12,1.4);
      mesh.updateMatrixWorld();
    }
    if (i===6) normals.fill(6511); // normal changes do not dirty the position BVH
    parity(.01*i, i%2 ? -1 : 1, i%3 ? 0 : 2.74, i%4 ? 2.85 : 0.2, i%3);
  }
  check(raycastStats().resolvedRays === before+12,'dense candidate path not exercised');
  mesh.material.side=FrontSide;
  parity(.1,1);
  mesh.material.side=BackSide;
  parity(.1,-1);
  mesh.material.side=DoubleSide;
  g.setDrawRange(3,90);
  parity(.1,1);
  g.setDrawRange(0,Infinity);
  g.setAttribute('uv',new BufferAttribute(new Float32Array(layers*6),2));
  parity(.1,1);
  g.deleteAttribute('uv');
  const normal = g.attributes.normal;
  g.morphAttributes.normal = [new BufferAttribute(new Float32Array(layers*9).fill(.25),3)];
  mesh.morphTargetInfluences = [.75];
  parity(.1,1);
  delete g.morphAttributes.normal;
  let reads=0;
  const read=normal.getX;
  normal.getX = function(i:number){ reads++; return read.call(this,i); };
  parity(.1,1);
  check(reads>layers && raycastStats().resolvedRays===before+12, 'custom readers and compatibility paths');
  g.dispose();
}
check(raycastStats().active===0 && raycastStats().resolvedFaces>richBefore.resolvedFaces,'dense tree leaked');

// Overlapping triangle boxes span z=0, yet most actual intersections are
// behind the origin. Compare native dense and sparse paths against the exact
// unwrapped Three.js method, including flipped winding, ties and distance limits.
const folded = new BufferGeometry();
const points = new Float32Array([-1,-1,-1, 1,-1,-1, 0,1,.25, 0,1,2]);
const folds = new Uint16Array(1024 * 3);
for (let i=0;i<1024;i++) folds.set([i%2, 1-i%2, i%7===0 ? 3 : 2], 3*i);
folded.setAttribute('position', new BufferAttribute(points,3));
folded.setIndex(new BufferAttribute(folds,1));
const layer = new Mesh(folded, new MeshBasicMaterial());
const denseBefore = raycastStats();
function layerPick(wrapped:boolean, x:number, z:number, near:number, far:number) {
  const r = new Raycaster(new Vector3(x,0,z), new Vector3(0,0,1), near, far);
  const hits:any[] = [];
  (wrapped ? (layer as any)._computeIntersections : original).call(layer,r,hits,r.ray);
  return JSON.stringify(hits.map(({object,...hit}) => {
    check(object === layer, 'dense mesh identity');
    return hit;
  }));
}
for (let i=0;i<20;i++) {
  layer.material.side = [FrontSide,BackSide,DoubleSide][i%3];
  const pick = (wrapped:boolean) => layerPick(wrapped,(i%5-2)*.15,i%4 ? 0 : .2,i%6 ? 0 : .5,i%8 ? 2 : .1);
  check(pick(true) === pick(false),'overlapping geometry '+i);
}
const denseAfter = raycastStats();
check(denseAfter.denseRays-denseBefore.denseRays === 18, 'dense traversal must periodically resample the tree');
check(denseAfter.candidates-denseBefore.candidates === 147*20, 'behind-origin candidate count');
// An unversioned edit must be observed even in the middle of a dense burst.
points[11] = -.1;
check(layerPick(true,0,0,0,2) === layerPick(false,0,0,0,2), 'changed dense input');
check(raycastStats().invalidated === denseAfter.invalidated+1, 'unversioned dense position edit');
folded.dispose();
check(raycastStats().bytes === 0, 'projection scratch leaked after disposal');

// Two large IDs must survive packing above the 32-bit integer range.
const wide = new PlaneGeometry(10, 10, 64, 64);
const pos = wide.attributes.position.array, idx = wide.index!.array;
const native = g.__native.mesh;
const id = native.build(pos,idx,3,0,0);
const args = [id,-4.921875,-4.921875,10,0,0,-1,pos,idx];
const wideFaces = native.query(...args);
const packed = native.queryCompact(...args);
check(wideFaces.length === 2 && packed > 2 ** 32 &&
  packed === wideFaces[0]+1 + (wideFaces[1]+1) * (1 << 20), 'large packed face IDs');
check(native.querySnapshot(...args.slice(0,7),Infinity)===packed,'unbounded snapshot');
check(native.querySnapshot(...args.slice(0,7),5)===0,'bounded snapshot');
args[1] = 11;
check(native.queryCompact(...args) === 0, 'compact miss');
native.release(id);
check(native.querySnapshot(...args.slice(0,7),Infinity)===null,'released snapshot');
wide.dispose();
check(raycastStats().active === 0 && raycastStats().bytes === 0, 'compact test leaked a tree');

// In a count-only probe the ordinary traversal still handles misses,
// layers, mirroring, ranges and overflow. A stale byte snapshot replays
// the slot through the original narrow phase without leaking the next one.
const countTargets=[0,-.5].map(z=>{
  const object=new Mesh(new PlaneGeometry(4,5,10,10),material);
  object.position.z=z;
  object.scale.set(-2,.95,1.7);
  object.rotation.y=.16;
  object.geometry.computeBoundingSphere();
  object.geometry.computeBoundingBox();
  object.updateMatrixWorld();
  return object;
});
const probe=new Raycaster();
const begin=()=>g.__threeRTCount(countTargets,probe,Mesh.prototype.raycast);
function series(group:boolean) {
  const end=group?begin():null;
  if(group)check(typeof end==='function'&&!begin(),'nested batch');
  let hits=0;
  for(let i=0;i<64;++i) {
    probe.set(new Vector3(i===0?10:(i%5-.85)/4,.031,3),new Vector3(0,0,-1));
    probe.near=i%3?0:3.25;
    probe.far=i%4?7:3.1;
    hits+=probe.intersectObjects(countTargets,false).length;
  }
  return hits+(end?end():0);
}
const baselineCount=series(false);
const initial=raycastStats().geometry.batchedRays;
check(baselineCount>0&&series(true)===baselineCount,'batched hit count');
check(raycastStats().geometry.batchedRays===initial+64,'expected two bounded batches');
const retries=raycastStats().geometry.replays;
countTargets[0].geometry.attributes.position.array[2]+=.03125;
check(series(true)===series(false)&&raycastStats().geometry.replays===retries+1,'edited batch');
countTargets[0].raycast=countTargets[0].raycast.bind(countTargets[0]);
check(!begin(),'custom raycast must not be deferred');
delete (countTargets[0] as any).raycast;
(countTargets[0].geometry as any).boundsTree={};
check(!begin(),'guest BVH must not be deferred');
delete (countTargets[0].geometry as any).boundsTree;
probe.intersectObjects=probe.intersectObjects.bind(probe);
check(!begin(),'custom traversal must not be deferred');
for(const object of countTargets)object.geometry.dispose();
check(raycastStats().active===0&&raycastStats().bytes===0,'batch disposal');
g.__androidPost(JSON.stringify(before));

// Optional steady-state timing in the same JavaScriptCore VM as the actual
// adapter. No device or wall-time assumptions in the correctness assertions.
if (g.__measureRays) {
  options.diagnostic = false;
  const results = [];
  const ray = new Raycaster(new Vector3(0, 0, 10), new Vector3(0, 0, -1));
  const hits:any[] = [];
  for (const geometry of [new PlaneGeometry(10,10,8,8), new PlaneGeometry(10,10,40,40),
                          new BoxGeometry(10,10,10,8,8,8)]) {
    const mesh = new Mesh(geometry, material);
    const samples = [];
    let total = 0;
    for (let j = 0; j < 6; j++) {
      const time = Date.now();
      for (let i = 0; i < 8192; i++) {
        ray.ray.origin.x = ((i * 7) % 987 - 480) / 97;
        ray.ray.origin.y = ((i * 13) % 937 - 457) / 101;
        hits.length = 0;
        ray.intersectObject(mesh, false, hits);
        total += hits.length;
      }
      if (j) samples.push(Date.now() - time);
    }
    results.push({triangles:geometry.index!.count / 3, rays:8192, total, samples});
    geometry.dispose();
  }
  g.__androidPost(JSON.stringify(results));
}

// Exercise a second registered Three class without touching the default
// unversioned tests above. Array identity can change even at version zero.
{
  class VersionedMesh extends Mesh {}
  (VersionedMesh.prototype as any)._computeIntersections=original;
  const snapshot=native.querySnapshot;
  let seen=0;
  native.querySnapshot=(...a:any[])=>{seen++;return snapshot(...a);};
  installRaycast({Mesh:VersionedMesh},{game:{quality:{geometry:{versionedQueries:true}}}});
  const surface=new PlaneGeometry(4,4,48,48);
  const p=surface.attributes.position;
  const object=new VersionedMesh(surface,material);
  const r=new Raycaster(new Vector3(.02,.01,10),new Vector3(0,0,-1));
  const hit=()=>r.intersectObject(object,false)[0]?.distance;
  check(hit()===10&&seen===1,'versioned ray');
  const buffer=p.array.slice();
  for(let i=2;i<buffer.length;i+=3)buffer[i]=-2;
  p.array=buffer;
  check(hit()===12,'replaced position buffer');
  const index=surface.index!, indices=index.array;
  index.array=new Uint16Array(indices.length);
  check(hit()===undefined,'replaced topology');
  index.array=indices;
  for(let i=2;i<buffer.length;i+=3)buffer[i]=1;
  p.needsUpdate=true;
  check(hit()===9,'versioned position edit');
  const delta=new BufferAttribute(new Float32Array(buffer.length),3);
  surface.morphAttributes.position=[delta];
  surface.morphTargetsRelative=true;
  object.morphTargetInfluences=[1];
  check(hit()===9,'versioned morph');
  delta.array=delta.array.slice();
  for(let i=2;i<buffer.length;i+=3)delta.array[i]=2;
  check(hit()===7,'replaced morph buffer');
  object.morphTargetInfluences[0]=.5;
  check(hit()===8,'changed weight');
  surface.dispose();
  native.querySnapshot=snapshot;
}
