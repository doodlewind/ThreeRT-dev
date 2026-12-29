// Places as three rows of four, for what moves: turned about y, then x, then z ('YXZ' in three.js), and then moved.
export type Matrix = Float64Array
export function turned(yaw: number, pitch: number, roll: number, x: number, y: number, z: number): Matrix {
  const a = Math.cos(pitch), b = Math.sin(pitch), c = Math.cos(yaw), d = Math.sin(yaw), e = Math.cos(roll), f = Math.sin(roll)
  return Float64Array.of(c * e + d * b * f, d * b * e - c * f, a * d, x, a * f, a * e, -b, y, c * b * f - d * e, d * f + c * b * e, a * c, z)
}
export function times(p: Matrix, q: Matrix): Matrix {
  const m = new Float64Array(12)
  for (let i = 0; i < 3; i++) for (let j = 0; j < 4; j++)
    m[i * 4 + j] = p[i * 4]! * q[j]! + p[i * 4 + 1]! * q[4 + j]! + p[i * 4 + 2]! * q[8 + j]! + (j === 3 ? p[i * 4 + 3]! : 0)
  return m
}
export const scaled = (x: number, y: number, z: number): Matrix => Float64Array.of(x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0)
export const spun = (angle: number): Matrix => turned(0, 0, angle, 0, 0, 0)
export const point = (m: Matrix, x: number, y: number, z: number): [number, number, number] =>
  [m[0]! * x + m[1]! * y + m[2]! * z + m[3]!, m[4]! * x + m[5]! * y + m[6]! * z + m[7]!, m[8]! * x + m[9]! * y + m[10]! * z + m[11]!]
/** Of a Matrix4's `elements`, which go by columns. */
export const rows = (e: ArrayLike<number>): Matrix => Float64Array.of(e[0]!, e[4]!, e[8]!, e[12]!, e[1]!, e[5]!, e[9]!, e[13]!, e[2]!, e[6]!, e[10]!, e[14]!)
