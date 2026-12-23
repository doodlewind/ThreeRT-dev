import * as THREE from "three/webgpu";
import { Fn, float, ivec2, positionView, screenCoordinate, textureLoad, vec2, vec3, vec4 } from "three/tsl";

// The camera already sees the atmosphere's background in Three. Add the
// light scattered into its ray by local sources, up to the first surface.
export interface FogScattering {
  /** Single scattering albedo, from an absorbing medium (0) to a white one (1). */
  albedo: number;
  /** Henyey-Greenstein mean cosine. Positive favours looking into a light. */
  anisotropy?: number;
}

export const scatterBinding = 86;
export function writeScattering(scene: THREE.Scene, params: Float32Array, offset: number): boolean {
  const field = scene.userData.threeRTFogScattering as FogScattering | undefined;
  if (!(scene.fog instanceof THREE.FogExp2) || !field) return false;
  const {albedo, anisotropy = 0} = field;
  if (!Number.isFinite(albedo) || albedo<0 || albedo>1 ||
      !Number.isFinite(anisotropy) || Math.abs(anisotropy)>0.9) return false;
  // Exponential fog has no far plane, the fourth colour component is unused.
  params[offset+2] = anisotropy;
  params[offset+7] = albedo;
  return true;
}

export const scatterWGSL = /* wgsl */ `
@group(0) @binding(${scatterBinding}) var scattered: texture_storage_2d<rgba16float,write>;

// Sample in angle about the light. For inverse square sources, dt/r²
// becomes d(theta)/h. This concentrates the finite samples close to the
// source even when the emitter occupies a small part of the eye segment.
fn scatterSegment(eye: vec3f, ray: vec3f, limit: f32, lamp: ShadowLamp) -> vec3f {
  let radius = lamp.falloff.x;
  if (lamp.light.w < 0.5 || radius<=0.0 || all(lamp.energy.rgb<=vec3f(0))) { return vec3f(0); }
  let v = lamp.light.xyz-eye;
  let axis = dot(v,ray);
  let normal = v-ray*axis;
  let height2 = dot(normal,normal);
  if (height2 >= radius*radius) { return vec3f(0); }
  let chord = sqrt(radius*radius-height2);
  var near = max(0.0,axis-chord);
  var far = min(limit,axis+chord);
  if (far<=near) { return vec3f(0); }
  // In the eye-ray/light plane the spot cosine is A cos(theta)+B sin(theta).
  // Intersect that exact angular interval with the finite segment. Sampling
  // the full sphere would undersample narrow beams and cause visible bands.
  if (lamp.falloff.z >= 0.0) {
    let lateral = sqrt(height2);
    let b = -dot(ray,lamp.direction.xyz);
    if (lateral < 1e-5) {
      if (abs(b)<=lamp.falloff.z) { return vec3f(0); }
      if (b<0.0) { far=min(far,axis); } else { near=max(near,axis); }
    } else {
      let a = dot(normal,lamp.direction.xyz)/lateral;
      let peak = sqrt(a*a+b*b);
      if (peak<=lamp.falloff.z) { return vec3f(0); }
      let centre = atan2(b,a);
      let spread = acos(clamp(lamp.falloff.z/peak,0.0,1.0));
      let low = centre-spread;
      let high = centre+spread;
      // tan is monotone on the visible half-circle. Retain the sphere
      // bounds at the asymptotes, including head-on and glancing rays.
      if (low>=PI*0.5 || high<=-PI*0.5) { return vec3f(0); }
      if (low> -PI*0.5+1e-6) { near=max(near,axis+lateral*tan(low)); }
      if (high<PI*0.5-1e-6) { far=min(far,axis+lateral*tan(high)); }
    }
    if (far<=near) { return vec3f(0); }
  }
  let h = sqrt(height2 + max(1e-4,lamp.shape.x*lamp.shape.x));
  let a = atan2(near-axis,h);
  let step = (atan2(far-axis,h)-a)/6.0;
  let rho2 = params.fog.y*params.fog.y;
  let g = params.fog.z;
  var sum = vec3f(0);
  for (var i=0u; i<6u; i++) {
    let along = h*tan(a+step*(f32(i)+0.5));
    let t = clamp(axis+along,near,far);
    let toLight = v-ray*t;
    let d2 = max(dot(toLight,toLight),1e-8);
    let d = sqrt(d2);
    let incoming = toLight/d;
    var cone = 1.0;
    if (lamp.falloff.z > -1.0) {
      let cosTheta = dot(incoming,lamp.direction.xyz);
      if (cosTheta<=lamp.falloff.z) { continue; }
      cone = smoothstep(lamp.falloff.z,max(lamp.falloff.z+1e-6,lamp.falloff.w),cosTheta);
    }
    let x = d2/(radius*radius);
    let cutoff = saturate(1.0-x*x);
    let reach = max(d,lamp.shape.x);
    let radial = cutoff*cutoff * (h*h+along*along) / max(0.01,pow(reach,lamp.falloff.y));
    // d(1 - exp[-(rho*t)^2])/dt and Beer attenuation on the light leg.
    let volume = 2.0*rho2*t*exp(-rho2*(t*t+d2));
    let denom = max(0.01,1.0+g*g-2.0*g*dot(ray,incoming));
    let phase = (1.0-g*g)/(4.0*PI*denom*sqrt(denom));
    let weight = volume*phase*cone*radial*step/h;
    if (weight*max(max(lamp.energy.r,lamp.energy.g),lamp.energy.b) < 1e-6) { continue; }
    let through = lightVisibility(eye+t*ray,incoming,lampDistance(d,lamp.shape.x,vec2f(0)),u32(lamp.shape.y));
    sum += weight*mix(vec3f(1),through,lamp.energy.w);
  }
  return lamp.energy.rgb*sum;
}

fn cameraScattering(pixel: vec2i, size: vec2u, z: f32) -> vec4f {
  if (z>=1.0 || params.fog.y<=0.0 || params.fogColor.w<=0.0) { return vec4f(0); }
  let end = unproject(pixel,size,z).xyz;
  let start = select(unproject(pixel,size,0.0).xyz,params.eye.xyz,params.eye.w>0.5);
  let len = max(1e-6,length(end-start));
  let dir = (end-start)/len;
  var rgb = vec3f(0);
  for (var i=0u; i<u32(params.sampling.x); i++) {
    rgb += scatterSegment(start,dir,len,shadowLamp(i));
  }
  return min(vec4f(65504),vec4f(rgb*params.fogColor.w,len));
}
`;

