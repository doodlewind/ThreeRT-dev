// The numbers of a file that a script reads: console/ps3/aot/host.ts has files.
import * as host from 'node:wasi'

/** They come a few at a time. */
export function reader(name: string) {
  const all = new Float32Array(Math.max(0, host.size(name)) >> 2)
  if (all.length) host.load(name, all)
  let read = 0
  return (n: number) => all.subarray(read, (read += n))
}
