// Exercise the actual walk step on the connected Vita. Only status reads during a window.
import { join } from 'node:path'
import { mkdirSync, appendFileSync, writeFileSync } from 'node:fs'
import { json } from './assets.ts'
import { checkWindow, device, summary, type Window } from './device.ts'
const { id, dir: base, stage, status, manual } = await device()
const dir = join(base, 'drive-' + Date.now())
mkdirSync(dir, { recursive: true })

const boost = 512,
  triangle = 4096,
  cross = 16384,
  square = 32768
const normal = [
  ['east', 1, boost, [0.42, -1, 0, 0], 3, 15],
  ['west', 4, boost, [-0.43, -1, 0, 0], 3, 15],
  ['square', 1, 0, [0, 0, -0.75, 0.02], 2, 12],
  ['collision', 7, square | boost, [0, -1, -0.17, 0], 2, 12],
  ['ascend', 2, triangle | cross, [0, -0.45, 0.08, 0.235], 1, 5],
  ['fly', 0, 0, [0, 0, -0.57, 0], 2, 12],
  ['skyline', 5, triangle | cross | boost, [0, -0.1, 0, 0.24], 1, 5],
  ['hover', 0, 0, [0, 0, 0.47, 0], 2, 12],
  ['arcade', 7, boost, [0, -0.33, 0.58, 0], 2, 10],
] as const
const boundaries = [
  ['sweep', 1, 0, [0, 0, 0.43, 0.09], 3, 15],
  ['paving', 2, boost, [0, -1, 0.26, 0.085], 3, 15],
  ['sky', 6, 0, [0, 0, -0.53, -0.24], 1, 6],
  ['high', 3, triangle | cross | boost, [0, 0, 0, 0.13], 2, 9],
  ['distant', 0, 0, [0, 0, 0.65, 0], 2, 12],
  ['fringe', 5, boost, [0, 1, -0.013, 0], 3, 16],
  ['outside', 0, 0, [0, 0, -0.67, 0], 2, 12],
  ['outer-map', 0, 1, [0, 0, 0.35, 0], 2, 11],
  ['cross-town', 1, boost, [0.38, 1, 0, 0], 4, 20],
  ['panorama', 0, 1, [0, 0, -0.36, 0.018], 3, 15],
] as const
// Walk back from Mercat Cross and look along the longest sight lines while
// the map is up. Finish at the centre of the square with a fast turn.
const plaza = [
  ['approach', 1, boost, [0.6, 0.8, 0, 0], 1, 2.47],
  ['look', 0, 0, [0, 0, -0.009, 0.006], 2, 10],
  ['map', 0, 1, [0, 0, 0.38, 0], 2, 10],
  ['return', 0, 8, [0, 0, 0.15, 0], 1, 6],
] as const
const endurance = [['stress', 1, square | boost, [0.38, -1, -0.058, 0], 45, 220]] as const
const cases = [...normal, ...boundaries, ...plaza, ...endurance]
const suites: Record<string, readonly (typeof cases)[number][]> = {
  normal,
  boundaries,
  plaza,
  stress: endurance,
  all: cases,
}
const selected = Bun.argv[2] ?? 'normal'
const active = Object.hasOwn(suites, selected)
  ? suites[selected]!
  : selected.split(',').map((label) => {
      const test = cases.find(([key]) => label === key)
      if (!test) throw Error('Unknown test ' + label)
      return test
    })
const budget = Bun.argv[3] ? Number(Bun.argv[3]) : undefined
console.log(dir)
const measurements: Window[] = []
try {
  for (const [label, view, buttons, axes, windows, seconds] of active) {
    const tag = label + '-' + Date.now()
    // SELECT toggles on release. Start the three map trials with it
    // open so even the first measured refresh pays for the whole HUD.
    // controls.ts separately verifies the actual press and release.
    const help = buttons === 1
    const command = { tag, view, buttons: help ? 0 : buttons, help, axes, seconds, budget }
    writeFileSync(join(dir, label + '.json'), json(command))
    const staged = await stage(command)
    const deadline = Date.now() + windows * 11000 + 15000
    let count = 0,
      previous = 0,
      last = 0
    while (Date.now() < deadline) {
      await Bun.sleep(95)
      const s = status()
      if (s.engine.tag !== tag || s.frame === last) continue
      last = s.frame
      appendFileSync(join(dir, 'status.jsonl'), JSON.stringify(s) + '\n')
      const w: Window | null = s.engine.window
      if (!w || w.frame === previous) continue
      checkWindow(w, previous || staged.frame + 1)
      previous = w.frame
      measurements.push(w)
      const e = s.engine
      if (e.pose.map !== help || !e.walk.classic) throw Error('Unexpected view in ' + label)
      console.log(
        [
          label,
          w.frame,
          w.fps.toFixed(2),
          w.flips,
          'slow',
          w.over2,
          'max',
          w.max,
          'workMaxUs',
          w.workMaxUs,
          'calls',
          e.batch.calls,
          e.batch.mirrorCalls,
          'pos',
          e.pose.eye.map(Math.round).join(','),
          'cell',
          e.batch.cell,
        ].join(' '),
      )
      appendFileSync(join(dir, 'windows.jsonl'), JSON.stringify({ label, ...s }) + '\n')
      if (++count === windows) break
    }
    if (count !== windows) throw Error('timeout ' + label)
  }
} finally {
  await manual()
}
const result = summary(id, measurements)
writeFileSync(join(dir, 'summary.json'), json(result))
console.log(JSON.stringify(result))
if (!result.passed) process.exitCode = 1