// This contribution already lies on the eye ray. Add it after the BRDF,
// never to the radiance cache or the mirror radiance. Foreground depth
// gates prevent a bright beam behind a wall from crossing the silhouette.
export function fogResolve(target: THREE.StorageTexture, half: boolean, ortho: boolean) {
  return Fn(() => {
    const coord = screenCoordinate.xy.mul(half ? 0.5 : 1).sub(0.5).toVar();
    const range = (ortho ? positionView.z.negate() : positionView.length()).toVar();
    const sum = vec3(0).toVar();
    const mass = float(0).toVar();
    const first = coord.floor().toVar();
    const delta = coord.fract().toVar();
    for (let k=0;k<(half?4:1);k++) {
      const x=k&1, y=k>>1;
      const sample = textureLoad(target,ivec2(first.add(vec2(x,y)))).toVar();
      const planar = (x?delta.x:delta.x.oneMinus()).mul(y?delta.y:delta.y.oneMinus());
      const mismatch = range.sub(sample.a).abs().div(range.mul(0.055).add(0.05));
      const weight = planar.mul(mismatch.oneMinus().saturate()).toVar();
      sum.addAssign(sample.rgb.mul(weight));
      mass.addAssign(weight);
    }
    return sum.div(mass.max(0.08));
  })();
}

export function compositeFog(color: THREE.Node<"vec4">, light: THREE.Node<"vec3">, material: THREE.Material) {
  if (!material.depthTest || material.blending===THREE.AdditiveBlending ||
      material.userData.threeRTComposite || ("fog" in material && !material.fog)) return color;
  return vec4(color.rgb.add(light),color.a);
}
