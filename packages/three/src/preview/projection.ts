/** The view looks down +Z at yaw zero, +X at 90°, +Y at positive pitch.
 * Source rows start at the top. Both paths consume F, R, B, L, U, D in that order.
 * Project explicitly because flattened CSS transforms can expose a cube's back faces. */
type Frame = {
  width: number; height: number; x: number; y: number;
  sy: number; cy: number; sp: number; cp: number;
};
export type Projection = {
  load: (faces: HTMLImageElement[]) => void;
  draw: (frame: Frame) => void;
  dispose: () => void;
};

export function frame(width: number, height: number, focal: number, yaw: number, pitch: number, scale: number): Frame {
  const rad = Math.PI / 180;
  return {
    width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
    x: width / focal, y: height / focal,
    sy: Math.sin(yaw * rad), cy: Math.cos(yaw * rad), sp: Math.sin(pitch * rad), cp: Math.cos(pitch * rad)
  };
}

export function accelerated(canvas: HTMLCanvasElement): Projection | undefined {
  // Separate from the live WebGPU device. Render only on resize, input or a new selection.
  const gl = canvas.getContext("webgl2", { alpha: false, depth: false, antialias: false, powerPreference: "low-power" });
  if (!gl) return;
  const program = gl.createProgram();
  if (!program) return;
  function attach(kind: number, code: string) {
    const shader = gl!.createShader(kind);
    if (!shader) return;
    gl!.shaderSource(shader, "#version 300 es\n" + code);
    gl!.compileShader(shader);
    gl!.attachShader(program!, shader);
    gl!.deleteShader(shader);
  }
  attach(gl.VERTEX_SHADER, `
    out vec2 ndc;
    void main() {
      ndc = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
      gl_Position = vec4(ndc,0.,1.);
    }`);
  attach(gl.FRAGMENT_SHADER, `
    precision highp float;
    uniform samplerCube faces;
    uniform vec2 halfSize;
    uniform vec4 turn;
    in vec2 ndc;
    out vec4 color;
    void main() {
      vec2 p = ndc * halfSize;
      float z = turn.w - p.y * turn.z;
      vec3 dir = vec3(p.x * turn.y + z * turn.x, p.y * turn.w + turn.z, z * turn.y - p.x * turn.x);
      color = texture(faces, dir);
    }`);
  gl.linkProgram(program);
  let cube: WebGLTexture | null = null;
  const dispose = () => {
    gl.deleteTexture(cube);
    gl.deleteProgram(program);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    dispose();
    return;
  }
  gl.useProgram(program);
  const half = gl.getUniformLocation(program, "halfSize"), rotation = gl.getUniformLocation(program, "turn");
  const target = gl.TEXTURE_CUBE_MAP;
  const sides = [gl.TEXTURE_CUBE_MAP_POSITIVE_Z, gl.TEXTURE_CUBE_MAP_POSITIVE_X, gl.TEXTURE_CUBE_MAP_NEGATIVE_Z,
    gl.TEXTURE_CUBE_MAP_NEGATIVE_X, gl.TEXTURE_CUBE_MAP_POSITIVE_Y, gl.TEXTURE_CUBE_MAP_NEGATIVE_Y];
  return {
    load(images) {
      const next = gl.createTexture();
      if (!next) throw new Error("Still texture unavailable");
      try {
        gl.bindTexture(target, next);
        gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        images.forEach((image, i) => gl.texImage2D(sides[i], 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image));
        if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) throw new Error("Still texture upload failed");
      } catch (error) {
        gl.deleteTexture(next);
        gl.bindTexture(target, cube);
        throw error;
      }
      gl.deleteTexture(cube);
      cube = next;
    },
    draw(f) {
      gl.viewport(0, 0, f.width, f.height);
      gl.uniform2f(half, f.x / 2, f.y / 2);
      gl.uniform4f(rotation, f.sy, f.cy, f.sp, f.cp);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose
  };
}

/** Also allow turning in browsers with all 3D APIs disabled. Output pixels
 * are bounded separately from the source images. No work runs while idle. */
export function project(f: Frame, sides: Uint32Array[], size: number, dest: Uint32Array) {
  let at = 0;
  for (let j = 0; j < f.height; j++) {
    const v = (0.5 - (j + 0.5) / f.height) * f.y;
    const y = v * f.cp + f.sp, ay = Math.abs(y), d = f.cp - v * f.sp;
    for (let i = 0; i < f.width; i++) {
      const u = ((i + 0.5) / f.width - 0.5) * f.x;
      const x = u * f.cy + d * f.sy, z = d * f.cy - u * f.sy;
      const ax = Math.abs(x), az = Math.abs(z);
      let side: number, s: number, t: number, scale: number;
      if (az >= ax && az >= ay) {
        side = z >= 0 ? 0 : 2;
        s = z >= 0 ? x : -x;
        t = -y;
        scale = size / (2 * az);
      } else if (ax >= ay) {
        side = x >= 0 ? 1 : 3;
        s = x >= 0 ? -z : z;
        t = -y;
        scale = size / (2 * ax);
      } else {
        side = y >= 0 ? 4 : 5;
        s = x;
        t = y >= 0 ? z : -z;
        scale = size / (2 * ay);
      }
      const col = Math.min(size - 1, (s * scale + size / 2) | 0);
      const row = Math.min(size - 1, (t * scale + size / 2) | 0);
      dest[at++] = sides[side][row * size + col];
    }
  }
}
export function software(canvas: HTMLCanvasElement): Projection {
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Still unavailable");
  let sides: Uint32Array[] = [], size = 0, pixels: ImageData | undefined;
  return {
    load(images) {
      const scratch = document.createElement("canvas");
      const side = Math.min(1024, images[0].naturalWidth);
      scratch.width = scratch.height = side;
      const reader = scratch.getContext("2d", { willReadFrequently: true });
      if (!reader) throw new Error("Image sampling unavailable");
      try {
        sides = images.map(image => {
          reader.drawImage(image, 0, 0, side, side);
          return new Uint32Array(reader.getImageData(0, 0, side, side).data.buffer);
        });
        size = side;
      } finally {
        scratch.width = scratch.height = 0;
      }
    },
    draw(f) {
      if (!pixels || pixels.width !== f.width || pixels.height !== f.height) pixels = ctx.createImageData(f.width, f.height);
      project(f, sides, size, new Uint32Array(pixels.data.buffer));
      ctx.putImageData(pixels, 0, 0);
    },
    dispose() {
      sides = [];
      pixels = undefined;
    }
  };
}
