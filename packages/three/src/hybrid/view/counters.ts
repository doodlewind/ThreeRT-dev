// Both diagnostics share one optional binding. This keeps a textured
// screen-first pass within eight storage buffers even with both enabled.
const reflections = ["rays", "screenHits", "hardwareHits", "reusedHits", "pathQueries", "transparentLayers",
  "transmissionCrossings", "reflectedSegments", "spectralRays", "attenuatedStops"] as const;
const samples = ["receivers", "cold", "shadowRays", "shadowLimit", "aoRays", "aoLimit", "diffuseRays",
  "diffuseLimit", "reflectionSamples", "reflectionLimit", "singleReflection", "fullReflection",
  "cacheHits", "cacheUpdates", "cacheMisses", "cacheCells", "reflectionBypasses"] as const;
const fields = [...reflections, ...samples] as const;
type Field = typeof fields[number];

/** Scheduled samples before the hemisphere test. For actual first-segment
 * queries, use ReflectionCounters. Limits include eligible receivers only. */
export type SamplingCounters = Record<typeof samples[number], number>;
/** The original hit counts describe the first segment per specular sample.
 * pathQueries includes every hardware traversal on specular paths, including
 * two extra spectral replays per dispersive path. Auxiliary shadows, AO and
 * diffuse rays are separate. All counters are opt-in and per frame. */
export type ReflectionCounters = Record<typeof reflections[number] | "hardwareQueries" | "shadedHits", number>;


export const counterWGSL =
  `@group(0) var<storage, read_write> rayCounts: array<atomic<u32>, ${fields.length}>;`;
export const record = (field: Field, value = "1u") => `atomicAdd(&rayCounts[${fields.indexOf(field)}], ${value});`;

export class RayProbe {
  private readonly device: GPUDevice;
  readonly buffer: GPUBuffer;
  readonly sampling: boolean;
  readonly reflections: boolean;

  constructor(device: GPUDevice, sampling: boolean, reflections: boolean) {
    this.device = device;
    this.sampling = sampling;
    this.reflections = reflections;
    this.buffer = device.createBuffer({ size: fields.length * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
  }

  // Copy just the requested range. The GPU is never read in the render loop.
  private async read<T extends Field>(names: readonly T[]) {
    const device = this.device, size = names.length * 4;
    const staging = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(this.buffer, fields.indexOf(names[0]) * 4, staging, 0, size);
      device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const values = new Uint32Array(staging.getMappedRange());
      const result = {} as Record<T, number>;
      names.forEach((key,i) => result[key] = values[i]);
      staging.unmap();
      return result;
    } finally {
      staging.destroy();
    }
  }

  async readSamples(): Promise<SamplingCounters | null> {
    return this.sampling ? this.read(samples) : null;
  }

  async readReflections(): Promise<ReflectionCounters | null> {
    if (!this.reflections) return null;
    const counts = await this.read(reflections);
    return { ...counts, hardwareQueries: counts.rays - counts.screenHits,
      shadedHits: counts.hardwareHits - counts.reusedHits };
  }
}
