// tsn expands these bindings to synchronous host calls. No JS VM or system WASI.
declare function __tsn2_ed_ground(x: number, y: number): number
declare function __tsn2_ed_inside(x: number, y: number, radius: number): number
declare function __tsn2_ed_register(fn: (...args: number[]) => void): number
declare function __tsn2_ed_emit(state: Float32Array, light: Float32Array): number
export const vita = {
  elevation: (x: number, y: number) => __tsn2_ed_ground(x, y),
  inside: (x: number, y: number, radius: number) => !!__tsn2_ed_inside(x, y, radius),
  register: (fn: (...args: number[]) => void) => __tsn2_ed_register(fn),
  emit: (state: Float32Array, light: Float32Array) => __tsn2_ed_emit(state, light),
}
