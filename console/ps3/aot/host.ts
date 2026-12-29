// The console host, as an app sees it. An app imports this module; the bundler
// keeps it external and tsn binds each call to aot.c.
//
// Files are read into typed arrays the app allocates. Multi-byte elements are
// in the machine's order: the cook writes big-endian files for this console.
declare function __tsn2_host_frame(fn: (...args: number[]) => void): void
declare function __tsn2_host_submit(channel: number, data: ArrayBufferView, count: number): void
declare function __tsn2_host_receive(channel: number, into: ArrayBufferView): number
declare function __tsn2_host_load(name: string, into: ArrayBufferView): number
declare function __tsn2_host_size(name: string): number
declare function __tsn2_host_file(name: string): ArrayBuffer
declare function __tsn2_host_log(text: string): void

/** Calls `fn` once per frame with the numbers the host collects. */
export const frame = (fn: (...args: number[]) => void) => __tsn2_host_frame(fn)
/** Copies `count` records of `data` to a renderer channel for this frame. */
export const submit = (channel: number, data: ArrayBufferView, count: number) => __tsn2_host_submit(channel, data, count)
/** Fills `into` with what a renderer channel has for the app. Returns the bytes written. */
export const receive = (channel: number, into: ArrayBufferView): number => __tsn2_host_receive(channel, into)
/** Bytes in a file beside the app, or -1. */
export const size = (name: string): number => __tsn2_host_size(name)
/** Reads a file into `into`. Returns the bytes read. */
export const load = (name: string, into: ArrayBufferView): number => __tsn2_host_load(name, into)
/** The bytes of a file, or none without one. For what an app has for good and reads here and there: where a device can, they are
 *  the pages of the file, which come as somebody looks and go when memory is short. */
export const file = (name: string): ArrayBuffer => __tsn2_host_file(name)
export const log = (text: string) => __tsn2_host_log(text)
