// The game without its page: its own simulation, director, camera, controls and sound, and what is to be seen of them.
// game.js does the same for a browser.
import { run, notice, cut, waits, canvas, type Picture } from 'threert:world'
import { PerspectiveCamera } from 'three'
import { Drive } from '@game/drive.js'
import { Visits } from '@game/encounters/visits.js'
import { foley } from '@game/encounters/foley.js'
import { Director, lenses } from '@game/director.js'
import { frame as roadFrame, mod, chapters, chapterAt, LENGTH } from '@game/route.js'
import { frameCar } from '@game/lens.js'
import { input } from '@game/input.js'
import { Sound } from '@game/audio.js'
import { place } from './bodies.ts'
import { light } from './light.ts'

const drive = new Drive(305), director = new Director(1), v = drive.state as any
v.cockpit = false
// The bird on the rack comes only to an open car that stands still, and this one stays closed.
v.visits = new Visits(v.s, true, (kind?: string) => kind !== 'kea')
const camera = new PerspectiveCamera(36, 16 / 9, 0.059, 40000)
const sound = new Sound((title: string) => notice(title)), noises = foley(sound)
let paused = false

function seek(s: number) {
  cut()
  noises.stop()
  drive.seek(mod(Math.max(0, s), LENGTH))
  director.reset()
  notice(chapters[chapterAt(v.s)]!.name)
}
function chapter(step: number) {
  seek(chapters[mod(chapterAt(mod(v.s, LENGTH)) + step, chapters.length)]!.start)
}
// `action` of game.js, but for what belongs to a page or an open roof.
const controls = input(canvas, (key: string) => {
  switch (key) {
    case 'Space': case 'KeyP': paused = !paused; break
    case 'KeyR': drive.pilot(); notice(v.cruise ? 'Scenic Cruise' : 'Manual driving'); break
    case 'KeyQ': case 'KeyE':
      if (!paused && !drive.shift(key === 'KeyQ' ? -1 : 1) && v.shift === 1 && key === 'KeyQ' && v.gear > 1) notice('Slow down before downshifting')
      break
    case 'KeyC': {
      director.set(director.next(v))
      const label = lenses[director.mode]!
      notice(director.active(v) === director.mode ? label : label + ' on cruise')
      break
    }
    case 'KeyB': if (!paused && v.visits.honk(v)) noises.update(v); break
    case 'KeyL': if (!paused) v.visits.flash(v); break
    case 'BracketLeft': chapter(-1); break
    case 'BracketRight': chapter(1); break
    default: return false
  }
  return true
}, undefined, director.look)
let sample = controls.read(), silent = false

run({
  start() { sound.listen(); sound.open() },
  controls() { sample = controls.read() },
  paused: () => paused,
  tick(dt) {
    drive.tick(dt, sample)
    // Later laps have another line, and only the first one's road was baked: here every lap is the first. Where one ends the
    // road is the same in all, and nobody is met there.
    if (v.s >= LENGTH) {
      v.s -= LENGTH
      v.visits.reset(v.s)
    }
  },
  picture(dt): Picture {
    const r = roadFrame(v.s), { shot } = director.frame(v, dt, camera.aspect)
    place(v, r, dt)
    v.origin = v.s
    frameCar(camera, v, shot)
    camera.position.x -= r.x
    camera.position.y -= r.h
    camera.updateMatrixWorld()
    const go = v.speed, level = Math.cos(r.pitch || 0)
    return {
      station: r, camera, going: [-Math.sin(r.yaw) * level * go, Math.sin(r.pitch || 0) * go, -Math.cos(r.yaw) * level * go],
      time: v.time, yaw: r.yaw, view: v.cockpit ? 1 : 0, light: light(r.d, r.h + camera.position.y),
    }
  },
  sound() {
    const stop = paused || waits()
    if (stop !== silent) sound.pause(silent = stop)
    sound.update(v, drive.road)
    noises.update(v)
  },
  seek,
  look: (view) => director.set(view),
})
