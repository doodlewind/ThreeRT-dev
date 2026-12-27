// Work for all processors: jobs are numbered, and each thread takes the next one. `task` names a function in tasks.ts.
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

export const share = <A extends Float32Array | Uint32Array | Uint8Array>(a: A): SharedArrayBuffer => {
  const b = new SharedArrayBuffer(a.byteLength);
  new Uint8Array(b).set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
  return b;
};

/** How many threads to use. Something else may be running: some stay free. */
export let threads = Math.max(1, Number(process.env.THREERT_THREADS) || availableParallelism() - 2);

/** Runs jobs 0 to `count` of a task, and hands each result to `done`. `work` goes to every thread once: shared memory
 *  stays shared, all else is copied. */
export async function all<R>(task: string, work: unknown, count: number, done?: (job: number, result: R) => void, chunk = 1) {
  if (!count) return;
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(threads, Math.ceil(count / chunk)) }, () => new Promise<void>((finished, failed) => {
    const worker = new Worker(new URL("./tasks.ts", import.meta.url), { workerData: { task, work }, resourceLimits: { maxOldGenerationSizeMb: 12000 } });
    const more = () => {
      if (next >= count) { void worker.terminate().then(() => finished()); return; }
      const from = next;
      worker.postMessage([from, (next = Math.min(count, from + chunk))]);
    };
    worker.on("message", ([from, results]: [number, R[]]) => { if (done) results.forEach((r, i) => done(from + i, r)); more(); });
    worker.on("error", failed);
    more();
  })));
}
