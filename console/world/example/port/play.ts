// The game without its page: main.js does the same for a browser.
import { run, notice, stand, hang, under, turned, type Picture } from 'threert:world'
import { PerspectiveCamera } from 'three'
import { Roll } from '@game/roll.js'
import { follow } from '@game/camera.js'
import { way } from '@game/way.js'

const roll = new Roll(), v = roll.state, camera = new PerspectiveCamera(48, 16 / 9, 0.1, 8000), pad = navigator.getGamepads()[0]!
const high = 0.55, up = 0.6, back = -0.58, long = Math.hypot(high, up, back), light = { sun: [high / long, up / long, back / long], beam: [1.273, 1.108, 0.878] }
let paused = false, held = false, lap = 0
run({
  controls() {
    const start = pad.buttons[9]!.pressed
    if (start && !held) paused = !paused
    held = start
  },
  paused: () => paused,
  tick(dt) {
    const key = (a: number, b: number) => pad.buttons[b]!.value - pad.buttons[a]!.value
    roll.tick(dt, { go: key(6, 7), steer: pad.axes[0]! })
    if (v.lap !== lap) notice(`Lap ${(lap = v.lap) + 1}`)
  },
  picture(): Picture {
    const { x, h } = way(v.s), ball = turned(0, 0, 0, v.offset, 0.5, 0)
    stand('ball', 'body', ball)
    hang('ball', 'core', ball, turned(0, -v.turned, 0, 0, 0, 0))
    under(turned(0, 0, 0, v.offset, 0, 0))
    follow(camera, v)
    camera.position.x -= x
    camera.position.y -= h
    camera.updateMatrixWorld()
    return { station: { s: v.s, d: v.s, x, h }, camera, going: [0, 0, -v.speed], time: v.time, yaw: 0, view: 0, light }
  },
  seek(s) { v.s = s },
})
