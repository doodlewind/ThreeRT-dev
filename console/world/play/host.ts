// What this library and a console's renderer say to each other: the channels of console/ps3/native/scene.h and voices.h.
export { frame, submit, receive, load as read, size, log } from 'node:wasi'
import { load as read, size } from 'node:wasi'

export const NAMES = 0, VIEW = 1, PARAMS = 2, NODES = 4, QUADS = 5, MODELS = 6, PIECES = 9, WINDOWS = 10, SOUND = 32, VOICES = 33, RECORDING = 34
export const MISSING = 2, TOLD = 3

/** A file beside the program, or null. */
export function file(name: string): ArrayBuffer | null {
  const bytes = size(name)
  if (bytes < 0) return null
  const data = new ArrayBuffer(bytes)
  read(name, new Uint8Array(data))
  return data
}
export function needed(name: string): ArrayBuffer {
  const data = file(name)
  if (!data) throw new Error('no ' + name)
  return data
}
/** Names as the renderer takes them. */
export const words = (list: string[]) => Uint8Array.from([...(list.join('\0') + '\0\0')].map((c) => c.charCodeAt(0)))
