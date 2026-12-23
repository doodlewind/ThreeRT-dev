// The tube: a Pixi filter that shows the game's 320 x 240 as a television does, at three texels a pixel: soft across,
// dark between the lines, a red, a green and a blue strip in each pixel, rounded at the corners.

import { Container, Filter, GlProgram, GpuProgram, RenderTexture, Sprite, type Renderer } from "pixi.js";
import { HEIGHT, WIDTH } from "./game.ts";

const gpu = `
struct GlobalFilterUniforms {
  uInputSize: vec4<f32>, uInputPixel: vec4<f32>, uInputClamp: vec4<f32>,
  uOutputFrame: vec4<f32>, uGlobalFrame: vec4<f32>, uOutputTexture: vec4<f32>,
};
struct CrtUniforms { uTime: f32, uPower: f32 };
@group(0) @binding(0) var<uniform> gfu: GlobalFilterUniforms;
@group(0) @binding(1) var uTexture: texture_2d<f32>;
@group(0) @binding(2) var uSampler: sampler;
@group(1) @binding(0) var<uniform> crt: CrtUniforms;

struct VSOutput { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32>, @location(1) at: vec2<f32> };

@vertex fn mainVertex(@location(0) aPosition: vec2<f32>) -> VSOutput {
  var p = aPosition * gfu.uOutputFrame.zw + gfu.uOutputFrame.xy;
  p.x = p.x * (2.0 / gfu.uOutputTexture.x) - 1.0;
  p.y = p.y * (2.0 * gfu.uOutputTexture.z / gfu.uOutputTexture.y) - gfu.uOutputTexture.z;
  return VSOutput(vec4(p, 0.0, 1.0), aPosition * (gfu.uOutputFrame.zw * gfu.uInputSize.zw), aPosition);
}

fn game(uv: vec2<f32>) -> vec3<f32> { return pow(textureSampleLevel(uTexture, uSampler, uv, 0.0).rgb, vec3(2.2)); }

@fragment fn mainFragment(@location(0) uv: vec2<f32>, @location(1) at: vec2<f32>) -> @location(0) vec4<f32> {
  let texel = gfu.uInputSize.zw;
  // Beams spread across the line: the red and blue guns a little apart.
  let step = vec2(texel.x * 1.6, 0.0);
  let mid = game(uv);
  let left = game(uv - step);
  let right = game(uv + step);
  var c = mid * 0.6 + (left + right) * 0.2;
  c.r = mix(c.r, left.r, 0.25);
  c.b = mix(c.b, right.b, 0.25);
  // The line, thicker where it is brighter.
  let row = fract(at.y * ${HEIGHT}.0) - 0.5;
  let level = max(c.r, max(c.g, c.b));
  c *= exp(-row * row * mix(9.0, 3.5, level)) * 1.25;
  // The strips.
  let strip = u32(floor(at.x * ${WIDTH * 3}.0)) % 3u;
  let mask = select(vec3(0.62), vec3(1.55), vec3(strip == 0u, strip == 1u, strip == 2u));
  c *= mask;
  // Hum: a pale band that rolls up the picture.
  c *= 1.0 + 0.05 * sin((at.y + crt.uTime * 0.13) * 6.283);
  let e = abs(at - 0.5) * 2.0;
  c *= 1.0 - 0.35 * pow(max(e.x, e.y), 6.0);
  let q = max(e - vec2(0.88, 0.84), vec2(0.0)) / vec2(0.12, 0.16);
  c *= smoothstep(1.02, 0.9, length(q)) * crt.uPower;
  return vec4(pow(c, vec3(1.0 / 2.2)), 1.0);
}
`;

// (Pixi asks a filter for both languages; this host draws with WebGPU.)
const vertex = `in vec2 aPosition; out vec2 vUv; uniform vec4 uInputSize; uniform vec4 uOutputFrame; uniform vec4 uOutputTexture;
void main() { vec2 p = aPosition * uOutputFrame.zw + uOutputFrame.xy; p.x = p.x * (2.0 / uOutputTexture.x) - 1.0;
p.y = p.y * (2.0 * uOutputTexture.z / uOutputTexture.y) - uOutputTexture.z; gl_Position = vec4(p, 0.0, 1.0); vUv = aPosition * (uOutputFrame.zw * uInputSize.zw); }`;
const fragment = "in vec2 vUv; out vec4 finalColor; uniform sampler2D uTexture; void main() { finalColor = texture(uTexture, vUv); }";

export class Tube {
  /** What the set shows: give it to a material. */
  readonly picture = RenderTexture.create({ width: WIDTH * 3, height: HEIGHT * 3, resolution: 1, scaleMode: "linear", autoGenerateMipmaps: true });
  private readonly signal = RenderTexture.create({ width: WIDTH, height: HEIGHT, resolution: 1, scaleMode: "nearest" });
  private readonly glass = new Container();
  private readonly filter = new Filter({
    gpuProgram: GpuProgram.from({ vertex: { source: gpu, entryPoint: "mainVertex" }, fragment: { source: gpu, entryPoint: "mainFragment" }, name: "crt" }),
    glProgram: GlProgram.from({ vertex, fragment, name: "crt" }),
    resources: { crt: { uTime: { value: 0, type: "f32" }, uPower: { value: 1, type: "f32" } } },
    resolution: 1,
  });

  constructor() {
    const sprite = new Sprite(this.signal);
    sprite.setSize(WIDTH * 3, HEIGHT * 3);
    this.glass.addChild(sprite);
    this.glass.filters = [this.filter];
  }

  /** `game` as it is now, on the tube; `power` 0 is off. */
  draw(renderer: Renderer, game: Container, time: number, power = 1): void {
    const { uniforms } = (this.filter.resources as { crt: { uniforms: { uTime: number; uPower: number } } }).crt;
    uniforms.uTime = time;
    uniforms.uPower = power;
    renderer.render({ container: game, target: this.signal, clearColor: 0x000000 });
    renderer.render({ container: this.glass, target: this.picture, clearColor: 0x000000 });
    this.picture.source.updateMipmaps();
  }
}
