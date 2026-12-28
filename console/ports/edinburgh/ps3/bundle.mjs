// One module for tsn: ps3/game.ts with the shipped controller, forecast and
// routes. three.js is cut at its math; the renderer is the console's own.
//     node ps3/bundle.mjs OUT.js
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { rollup } from 'rollup'

const root = resolve(import.meta.dirname, '..')
const out = resolve(process.argv[2])
const slash = (p) => p.replaceAll('\\', '/')
const threeMath = slash(resolve(root, 'node_modules/three/src/math/MathUtils.js'))
const only = (id, pattern, what) => {
  const found = readFileSync(id, 'utf8').match(pattern)
  if (!found) throw Error(what + ' missing in ' + basename(id))
  return stripTypeScriptTypes(found[0])
}
const bundle = await rollup({
  input: resolve(import.meta.dirname, 'game.ts'),
  external: ['node:wasi'],
  treeshake: { moduleSideEffects: false },
  plugins: [
    {
      name: 'console',
      resolveId(id, importer) {
        if (id === 'three/webgpu') return 'console:math'
        if (id === 'three/tsl') return 'console:tsl'
        if (!importer || !id.startsWith('.')) return null
        return resolve(dirname(importer), id)
      },
      load(id) {
        if (id === 'console:math')
          return `
        import { lerp, smoothstep, clamp } from '${threeMath}'
        export const MathUtils = { lerp, smoothstep, clamp }
        // play.ts returns the pose it gives the camera. Nothing reads this one.
        export class PerspectiveCamera {
          constructor(fov, aspect) {
            this.fov = fov
            this.aspect = aspect
            this.rotation = { set() {} }
            this.position = { set() {} }
          }
          updateProjectionMatrix() {}
        }
        export class Vector3 {
          set(x, y, z) { this.x = x; this.y = y; this.z = z; return this }
          normalize() {
            const length = Math.hypot(this.x, this.y, this.z) || 1
            return this.set(this.x / length, this.y / length, this.z / length)
          }
        }`
        if (id === 'console:tsl') return 'export const equirectUV=0,mix=0,positionWorldDirection=0,smoothstep=0,texture=0,uniform=0'
        if (slash(id).endsWith('/walk/scene.ts')) return only(id, /^export const origin = \[.*?\]/m, 'Survey origin')
        if (slash(id).endsWith('/walk/vehicle.ts'))
          return only(id, /^const modelY = [\s\S]*?(?=^export type Vehicle )/m, 'Vehicle dimensions') + '\nexport const loadCars=0'
        if (id.endsWith('.ts')) return stripTypeScriptTypes(readFileSync(id, 'utf8'))
      },
    },
  ],
  onwarn(w, warn) {
    if (w.code === 'MISSING_EXPORT' && w.exporter === 'console:math') return
    warn(w)
  },
})
const { output: [result] } = await bundle.generate({ format: 'es', generatedCode: 'es2015' })
if (/^import (?!.*['"]node:wasi)/m.test(result.code)) throw Error('Unresolved imports')
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, result.code)
console.log('Bundled', result.code.length, 'bytes from', Object.keys(result.modules).map((p) => basename(p)).join(', '))
