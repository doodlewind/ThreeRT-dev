// `globalThis.__engine` over `__native.path` (`threert-path` -> `LiveCore`): the calls the path-traced renderers make
// (`@threert/three/path`, `@threert/pixi`).

export interface NativePathBridge {
  info(): { hwrt?: boolean; adapter?: string; backend?: string; tier?: string };
  readAsset(relPath: string): ArrayBuffer | null;
  geometry(
    id: number,
    p: Float32Array,
    n: Float32Array,
    uv: Float32Array,
    idx: Uint32Array,
    groups?: Uint32Array | null,
    colors?: Float32Array | null,
  ): void;
  texture(id: number, descJson: string, data?: Uint8Array | null): void;
  bitmapTexture(id: number, descJson: string, bitmapId: number): void;
  writeStream(name: string, width: number, height: number, data?: Uint8Array | null, bitmapId?: number): boolean;
  shader(name: string, code: string, helpers: string): void;
  volumeFunction(name: string, code: string, helpers: string): void;
  particleFunction(name: string, code: string, helpers: string): void;
  particleData(id: number, rows: number, data: Float32Array): void;
  material(id: number, descJson: string): void;
  object(id: number, descJson: string): void;
  transform(id: number, trs: Float32Array): void;
  matrix(id: number, elements: Float32Array): void;
  instances(
    id: number,
    count: number,
    matrices: Float32Array | null,
    colors: Float32Array | null,
    customData: Float32Array | null,
  ): void;
  visible(id: number, visible: boolean): void;
  power(id: number, power: number): void;
  customData(id: number, v0: number, v1: number, v2: number, v3: number): void;
  light(id: number, descJson: string): void;
  camera(id: number, descJson: string): void;
  remove(id: number): void;
  environment(descJson: string): void;
  settings(descJson: string): void;
  setRendering(reqJson: string): void;
  renderingStatus(): string;
  renderFrame(width: number, height: number, dt: number): string;
  pick(u: number, v: number): string | null;
}

/** The engine calls on `N`: descriptions go as JSON, arrays as they are. */
export function createPathEngine(N: NativePathBridge) {
  const toJson = (d: unknown) => JSON.stringify(d ?? null);
  return {
    readAsset: (path: string) => {
      const buf = N.readAsset(path);
      if (!buf) throw new Error(`readAsset: ${path} not found`);
      return buf;
    },
    geometry: (
      id: number,
      p: Float32Array,
      n: Float32Array,
      uv: Float32Array,
      idx: Uint32Array,
      groups?: Uint32Array | null,
      colors?: Float32Array | null,
    ) => N.geometry(id, p, n, uv, idx, groups ?? null, colors ?? null),
    texture: (id: number, desc: unknown, data: Uint8Array | null) => N.texture(id, toJson(desc), data ?? null),
    bitmapTexture: (id: number, desc: unknown, bitmapId: number) => N.bitmapTexture(id, toJson(desc), bitmapId),
    writeStream: (name: string, width: number, height: number, data: Uint8Array | null, bitmapId?: number) =>
      N.writeStream(name, width, height, data ?? null, bitmapId),
    shader: (name: string, code: string, helpers: string) => N.shader(name, code, helpers),
    volumeFunction: (name: string, code: string, helpers: string) => N.volumeFunction(name, code, helpers),
    particleFunction: (name: string, code: string, helpers: string) => N.particleFunction(name, code, helpers),
    particleData: (id: number, rows: number, data: Float32Array) => N.particleData(id, rows, data),
    material: (id: number, desc: unknown) => N.material(id, toJson(desc)),
    object: (id: number, desc: unknown) => N.object(id, toJson(desc)),
    transform: (id: number, trs: Float32Array) => N.transform(id, trs),
    matrix: (id: number, elements: Float32Array) => N.matrix(id, elements),
    instances: (
      id: number,
      count: number,
      m: Float32Array | null,
      c: Float32Array | null,
      d: Float32Array | null,
    ) => N.instances(id, count, m ?? null, c ?? null, d ?? null),
    visible: (id: number, vis: boolean) => N.visible(id, vis),
    power: (id: number, p: number) => N.power(id, p),
    customData: (id: number, v: [number, number, number, number]) => N.customData(id, v[0], v[1], v[2], v[3]),
    light: (id: number, desc: unknown) => N.light(id, toJson(desc)),
    camera: (id: number, desc: unknown) => N.camera(id, toJson(desc)),
    remove: (id: number) => N.remove(id),
    environment: (desc: unknown) => N.environment(toJson(desc)),
    settings: (desc: unknown) => N.settings(toJson(desc)),
    setRendering: (json: string) => N.setRendering(json),
    renderingStatus: () => N.renderingStatus(),
    renderFrame: (width: number, height: number, dt: number) => N.renderFrame(width, height, dt),
    pick: (u: number, v: number) => N.pick(u, v),
  };
}
