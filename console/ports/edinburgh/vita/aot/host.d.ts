// What wasi.ts puts in place of node:wasi.
export {}
declare module 'node:wasi' {
  export function elevation(x: number, y: number): number
  export function inside(x: number, y: number, radius: number): boolean
  export function frame(fn: (dt: number, buttons: number, lx: number, ly: number, rx: number, ry: number, stop: number) => void): void
  export function submit(row: Float32Array): void
}
