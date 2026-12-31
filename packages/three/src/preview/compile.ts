// Keep this local to one WebGPU renderer and only for the hidden discovery
// frame. Three's public compileAsync does not discover every pass of a drawing
// pipeline. Its backend already supports collecting parallel pipeline promises.
type Draw = { pipeline: object; material?: { isMeshStandardNodeMaterial?: boolean } };
type GPU = {
  createRenderPipeline(object: Draw, promises: Promise<unknown>[] | null): void;
  draw(object: Draw, info: unknown): void;
  get(pipeline: object): { pipeline?: unknown; error?: boolean };
};

/** Discover expensive material variants behind the loading cover. A real frame
 * must be submitted after this promise resolves. Never modify the device or its
 * prototypes. Unknown backends take the regular synchronous path. */
export async function preparePipelines(
  backend: unknown, discover: () => void, progress: (done: number, total: number) => void, signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const gpu = backend as GPU;
  if (!gpu?.createRenderPipeline || !gpu.draw || !gpu.get) { discover(); return; }
  const create = gpu.createRenderPipeline, draw = gpu.draw;
  const jobs = new Map<object, Promise<unknown>[]>();
  const restore = (key: "createRenderPipeline" | "draw", before: PropertyDescriptor | undefined) => {
    if (before) Object.defineProperty(gpu, key, before);
    else Reflect.deleteProperty(gpu, key);
  };
  const own = (k: string) => Object.getOwnPropertyDescriptor(gpu, k);
  const c = own("createRenderPipeline"), d = own("draw");
  let completed = 0;
  try {
    gpu.createRenderPipeline = (object, pending) => {
      if (pending !== null || !object.material?.isMeshStandardNodeMaterial) return create.call(gpu, object, pending);
      const work: Promise<unknown>[] = [];
      try { create.call(gpu, object, work); }
      finally {
        // The discovery draw itself may throw after submitting asynchronous
        // work. Observe every rejection, including duplicate pipeline requests.
        for (const job of work) job.catch(() => {});
        if (work.length) jobs.set(object.pipeline, [...(jobs.get(object.pipeline) ?? []), ...work]);
      }
    };
    gpu.draw = (object, info) => {
      if (!jobs.has(object.pipeline)) draw.call(gpu, object, info);
    };
    discover();
  } finally {
    restore("draw", d);
    restore("createRenderPipeline", c);
  }
  signal?.throwIfAborted();
  if (!jobs.size) return;
  progress(0, jobs.size);
  await Promise.all(Array.from(jobs, async ([pipeline, done]) => {
    await Promise.all(done);
    signal?.throwIfAborted();
    const data = gpu.get(pipeline);
    if (data.error || !data.pipeline) throw new Error("Failed to compile a preview material");
    progress(++completed, jobs.size);
  }));
}
