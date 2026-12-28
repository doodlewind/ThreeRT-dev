// What the walk asks of the renderer. tsn expands these bindings to calls of bridge.c: no engine and no system behind them.
declare function __tsn2_ed_ground(x: number, y: number): number
declare function __tsn2_ed_inside(x: number, y: number, radius: number): number
declare function __tsn2_ed_register(fn: (...args: number[]) => void): number
declare function __tsn2_ed_submit(row: Float32Array): number
export const elevation = (x: number, y: number) => __tsn2_ed_ground(x, y)
export const inside = (x: number, y: number, radius: number) => !!__tsn2_ed_inside(x, y, radius)
export const frame = (fn: (...args: number[]) => void) => __tsn2_ed_register(fn)
export const submit = (row: Float32Array) => __tsn2_ed_submit(row)
