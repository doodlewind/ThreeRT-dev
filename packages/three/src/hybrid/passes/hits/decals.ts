import { decalIn, hitIn, materialIn, materialOf } from "../../tables/materials/layout.ts";

const row = hitIn("row"), decal = decalIn("row"), props = materialIn("props");
// Reuse the hardware spatial index, geometry and material tables. Bit 8
// isolates projected surfaces from physical occluders. ForceNonOpaque lets
// us test depth, orientation and coverage before blending in render order.
// Keep the top four distinct layers even if traversal visits them out of order.
export const decalsWGSL = /* wgsl */ `
struct DecalLayer {
  base: vec4f, emission: vec3f, normal: vec3f, finish: vec4f,
  order: f32, slot: u32, group: u32, distance: f32,
}

fn projected(p: vec3f, ng: vec3f, view: vec3f, base: HitMaterial, depth: u32) -> HitMaterial {
  let reach = params.decalDepth;
  let prior = hitState();
  var q: ray_query;
  rayQueryInitialize(&q, scene, RayDesc(2u, 8u, 0.0, 2.0 * reach, p + ng * reach, -ng));
  var layers: array<DecalLayer,4>;
  var count = 0u;
  while (rayQueryProceed(&q)) {
    let c = rayQueryGetCandidateIntersection(&q);
    let slot = c.instance_custom_data;
    let resolved = resolveHit(slot, c.geometry_index, c.primitive_index);
    let group = resolved.group;
    let row = resolved.row;
    let distance = abs(reach - c.t);
    if (${decal.depth} >= 0.0 || distance > -${decal.depth}) { continue; }
    let side = floor(${decal.facing} * 0.5);
    if ((side == 0.0 && !c.front_face) || (side == 1.0 && c.front_face)) { continue; }
    let tri = surfaceTriangle(placeOf(${row.normals}), resolved.copyOffset + resolved.triangle);
    let normal = normalize((transpose(c.world_to_object) * unpack(tri.w)).xyz);
    if (abs(dot(normal,ng)) < ${decal.facing} - side*2.0) { continue; }
    let order = ${decal.order};
    var index = 0u;
    var duplicate = false;
    for (; index < count; index++) {
      let old = layers[index];
      if (old.slot == slot && old.group == group) { duplicate = true; break; }
      if (order > old.order || (order == old.order && (slot > old.slot ||
          (slot == old.slot && group > old.group)))) { break; }
    }
    if (index == 4u || (duplicate && layers[index].distance <= distance)) { continue; }
    rayFront = c.front_face;
    rayModel = c.object_to_world;
    rayInverse = c.world_to_object;
    let h = readSurface(resolved, c.barycentrics, p + ng * (reach-c.t), -view, depth);
    let props = ${materialOf("row")};
    let finish = decalSurface(h.input,h.row,props);
    let m = finish.value;
    let a = saturate(m.opacity * ${props.opacity} * h.input.custom.w *
      mapAt(${props.alphaMap}, h.uv, true).r);
    if (!finish.fx.keep || finish.fx.drop || a <= finish.fx.cut) { continue; }
    if (!duplicate) {
      count = min(4u, count+1u);
      for (var j = count-1u; j > index; j--) { layers[j] = layers[j-1u]; }
    }
    let lit = ${row.unlit} < 0.5;
    layers[index] = DecalLayer(vec4f(select(vec3f(0),m.base,lit),a),m.emissive,
      select(base.value.normal,m.normal,${props.normalMap} > 0.0),
      vec4f(m.roughness,m.metallic,select(0.0,m.specular,lit),finish.coat.x),order,slot,group,distance);
  }
  restoreHit(prior);
  var out = base;
  for (var j = count; j > 0u; j--) {
    let layer = layers[j-1u];
    let a = layer.base.w;
    out.value.base = mix(out.value.base, layer.base.xyz, a);
    out.value.emissive = mix(out.value.emissive, layer.emission, a);
    out.value.roughness = mix(out.value.roughness, layer.finish.x, a);
    out.value.metallic = mix(out.value.metallic, layer.finish.y, a);
    out.value.specular = mix(out.value.specular, layer.finish.z, a);
    out.value.normal = normalize(mix(out.value.normal, layer.normal, a));
    out.coat.x = mix(out.coat.x, layer.finish.w, a);
  }
  return out;
}
`;
