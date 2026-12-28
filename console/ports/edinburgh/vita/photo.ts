// Photograph a moment that somebody wrote: bun vita/photo.ts frame.json out.png
// The file names what is to differ from the walk's first frame, in the words of its state (walk/simulation.ts), and any
// other test control: { "state": { "camera": { "x": -30 }, "weather": { "hour": 20 } } }.
// Sky and lamps are those of its own hour and weather.
import { readFileSync } from 'node:fs'
import { row, layout } from '../../../state/layout.ts'
import start from '../state.ts'
import { lightLamps } from '../walk/lamps.ts'
import { paintSky } from '../walk/sky.ts'
import { checkWindow, device, type Window } from './device.ts'

const [source, target] = Bun.argv.slice(2)
if (!source || !target) throw Error('Usage: bun vita/photo.ts frame.json out.png')
type Tree = { [name: string]: unknown }
/** Only names that the state has: a slip of the pen is an error. */
function change(into: Tree, by: Tree, at: string) {
  for (const [name, value] of Object.entries(by)) {
    if (!(name in into)) throw Error(`${at} has no ${name}`)
    if (value && typeof value === 'object') change(into[name] as Tree, value as Tree, `${at}.${name}`)
    else into[name] = value
  }
}
const { capture, status, stage, manual } = await device()
try {
  const tag = 'photo-' + Date.now()
  const { state, ...control } = JSON.parse(readFileSync(source, 'utf8')) as { state?: Tree }
  if (state) {
    change(start, state, 'state')
    paintSky(start.sky, start.weather)
    lightLamps(start.lamps, start.weather)
    if (state['sky']) change(start.sky, state['sky'] as Tree, 'sky')
  }
  const receipt = await stage({ ...control, ...(state && { row: [...row(layout(start), start)] }), tag })
  // Two whole windows: the detail controller settles in the first.
  let window: Window | undefined
  const seen = new Set<number>(), finish = Date.now() + 25000
  while (seen.size < 2) {
    if (Date.now() > finish) throw Error('Timed out')
    await Bun.sleep(60)
    const { engine } = status()
    if (engine.tag !== tag || !engine.window) continue
    if (!seen.size) checkWindow(engine.window, receipt.frame + 1)
    seen.add(engine.window.frame)
    window = engine.window
  }
  const s = status()
  await capture(target, s.frame)
  const { fps, p50, p95, max, over2, workMaxUs } = window!
  console.log(JSON.stringify({ target, fps, p50, p95, max, over2, workMaxUs, pose: s.engine.pose, batch: s.engine.batch }))
} finally {
  await manual()
}
