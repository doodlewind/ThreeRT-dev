// The native broad phase removes clear misses. For dense, simple meshes
// it also computes hit records. Three retains traversal, sorting and all other
// intersection paths, including UVs, morphs and material groups.
import {installTransforms} from './transforms.ts';
import {installQueries, type geometryStats} from './geometry.ts';

const g = globalThis as any;
const installed = new WeakSet<object>();
const sphereInstalled = new WeakSet<object>();
const cache = new WeakMap<object, Entry>();
const poses = new WeakMap<object, Entry>();
const lastWeight = new WeakMap<object, number>();
type Entry = {id:number, raw:any, indices:any, target:any, position:any, index:any, pv:number, iv:number, views?:WeakMap<object, View>, dense:number,
  stride:number, offset:number, normalized:boolean, morph:any, mv?:number, weight:number, relative:number};
const counts = {classes:0, fallbacks:0, invalidated:0, hits:0};
const reasons: Record<string, number> = {};
let queryStats:typeof geometryStats | undefined;
let lastReport = -Infinity;

export function raycastStats() {
  return {...counts, reasons:{...reasons}, geometry:queryStats?.(), ...g.__native?.mesh?.stats?.()};
}

function report(boot:any) {
  if (!boot?.diagnostic || !g.__androidPost) return;
  const now = g.performance?.now?.() ?? Date.now();
  if (now - lastReport >= 1500) {
    lastReport = now;
    g.__androidPost(JSON.stringify({type:'diagnostic', raycast:raycastStats()}));
  }
}

// A draw interval in original vertex/index space becomes an interval in the
// ordered candidate list. Lower bounds preserve Three's partial final triangle.
function lowerBound(faces:ArrayLike<number>, offset:number) {
  let lo = 0, hi = faces.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (3 * faces[mid] < offset) lo = mid + 1;
    else hi = mid;
  }
  return 3 * lo;
}
function aligned(r:any) {
  return r && Number.isSafeInteger(r.start) && r.start >= 0 && r.start % 3 === 0 &&
    r.count >= 0 && (r.count === Infinity || Number.isSafeInteger(r.count));
}
function remap(faces:ArrayLike<number>, r:any) {
  const start = lowerBound(faces, r.start);
  return {start, count:lowerBound(faces, r.start + r.count) - start, materialIndex:r.materialIndex};
}

// Reuse the temporary mesh and geometry so repeated picks don't allocate
// prototypes or change Three's inline caches on every ray. Never overwrite a
// view in use by a nested pick. Views live only as long as their mesh and entry.
class View {
  readonly mesh:any;
  readonly index:any;
  faces:ArrayLike<number>|null = null;
  count = 0;
  constructor(source:any, index:any) {
    this.index = index;
    const geometry = Object.create(source.geometry, {index:{value:this}});
    this.mesh = Object.create(source, {geometry:{value:geometry}});
  }
  getX(i:number) {
    const j = this.faces![Math.floor(i / 3)] * 3 + i % 3;
    return this.index ? this.index.getX(j) : j;
  }
}

function standardReaders(a:any) {
  // Typed BufferAttribute subclasses inherit the base readers. Respect
  // subclasses and instances that supply their own accessors.
  const p = Object.getPrototypeOf(a);
  const base = p && (Object.hasOwn(p, 'getX') ? p : Object.getPrototypeOf(p));
  return base && typeof base.getX === 'function' && !Object.getPrototypeOf(base)?.getX &&
    a.getX === base.getX && a.getY === base.getY && a.getZ === base.getZ;
}

// ABI shared with mesh.rs::resolve. The first eight doubles carry the world
// ray origin, near/far and normal layout. The other 16 hold matrixWorld.
function hitLayout(out:Float64Array, mesh:any, caster:any, ray:any, position:any, index:any) {
  const {normal,uv,uv1} = mesh.geometry.attributes;
  const o = caster.ray?.origin, e = mesh.matrixWorld?.elements;
  if (mesh.material?.side !== 2 || uv || uv1 || !normal || normal.isFloat16BufferAttribute ||
      mesh.geometry.morphAttributes?.normal?.length ||
      normal.itemSize !== 3 || normal.count !== position.count || !o?.isVector3 ||
      o.constructor !== ray.origin.constructor || o.constructor !== mesh.position?.constructor ||
      Object.hasOwn(ray, 'intersectTriangle') || Object.hasOwn(o, 'distanceTo') ||
      !e || e.length !== 16 || typeof caster.near !== 'number' || typeof caster.far !== 'number' ||
      !standardReaders(position) || !standardReaders(normal) || index && !standardReaders(index)) return;
  const interleaved = normal.isInterleavedBufferAttribute;
  if (!interleaved && !normal.isBufferAttribute) return;
  const data = interleaved ? normal.data : normal;
  const stride = interleaved ? data.stride : 3;
  const offset = interleaved ? normal.offset : 0;
  const raw = data.array;
  if (!Number.isInteger(stride) || !Number.isInteger(offset) || offset < 0 || offset + 3 > stride ||
      stride > 256 || !(raw instanceof Float32Array || raw instanceof Int16Array || raw instanceof Uint16Array) ||
      raw.length !== normal.count * stride) return;
  out[0]=o.x; out[1]=o.y; out[2]=o.z; out[3]=caster.near; out[4]=caster.far;
  out[5]=stride; out[6]=offset; out[7]=normal.normalized ? 1 : 0;
  out.set(e, 8);
  return raw;
}

