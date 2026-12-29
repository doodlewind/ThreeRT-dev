// What stands in for `node:wasi` (console/ps3/aot/host.ts) in the engine of a game that runs apart from the player. Whoever has
// that engine gives it `still`, and calls `tick` for each picture: the seconds and the pad, as the player gets them. (`frame` is
// PocketJS's there, for the HUD.)
declare const still: {
  /** A file of the scene, if there is one. */
  read(name: string): ArrayBuffer | undefined
  submit(channel: number, bytes: Uint8Array): void
  /** What a channel has for the script. */
  receive(channel: number): ArrayBuffer | undefined
}
const bytes = (data: ArrayBufferView) => new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength)

export const size = (name: string): number => still.read(name)?.byteLength ?? -1
function copy(from: ArrayBuffer, into: ArrayBufferView): number {
  const to = bytes(into), n = Math.min(to.length, from.byteLength)
  to.set(new Uint8Array(from, 0, n))
  return n
}
export function load(name: string, into: ArrayBufferView): number {
  const file = still.read(name)
  return file ? copy(file, into) : -1
}
/** Those that `still` has, not a copy. */
export const file = (name: string): ArrayBuffer => still.read(name) ?? new ArrayBuffer(0)
export const submit = (channel: number, data: ArrayBufferView, _: number) => still.submit(channel, bytes(data))
export const frame = (fn: (...args: number[]) => void) => { Object.assign(globalThis, { tick: fn }) }
export function receive(channel: number, into: ArrayBufferView): number {
  const got = still.receive(channel)
  return got ? copy(got, into) : 0
}
export const log = (text: string) => console.log(text)
