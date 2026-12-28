// What the console adds to node:wasi: console/ps3/aot/host.ts in ThreeRT.
export {}
declare module 'node:wasi' {
  export function frame(fn: (dt: number, buttons: number, lx: number, ly: number, rx: number, ry: number) => void): void
  export function submit(channel: number, data: ArrayBufferView, count: number): void
  export function receive(channel: number, into: ArrayBufferView): number
  export function load(name: string, into: ArrayBufferView): number
}
