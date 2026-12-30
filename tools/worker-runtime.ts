// The runtime of a worker (runtime/js/worker-scope.ts) as one script, for the runtime of a page to bring along
// (runtime/js/worker.ts): what esbuild is to define in it.
import { build } from "esbuild";
import { join } from "node:path";

export async function workerRuntime(): Promise<Record<string, string>> {
  const { outputFiles } = await build({
    entryPoints: [join(import.meta.dirname, "../runtime/js/worker-scope.ts")], bundle: true, format: "iife", platform: "neutral",
    target: "es2019", minify: true, legalComments: "none", write: false, logLevel: "warning",
  });
  return { __THREERT_WORKER_RUNTIME__: JSON.stringify(outputFiles[0].text) };
}