// Materialize fresh Three vectors in the caller's realm. Face order and the
// original mesh references are significant for sorted and nested raycasts.
function appendHits(data:Float64Array, object:any, index:any, hits:any[]) {
  const V = object.position.constructor, ids = index?.array;
  for (let i=0; i<data.length; i+=14) {
    const faceIndex = data[i], j = faceIndex * 3;
    hits.push({
      distance:data[i+1], point:new V(data[i+2],data[i+3],data[i+4]), object,
      normal:new V(data[i+5],data[i+6],data[i+7]),
      face:{a:ids ? ids[j] : j, b:ids ? ids[j+1] : j+1, c:ids ? ids[j+2] : j+2,
        normal:new V(data[i+8],data[i+9],data[i+10]), materialIndex:0},
      barycoord:new V(data[i+11],data[i+12],data[i+13]), faceIndex,
    });
  }
  counts.hits += data.length / 14;
}

function dispose(this:any) {
  for (const table of [cache, poses]) {
    const entry = table.get(this);
    if (entry?.id) g.__native.mesh.release(entry.id);
    table.delete(this);
  }
  lastWeight.delete(this);
  this.removeEventListener('dispose', dispose);
}

// The guest may have bundled another Three.js revision. Only this Mesh class
// is needed. Third-party raycast overrides and geometry.boundsTree take priority.
export function installRaycast(THREE:any, boot:any) {
  const proto = THREE?.Mesh?.prototype;
  installTransforms(proto, boot);
  const native = g.__native?.mesh;
  if (!proto || !native || installed.has(proto) || boot?.accelerateRays === false ||
      (boot?.tune === 'stock' && boot?.accelerateRays !== true)) return;
  const original = proto._computeIntersections;
  const query = native.queryCompact ?? native.query;
  const queryBounded = native.queryBounded;
  const versioned = !boot?.generic && boot?.game?.quality?.geometry?.versionedQueries===true;
  const snapshot = versioned && native.querySnapshot;
  if (typeof original !== 'function' || typeof proto.getVertexPosition !== 'function') return;
  if (typeof native.sphere === 'function') {
    let geoProto: any = THREE?.BufferGeometry?.prototype;
    if (!geoProto) {
      try { geoProto = Object.getPrototypeOf(new proto.constructor().geometry); } catch {}
    }
    const origSphere = geoProto?.computeBoundingSphere;
    if (geoProto && typeof origSphere === 'function' && !sphereInstalled.has(geoProto)) {
      sphereInstalled.add(geoProto);
      geoProto.computeBoundingSphere = function (this: any) {
        const pos = this.attributes?.position;
        if (!this.boundingSphere) return origSphere.call(this);
        if (pos?.isInterleavedBufferAttribute && queries?.bounds(this)) return;
        if (!this.morphAttributes?.position?.length && pos?.isBufferAttribute &&
            !pos.isInterleavedBufferAttribute && !pos.normalized && pos.itemSize === 3 &&
            pos.array instanceof Float32Array && pos.count > 0 && pos.count * 3 === pos.array.length &&
            standardReaders(pos)) {
          const s = native.sphere(pos.array);
          if (s) {
            this.boundingSphere.center.set(s[0], s[1], s[2]);
            this.boundingSphere.radius = s[3];
            return;
          }
        }
        return origSphere.call(this);
      };
    }
  }
  const onHits=(n:number)=>{counts.hits+=n;};
  const queries=boot?.tune!=='stock'?
    installQueries(native,original,onHits,versioned):undefined;
  const batch=queries?.batch;
  if (queries) queryStats=queries.stats;
  // Three reads positions and normals via getVertexAttribute (r188). Leave
  // custom accessors, morphed normals and a page's older Three to themselves.
  const getVertex = proto.getVertexPosition;
  const getAttribute = proto.getVertexAttribute;
  const layout = native.queryHits && getAttribute ? new Float64Array(24) : null;
  proto._computeIntersections = function (this:any, caster:any, hits:any[], ray:any) {
    const geometry = this.geometry;
    const position = geometry?.attributes?.position, index = geometry?.index;
    const range = geometry?.drawRange;
    const groups = Array.isArray(this.material) ? geometry?.groups : null;
    const elements = index?.count ?? position?.count;
    const fallback = (reason:string) => {
      counts.fallbacks++;
      reasons[reason] = (reasons[reason] || 0) + 1;
      report(boot);
      return original.call(this, caster, hits, ray);
    };
    if (!geometry?.isBufferGeometry || !ray?.origin || !ray.direction) return fallback('geometry');
    if (geometry.boundsTree) return fallback('boundsTree');
    if (this.isSkinnedMesh) return fallback('skinned');
    if (this.getVertexPosition !== getVertex || this.getVertexAttribute !== getAttribute) return fallback('custom');
    // Three skips each zero-weight target entirely. Recheck the influences on
    // every call since several meshes can share one geometry at different poses.
    const targets = geometry.morphAttributes?.position;
    let morph:any, weight = 0, relative = 0;
    if (targets?.length) {
      const weights = this.morphTargetInfluences;
      for (let i = 0; i < targets.length; ++i) {
        if (weights?.[i] === 0) continue;
        const target = targets[i];
        if (!native.morph || targets.length !== 1 || !Number.isFinite(weights?.[i]) ||
            !target?.isBufferAttribute || target.normalized || target.itemSize !== 3 ||
            target.count !== position?.count || target.usage !== 35044 ||
            !standardReaders(target) || !standardReaders(position) || (index && !standardReaders(index)) ||
            !(target.array instanceof Float32Array) || target.array.length !== 3 * target.count) {
          return fallback('morph');
        }
        weight = weights[i];
        // Defer a cold, single query unless the reviewed scene is known
        // to cast many rays per pose. Keep an existing tree warm as the
        // influence changes, avoiding a full JS walk for every new weight.
        if (!queries && !poses.has(geometry) && lastWeight.get(geometry) !== weight) {
          lastWeight.set(geometry, weight);
          return fallback('moving');
        }
        morph = target;
        relative = geometry.morphTargetsRelative ? 1 : 0;
      }
    }
    if (!(elements >= 96)) return fallback('small');
    if (elements % 3 !== 0 || !aligned(range) || (groups && !groups.every(aligned))) return fallback('range');
    const interleaved = !!position?.isInterleavedBufferAttribute;
    const data = interleaved ? position.data : position;
    const stride = interleaved ? data.stride : 3;
    const offset = interleaved ? position.offset : 0;
    const array = data?.array;
    if (!native.strided && (interleaved || !(array instanceof Float32Array))) return fallback('layout');
    if ((!position?.isBufferAttribute && !interleaved) || position.isFloat16BufferAttribute ||
        position.itemSize !== 3 || !Number.isInteger(stride) || !Number.isInteger(offset) ||
        stride < 3 || stride > 256 || offset < 0 || offset + 3 > stride ||
        !(array instanceof Float32Array || array instanceof Int16Array || array instanceof Uint16Array) ||
        array.length !== stride * position.count) return fallback('position');
    if (index && (!index.isBufferAttribute || index.isInterleavedBufferAttribute || index.normalized ||
          index.itemSize !== 1 || index.count !== index.array?.length ||
          !(index.array instanceof Uint16Array || index.array instanceof Uint32Array))) return fallback('index');
    if (data.usage !== 35044 || (index && index.usage !== 35044)) return fallback('dynamic');

    const table = morph ? poses : cache;
    let entry = table.get(geometry);
    if (entry?.id && morph && entry.morph===morph && entry.weight!==weight &&
        entry.relative===relative && native.pose?.(entry.id,weight)) entry.weight=weight;
    if (!entry || entry.position !== position || entry.pv !== data.version ||
        entry.raw !== array || entry.indices !== index?.array || entry.target !== morph?.array ||
        entry.morph !== morph || entry.weight !== weight || entry.relative !== relative || entry.mv !== morph?.version ||
        entry.stride !== stride || entry.offset !== offset || entry.normalized !== position.normalized ||
        entry.index !== index || entry.iv !== (index?.version ?? 0)) {
      if (entry?.id) native.release(entry.id);
      if (!entry) geometry.addEventListener('dispose', dispose);
      const normalized = position.normalized ? 1 : 0;
      const id = morph ? native.build(array,index?.array ?? null,stride,offset,normalized,morph.array,weight,relative)
        : native.build(array, index?.array ?? null, stride, offset, normalized);
      entry = {id, morph, weight, relative, mv:morph?.version, dense:0,
        raw:array, indices:index?.array, target:morph?.array,
        position, index, pv:data.version, iv:index?.version ?? 0, stride, offset, normalized:position.normalized};
      table.set(geometry, entry);
    }
    if (!entry.id) return fallback('noTree');
    if (batch?.active && !morph && !groups && range.start===0 && range.count===Infinity &&
        batch.add(this,caster,ray,entry)) return;
    const o = ray.origin, d = ray.direction;
    // One busy ray enables detailed queries for a short burst. Ordinary
    // one/two-face picks pay no normal-layout checks or extra native calls.
    const normals = entry.dense > 0 && layout && !morph && !groups &&
      range.start === 0 && range.count === Infinity && hitLayout(layout, this, caster, ray, position, index);
    let maxLocalT = Infinity;
    if (!normals && queryBounded && elements > 4096 && typeof caster?.far === 'number' &&
        Number.isFinite(caster.far) && caster.far >= 0) {
      const e = this.matrixWorld?.elements;
      if (e?.length === 16 && e[3] === 0 && e[7] === 0 && e[11] === 0 && e[15] === 1) {
        const a0 = e[0], a1 = e[1], a2 = e[2], a4 = e[4], a5 = e[5], a6 = e[6], a8 = e[8], a9 = e[9], a10 = e[10];
        const det = a0 * (a5 * a10 - a6 * a9) - a4 * (a1 * a10 - a2 * a9) + a8 * (a1 * a6 - a2 * a5);
        if (Number.isFinite(det) && Math.abs(det) > 1e-12) {
          const c0 = a5 * a10 - a6 * a9, c1 = a2 * a9 - a1 * a10, c2 = a1 * a6 - a2 * a5;
          const c3 = a6 * a8 - a4 * a10, c4 = a0 * a10 - a2 * a8, c5 = a2 * a4 - a0 * a6;
          const c6 = a4 * a9 - a5 * a8,  c7 = a1 * a8 - a0 * a9,  c8 = a0 * a5 - a1 * a4;
          const frob = Math.sqrt(c0*c0 + c1*c1 + c2*c2 + c3*c3 + c4*c4 + c5*c5 + c6*c6 + c7*c7 + c8*c8) / Math.abs(det);
          if (Number.isFinite(frob)) maxLocalT = caster.far * frob * 1.002 + 1e-4;
        }
      }
    }
    const result:Uint32Array|Float64Array|number|null = normals
      ? native.queryHits(entry.id,o.x,o.y,o.z,d.x,d.y,d.z,array,index?.array ?? null,layout,normals)
      : snapshot && Number.isSafeInteger(data.version) && (!index || Number.isSafeInteger(index.version)) &&
          (!morph || Number.isSafeInteger(morph.version))
      ? snapshot(entry.id,o.x,o.y,o.z,d.x,d.y,d.z,maxLocalT)
      : Number.isFinite(maxLocalT)
      ? (morph
          ? queryBounded(entry.id,o.x,o.y,o.z,d.x,d.y,d.z,maxLocalT,array,index?.array ?? null,morph.array,weight,relative)
          : queryBounded(entry.id,o.x,o.y,o.z,d.x,d.y,d.z,maxLocalT,array,index?.array ?? null))
      : morph
      ? query(entry.id,o.x,o.y,o.z,d.x,d.y,d.z,array,index?.array ?? null,morph.array,weight,relative)
      : query(entry.id,o.x,o.y,o.z,d.x,d.y,d.z,array,index?.array ?? null);
    if (result === null) {
      // An unversioned array edit invalidates the acceleration structure.
      native.release(entry.id);
      entry.id = 0;
      counts.invalidated++;
      return fallback('edited');
    }
    report(boot);
    if (entry.dense > 0) entry.dense--;
    if (result instanceof Float64Array) {
      entry.dense = 16;
      return appendHits(result, this, index, hits);
    }
    if (result === 0) return;
    // Native compact results hold up to two one-based 20-bit face IDs.
    const base = 1 << 20;
    const faces = typeof result !== 'number' ? result : result < base ? [result - 1]
      : [result % base - 1, Math.floor(result / base) - 1];
    if (!faces.length) return;
    if (layout && !morph && faces.length >= 8) entry.dense = 16;
    if (faces.length * 6 > elements) return fallback('dense');

    let view:View;
    if (!groups && range.start === 0 && range.count === Infinity) {
      const views = entry.views ??= new WeakMap();
      const previous = views.get(this);
      view = previous && !previous.faces ? previous : new View(this, index);
      if (!previous) views.set(this, view);
    } else {
      view = new View(this, index);
      Object.defineProperties(view.mesh.geometry, {
        drawRange:{value:remap(faces, range)},
        groups:{value:groups ? groups.map((group:any) => remap(faces, group)) : geometry.groups}
      });
    }
    view.faces = faces;
    view.count = faces.length * 3;
    const first = hits.length;
    try {
      original.call(view.mesh, caster, hits, ray);
    } finally {
      view.faces = null;
    }
    counts.hits += hits.length - first;
    for (let i = first; i < hits.length; i++) {
      hits[i].faceIndex = faces[hits[i].faceIndex];
      hits[i].object = this;
    }
  };
  installed.add(proto);
  counts.classes++;
}
