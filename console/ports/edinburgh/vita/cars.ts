// Review both cars from a camera that follows them: bun vita/cars.ts [views|pace]
// "views" saves pictures by day, in the rain and at night with the lamps on.
// "pace" times the same cameras in traffic, without reading pixels back.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { json } from './assets.ts'
import { checkWindow, device, summary, type Window } from './device.ts'

const { capture, dir: base, id, status, stage, manual } = await device()
const mode = Bun.argv[2] || 'views'
const dir = join(base, 'cars-' + mode + '-' + Date.now())
mkdirSync(dir, { recursive: true })
console.log(dir)

const R = 512, triangle = 4096, circle = 8192, square = 32768, start = 8
async function put(label: string, command: Record<string, unknown>, settle: number) {
  const tag = label + '-' + Date.now()
  const receipt = await stage({ seconds: 0.24, tag, ...command })
  const finish = Date.now() + 1000 * settle + 12000
  while (Date.now() < finish) {
    await Bun.sleep(60)
    const s = status()
    if (s.engine.tag === tag && s.engine.inputSeconds >= 0.24 + settle) return { s, tag, receipt }
  }
  throw Error('Timed out at ' + label)
}
async function shot(name: string, view: Record<string, unknown>, settle = 0.5) {
  const { s } = await put(name, view, settle)
  await capture(join(dir, name + '.png'), s.frame)
  writeFileSync(join(dir, name + '.json'), json(s))
  console.log(name, s.engine.batch.triangles, 'car', s.engine.walk.cab.map((v: number) => v.toFixed(2)).join(' '))
}
const red = 17, white = 18
try {
  if (mode === 'views') {
    await put('day', { stop: 6 }, 0.3)
    await shot('red-front', { portrait: red, orbit: 0.55 })
    await shot('red-side', { portrait: red, orbit: 1.45, range: 5.2 })
    await shot('red-back', { portrait: red, orbit: 2.7 })
    await shot('white-front', { portrait: white, orbit: -0.6 })
    await shot('white-back', { portrait: white, orbit: -2.6, range: 5.4 })
    await shot('red-middle', { portrait: red, orbit: 0.6, range: 13 })
    await shot('red-distant', { portrait: red, orbit: 0.6, range: 24 })
    await put('call', { stop: 6, buttons: R | circle }, 0.2)
    await shot('called', {}, 1.4)
    await put('night', { stop: 7, buttons: triangle }, 0.3)
    await put('call-night', { buttons: R | circle }, 0.3)
    await shot('night-red-front', { portrait: red, orbit: 0.4, range: 7.5 })
    await shot('night-red-back', { portrait: red, orbit: 2.8 })
    await shot('night-white-front', { portrait: white, orbit: -0.45, range: 7.5 })
    await shot('night-street', {}, 0.8)
  } else {
    const windows: Window[] = []
    const cases: [string, Record<string, unknown>][] = [
      ['red-near', { portrait: red, orbit: 0.55, range: 4.2 }],
      ['red-behind', { portrait: red, orbit: 2.8, range: 8 }],
      ['white-near', { portrait: white, orbit: -0.6, range: 4.2 }],
      ['white-side', { portrait: white, orbit: -1.5, range: 7 }],
      ['called', { stop: 6, buttons: R | circle }],
    ]
    for (const night of [false, true]) {
      await put('conditions', { stop: 6, buttons: night ? triangle : square }, 0.4)
      for (const [name, view] of cases) {
        const { tag, receipt } = await put((night ? 'night-' : 'wet-') + name, view, 0)
        let last = 0
        const from = windows.length, end = Date.now() + 11000
        while (Date.now() < end) {
          await Bun.sleep(80)
          const s = status(), w: Window | undefined = s.engine.window
          if (s.engine.tag !== tag || !w || w.frame === last) continue
          if (!last) checkWindow(w, receipt.frame + 1)
          last = w.frame
          windows.push(w)
        }
        const own = windows.slice(from)
        console.log(tag, own.map((w) => `${w.fps.toFixed(1)}/${w.over2}/${w.workMaxUs}`).join(' '))
      }
    }
    const result = summary(id, windows)
    writeFileSync(join(dir, 'summary.json'), json(result))
    console.log(JSON.stringify(result))
    if (!result.passed) process.exitCode = 1
  }
} finally {
  await manual()
}
