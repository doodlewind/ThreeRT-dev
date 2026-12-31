import type { ContentStore } from "../../../packages/three/src/content-store.ts";
export type { ContentStatus, ContentStore } from "../../../packages/three/src/content-store.ts";

type Send = (operation: string, data: string | Uint8Array, expected: string,
  done: (error: string | null, result: any) => void) => void;

/** The owner page submits bounded jobs to the host's I/O executor. */
export function openContent(send: Send): ContentStore {
  function run<T>(op: string, data: string | Uint8Array, expected = "") {
    return new Promise<T>((resolve, reject) => {
      send(op, data, expected, (error, result) => error ? reject(new Error(error)) : resolve(result));
    });
  }
  const store: ContentStore = {
    status: async () => JSON.parse(await run<string>("status", "")),
    read: key => run("read", key),
    verify: async keys => JSON.parse(await run<string>("verify", JSON.stringify(keys))),
    put: (bytes, expected) => run("put", bytes, expected),
    commit: async next => run("commit", JSON.stringify(next))
  };
  return Object.freeze(store);
}
