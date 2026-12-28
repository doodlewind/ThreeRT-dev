// Photograph a frame that somebody wrote: bun vita/photo.ts frame.json out.png
// The file holds a `packet` laid out as in aot/game.ts, and any other test control.
// Light that it leaves out is that of its own hour and weather.
import { readFileSync } from 'node:fs'
import { daylight } from './aot/light.ts'
import { checkWindow, device, type Window } from './device.ts'

const [source, target] = Bun.argv.slice(2)
if (!source || !target) throw Error('Usage: bun vita/photo.ts frame.json out.png')
const { capture, status, stage, manual } = await device()
try {
  const tag = 'photo-' + Date.now()
  const control = JSON.parse(readFileSync(source, 'utf8'))
  if (control.packet?.length === 146)
    control.packet.push(...daylight()(control.packet[16], control.packet[17], control.packet[19]))
  const receipt = await stage({ ...control, tag })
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
