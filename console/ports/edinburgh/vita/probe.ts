import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { json } from './assets.ts'
import { checkWindow, device, summary, type Window } from './device.ts'
const { capture, dir: base, id, status, stage, manual } = await device()
const dir = join(base, 'views-' + Date.now())
const measurements: Window[] = []
const views = (Bun.argv[2] || '1,2,3,4,5,6,7,8,9,10,11,12').split(',').map(Number)
const budget = Bun.argv[3] ? Number(Bun.argv[3]) : undefined
const detail = Bun.argv[4] ? Number(Bun.argv[4]) : undefined
if (views.some((v) => !Number.isInteger(v) || v < 1 || v > 12) || new Set(views).size !== views.length)
  throw Error('Choose unique views from 1 to 12')
mkdirSync(dir, { recursive: true })
console.log(dir)

async function test(view: number) {
  const name = 'view-' + view
  const tag = name + '-' + Date.now()
  const staged = await stage({ view, budget, detail, seconds: 60, tag })
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    await Bun.sleep(120)
    const s = status()
    if (s.engine.tag !== tag || !s.engine.window) continue
    const w: Window = s.engine.window
    checkWindow(w, staged.frame + 1)
    if (s.engine.pose.view !== view) throw Error('Camera changed')
    measurements.push(w)
    console.log(
      [
        name,
        s.engine.batch.triangles,
        s.engine.batch.calls,
        'fps',
        w.fps.toFixed(2),
        'flips',
        w.flips,
        'max work us',
        w.workMaxUs,
        'slow',
        w.over2,
      ].join(' '),
    )
    writeFileSync(join(dir, name + '.json'), json(s))
    await capture(join(dir, name + '.png'), w.frame)
    return
  }
  throw Error('test timed out')
}
try {
  for (const v of views) await test(v)
} finally {
  await manual()
}
const result = summary(id, measurements)
writeFileSync(join(dir, 'summary.json'), json(result))
console.log(JSON.stringify(result))
if (!result.passed) process.exitCode = 1
