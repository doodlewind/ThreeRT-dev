// Shows a prepared scene for a script, on every console: it asks the game what a picture has in it (its `Play`,
// packages/three/src/prepare/play.ts), works out the light and the weather there, and hands a renderer the numbers. It knows
// no game and no machine. All it has of that is in console/ps3/aot/host.ts: files, numbers for a frame, and records for the
// renderer (console/ps3/native/scene.h). tsn compiles it to C together with the game's script.
import * as host from 'node:wasi'
import { eye as adapting } from './meter.ts'
import { reader } from './files.ts'
import { floor, inside, world } from './ground.ts'
import { buttons as standard, hand } from './pad.ts'
import { written } from './words.ts'
import { BUTTONS, NOWHERE, type Picture, type Play, type Shown } from '../../../packages/three/src/prepare/play.ts'

/** Metres from one repeat of the pools on wet ground to the next: materials.ts. */
const POOL = 12

// Its light (dress.py, `light`): parts of the sky, groups of lamps, places of the sun on its path, what a vertex has a share
// of, what the air has, and lamps on bodies. `fades`: the glare around the sun goes by this power of a cosine.
const told = reader('light.bin')
const [moments, skies, lamps, path, lights, airs, switches, band, squared, thick, fades] = told(11) as unknown as number[]
/** Of each place of the sun: when, and towards where. */
const suns = told(4 * path!)
/** Of each light: which value it goes by, which place of the sun or -1, and what it has of that in red, green and blue. */
const LIT = 5, over = told(LIT * airs!)
/** Of each switch: which value, and one over the most of it. */
const lit = told(2 * switches!)
/** What scatters in the lens (declare.ts, `glows`). A renderer has colours of the display to work with. There `BRIGHT` and so on are
 *  as in materials.ts, and three.js's five blurred pictures, of light far over white, come to about VEIL times its strength. */
const [glowing, , dazzling] = told(3) as unknown as number[], VEIL = 2.4, BRIGHT = 1.08, HALF = 0.64
/** What there is in red, green and blue: parts of the sky, groups of lamps, the sun, and what always is worth 1. All of it with
 *  the opening of the eye. */
const SUN = skies! + lamps!, values = new Float32Array(3 * (SUN + 2))
/** Of the app's moments: when each is, then these values, the haze, the zenith, the horizon, how wet it is and how hard it rains. */
const DAY = 3 * (SUN + 1) + 11, times = told(moments!), days = told(DAY * moments!)
/** For an app without moments: what a vertex has shares of, and the parts of the sky: the most of each, and what it adds to the
 *  zenith and to the horizon. */
const shares = told(LIT * lights!), parts = told(moments ? 0 : 3 * skies!)
/** Whether the eye gets used to how bright a picture is, and to what (meter.ts). */
const like = told(5), sight = like[2]! > like[1]! ? adapting(like) : undefined
/** How far it is open for this picture, times what the script says. */
let opened = 1

/** What a dark stone sends back of light. */
const DARK = 0.12
/** Light that nobody sees, even at night. */
const NOTHING = 0.0003
const names = ['p_moments', 'p_haze', 'p_zenith', 'p_horizon', 'p_up', 'p_air', 'p_band', 'p_sun', 'p_water', 'p_east', 'p_south']
const WET = 44, PART = 48, WORTH = 60
const words = Math.ceil(lights! / 4), SUNNY = WORTH + 12 * words, SEEN = SUNNY + 4 * words
if (lights) names.push('p_wetness', 'p_part0', 'p_part1', 'p_part2')
for (let k = 0; k < 3 * words; k++) names.push('p_worth' + k)
for (let k = 0; k < words; k++) names.push('p_sunny' + k)
if (lights) names.push('p_towards', 'p_glare', 'p_disc', 'p_sunlight', 'p_lit')
const OVER = 4 * names.length
names.push('p_over0', 'p_over1', 'p_over2')
host.submit(0, Uint8Array.from([...names.join('\0') + '\0\0'].map((c) => c.charCodeAt(0))), 0)
const view = new Float32Array(40), params = new Float32Array(names.length * 4)

/** A direction of the world along the axes of the file. */
const turn = (x: number, y: number, z: number, out: Float32Array, at: number) => {
  for (let k = 0; k < 3; k++) out[at + k] = inside[k]! * x + inside[k + 3]! * y + inside[k + 6]! * z
}
const up = new Float32Array(3)
turn(0, 1, 0, up, 0)
params.set(up, 16)
params[24] = band!

/** The weather, and the time of the sun. */
let wetness = 0, rain = 0
/** How much each place of the sun counts, and where it is in the world. */
const passed = new Float32Array(path!), sun = new Float32Array(3)
/** The rows of what is a share of a light: `n` of them from the numbers in `of`, four to a row, red, green and blue after one another. */
function price(of: Float32Array, n: number, out: Float32Array, at: number) {
  for (let i = 0; i < n; i++) {
    const v = 3 * of[LIT * i]!, s = of[LIT * i + 1]!, much = s < 0 ? 1 : passed[s]!
    for (let c = 0; c < 3; c++) out[at + 12 * (i >> 2) + 4 * c + (i & 3)] = values[v + c]! * of[LIT * i + 2 + c]! * much
  }
}
/** The sun at a time is between two of its places, or at the first or the last. */
function pass(at: number, much: number) {
  let i = 0
  while (i < path! && suns[4 * i]! <= at) i++
  const t = i === 0 || i === path ? 0 : (at - suns[4 * i - 4]!) / (suns[4 * i]! - suns[4 * i - 4]!)
  passed[Math.max(0, i - 1)]! += much * (1 - t)
  if (t > 0) passed[i]! += much * t
}
/** What everything is worth in this picture. */
function shine({ at, light }: Picture) {
  passed.fill(0)
  sun.fill(0)
  values.fill(0)
  params.fill(0, 0, 16)
  if (light) {
    const { towards, haze, reach } = light, exposure = light.exposure * opened, put = (i: number, r: number, g: number, b: number) => { values[3 * i] = exposure * r; values[3 * i + 1] = exposure * g; values[3 * i + 2] = exposure * b }
    for (let i = 0; i < skies!; i++) { const c = light.sky[i]!; put(i, c.r, c.g, c.b) }
    for (let i = 0; i < lamps!; i++) { const c = light.lamps[i]!; put(skies! + i, c.r, c.g, c.b) }
    put(SUN, light.sun.r, light.sun.g, light.sun.b)
    put(SUN + 1, 1, 1, 1)
    if (path) pass(at, 1)
    sun[0] = towards.x
    sun[1] = towards.y
    sun[2] = towards.z
    wetness = light.wetness
    rain = light.rain
    for (let i = 0; i < switches!; i++) params[i] = Math.max(values[3 * lit[2 * i]!]!, values[3 * lit[2 * i]! + 1]!, values[3 * lit[2 * i]! + 2]!) * lit[2 * i + 1]!
    params[4] = exposure * haze.r; params[5] = exposure * haze.g; params[6] = exposure * haze.b
    for (let k = 1; k < 3; k++) {
      const seen = [0, 0, 0]
      for (let i = 0; i < skies!; i++) for (let c = 0; c < 3; c++) seen[c]! += values[3 * i + c]! * parts[3 * i + k]!
      params.set(seen, 4 + 4 * k)
    }
    for (let i = 0; i < skies!; i++) for (let c = 0; c < 3; c++) params[PART + 4 * c + i] = values[3 * i + c]! * parts[3 * i]!
    params[20] = Math.LOG2E / (squared ? reach * reach : reach)
    params[WET] = wetness
    price(shares, lights!, params, WORTH)
    // What one sees of the sun itself. And where wet ground has as much of its light as a dark stone that is all in it, all of it
    // shows there.
    const all = DARK * Math.max(0.1, towards.y)
    for (let i = 0; i < lights!; i++) { const s = shares[LIT * i + 1]!; params[SUNNY + i] = s < 0 ? 0 : (passed[s]! * shares[LIT * i + 2]!) / all }
    turn(towards.x, towards.y, towards.z, params, SEEN)
    for (let c = 0; c < 3; c++) params[SEEN + 12 + c] = all * values[3 * SUN + c]!
    params[SEEN + 15] = all
    // Of what stands: whether the sun and the lamps are both on, or no lamp is, or the sun is not.
    let sunny = 0, lamplit = 0
    for (let i = 0; i < lights!; i++) {
      const s = shares[LIT * i + 1]!, v = shares[LIT * i]!
      let most = 0
      for (let c = 0; c < 3; c++) most = Math.max(most, values[3 * v + c]! * shares[LIT * i + 2 + c]!)
      if (s >= 0) sunny = Math.max(sunny, most * passed[s]!)
      else if (v >= skies!) lamplit = Math.max(lamplit, most)
    }
    params[SEEN + 16] = lamplit < NOTHING ? 1 : sunny < NOTHING ? 2 : 0
    const { glare, disc } = light
    if (glare) { params[SEEN + 4] = exposure * glare.r; params[SEEN + 5] = exposure * glare.g; params[SEEN + 6] = exposure * glare.b }
    // Farther from the sun than this cosine there is nothing of it.
    const most = glare ? exposure * Math.max(glare.r, glare.g, glare.b) : 0
    params[SEEN + 3] = most > NOTHING ? Math.pow(NOTHING / most, 1 / fades!) : disc ? 0.999 : 2
    if (disc) { params[SEEN + 8] = exposure * disc.r; params[SEEN + 9] = exposure * disc.g; params[SEEN + 10] = exposure * disc.b }
  } else {
    // Between two of the app's moments: a vertex knows its look at each.
    const now = Math.min(times[moments! - 1]!, Math.max(times[0]!, at))
    wetness = rain = 0
    params[20] = thick!
    for (let i = 0; i < moments!; i++) {
      const a = i ? times[i - 1]! : now, b = times[i]!, c = i < moments! - 1 ? times[i + 1]! : now, day = DAY * i, sky = day + 3 * (SUN + 1)
      const w = now < b ? (now > a ? (now - a) / (b - a) : 0) : now < c ? 1 - (now - b) / (c - b) : now === b ? 1 : 0
      params[i] = w
      // What moves is in the light of what stands around it, and that is a mix of these moments.
      if (path) pass(b, w)
      for (let v = 0; v < 3 * (SUN + 1); v++) values[v]! += w * days[day + v]!
      for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) params[4 + 4 * r + k]! += w * days[sky + 3 * r + k]!
      wetness += w * days[sky + 9]!
      rain += w * days[sky + 10]!
    }
  }
  if (!light) for (let i = 0; i < path!; i++) for (let k = 0; k < 3; k++) sun[k]! += passed[i]! * suns[4 * i + 1 + k]!
  const long = Math.sqrt(sun[0]! * sun[0]! + sun[1]! * sun[1]! + sun[2]! * sun[2]!)
  for (let k = 0; k < 3; k++) {
    sun[k] = long > 1e-6 ? sun[k]! / long : k === 1 ? 1 : 0
    params[28 + k] = values[3 * SUN + k]!
  }
}

// Its bodies, and the light over the ground (bodies.py, `script`).
const cast = reader('cast.bin')
const [kinds = 0, squares = 1, ax = 0, az = 0, along0 = 0, across0 = 0, drops = -1, cell = 1, high = 1, fast = 0] = cast(10) as unknown as number[]
/** Blocks of rain around the eye, this many each way. */
const BLOCKS = 4, wet = drops >= 0 ? BLOCKS * BLOCKS : 0, some = kinds + wet > 0
/** Of each light in the air: the most that there is of it. Of each body: its model, how many poses it has, how many clips, and how
 *  many joints. */
const BODY = 4, most = cast(airs!), models = cast(BODY * kinds)
/** Of each body: where its clips begin and its joints. */
const clipsOf = new Int32Array(kinds + 1), jointsOf = new Int32Array(kinds + 1)
for (let b = 0; b < kinds; b++) {
  clipsOf[b + 1] = clipsOf[b]! + models[BODY * b + 2]!
  jointsOf[b + 1] = jointsOf[b]! + models[BODY * b + 1]! * models[BODY * b + 3]!
}
/** Of each clip: its first pose, how many it has, and whether it has an end. Of each pose of a body: where its joints are. */
const CLIP = 3, clips = cast(CLIP * clipsOf[kinds]!), joints = cast(3 * jointsOf[kinds]!)
for (let i = 0; i < airs!; i++) for (let c = 0; c < 3; c++) over[LIT * i + 2 + c]! *= most[i] ?? 1
/** For each square: what a white surface gets of each light that faces +x, -x, +y, -y, +z and -z, how much of the sun is seen
 *  from there at each of its places, and how open the sky is. As the roots of shares. */
const FACES = 6, LIGHT = FACES * airs! + path! + 1, light = new Uint8Array(some ? LIGHT * along0 * across0 : 0), here = new Float32Array(LIGHT)
/** Between four squares and with what all is worth now: the same faces in red, green and blue, then how much of the sun, and the sky. */
const got = new Float32Array(20), worth = new Float32Array(12 * Math.ceil(airs! / 4))
if (light.length) host.load('air.bin', light)
if (some) {
  const names = new Uint8Array(host.size('models.bin'))
  host.load('models.bin', names)
  host.submit(6, names, 0)
}

/** The light over a place of the ground, into `got`. */
function gather(x: number, z: number) {
  got.fill(0)
  if (!light.length) return
  const u = Math.min(along0 - 1, Math.max(0, (x - ax) / squares - 0.5)), v = Math.min(across0 - 1, Math.max(0, (z - az) / squares - 0.5)), i = Math.floor(u), j = Math.floor(v), s = u - i, t = v - j
  here.fill(0)
  for (let k = 0; k < 4; k++) {
    const w = ((k & 1 ? s : 1 - s) * (k >> 1 ? t : 1 - t)) / (255 * 255)
    // The last square has none after it.
    if (w <= 0) continue
    const from = LIGHT * ((j + (k >> 1)) * along0 + i + (k & 1))
    for (let n = 0; n < LIGHT; n++) { const root = light[from + n]!; here[n]! += w * root * root }
  }
  for (let f = 0; f < FACES; f++) for (let a = 0; a < airs!; a++) {
    const much = here[f * airs! + a]!
    if (much > 0) for (let c = 0; c < 3; c++) got[3 * f + c]! += much * worth[12 * (a >> 2) + 4 * c + (a & 3)]!
  }
  for (let p = 0; p < path!; p++) got[18]! += passed[p]! * here[FACES * airs! + p]!
  got[19] = here[LIGHT - 1]!
}

/** Numbers of a node: which model, which pose or -1, who does not see it, metres from its origin down to the ground or -1 for
 *  something without a shadow, then its matrix by rows, then the four values of materials.ts, `node0` to
 *  `node3`. And of a pose: four rows of its body, and how much of each. */
const NODE = 32, POSE = 8, axes = new Float32Array(9), way = new Float32Array(3)
/** A clip at some place of it is between two of its poses: two numbers of a pose from `n` on, `much` of it in all. */
function between(clip: number, phase: number, much: number, poses: Float32Array, n: number) {
  const first = clips[CLIP * clip]!, count = clips[CLIP * clip + 1]!, once = clips[CLIP * clip + 2]! > 0
  const u = once ? Math.min(1, Math.max(0, phase)) * (count - 1) : (phase - Math.floor(phase)) * count, i = Math.min(count - 1, Math.floor(u)), t = u - i
  poses[n] = first + i
  poses[n + 1] = first + (i + 1 < count ? i + 1 : once ? i : 0)
  poses[n + 4] = much * (1 - t)
  poses[n + 5] = much * t
}
/** How a body is bent, as the pose at `n`. */
function bend({ body, clip, phase, into, then, share }: Shown, poses: Float32Array, n: number) {
  const all = clipsOf[body]!
  if (share > 0 && share < 1) {
    between(all + clip, phase, 1 - share, poses, n)
    between(all + into, then, share, poses, n + 2)
    return
  }
  between(share >= 1 ? all + into : all + clip, share >= 1 ? then : phase, 1, poses, n)
  for (let k = 0; k < 2; k++) { poses[n + 2 + k] = poses[n + k]!; poses[n + 6 + k] = 0 }
}
/** Numbers of where a body is: its axes, its place in the world, and how high the ground is below it. */
const FRAME = 13
/** The light where a body is changes little from one picture to the next, and to find it takes the longest of all: a body has its
 *  turn at that in one of so many pictures, and in between it goes from the light it was in to that of its last turn. */
const TURNS = 4
/** Of each body: how much its light changes in a picture, and for how many more. Below zero: it has none yet. */
let glides = new Float32Array(0), gliding = new Int32Array(0), turning = 0
/** The light of the one at `i` for this picture. */
function lighten(i: number, x: number, z: number, lights: Float32Array) {
  const n = 20 * i
  if (gliding[i]! < 0) {
    gather(x, z)
    lights.set(got, n)
    gliding[i] = 0
    return
  }
  if (gliding[i]! > 0) {
    for (let k = 0; k < 20; k++) lights[n + k]! += glides[n + k]!
    gliding[i] = gliding[i]! - 1
  }
  if ((i + turning) % TURNS !== 0) return
  gather(x, z)
  for (let k = 0; k < 20; k++) glides[n + k] = (got[k]! - lights[n + k]!) / TURNS
  gliding[i] = TURNS
}
/** Finds that for the one at `i`, and the light there. What hangs on something goes along with that and is in its light. */
function hang(shown: Shown[], i: number, frames: Float32Array, poses: Float32Array, pose: Int32Array, lights: Float32Array) {
  const o = shown[i]!, n = FRAME * i, on = FRAME * o.on
  axis(o)
  if (o.on < 0) {
    for (let k = 0; k < 9; k++) frames[n + k] = axes[k]!
    frames[n + 9] = o.x
    frames[n + 10] = o.y
    frames[n + 11] = o.z
    const below = floor(o.x, o.z)
    frames[n + 12] = below !== NOWHERE && below < o.y && below > o.y - 3 ? below : o.y
    lighten(i, o.x, o.z, lights)
    return
  }
  let x = o.x, y = o.y, z = o.z
  const by = shown[o.on]!, many = models[BODY * by.body + 3]!, at = pose[o.on]!
  if (o.joint >= 0 && o.joint < many) for (let k = 0; k < (at < 0 ? 1 : 4); k++) {
    const much = at < 0 ? 1 : poses[POSE * at + 4 + k]!, j = 3 * (jointsOf[by.body]! + (at < 0 ? 0 : poses[POSE * at + k]!) * many + o.joint)
    x += much * joints[j]!
    y += much * joints[j + 1]!
    z += much * joints[j + 2]!
  }
  for (let a = 0; a < 4; a++) {
    const u = a < 3 ? axes[3 * a]! : x, v = a < 3 ? axes[3 * a + 1]! : y, w = a < 3 ? axes[3 * a + 2]! : z
    for (let k = 0; k < 3; k++) frames[n + 3 * a + k] = u * frames[on + k]! + v * frames[on + 3 + k]! + w * frames[on + 6 + k]! + (a < 3 ? 0 : frames[on + 9 + k]!)
  }
  frames[n + 12] = frames[on + 12]!
  for (let k = 0; k < 20; k++) lights[20 * i + k] = lights[20 * o.on + k]!
}
/** The axes of a body by its angles. Its z leads. Its x is level unless it leans, and y is up from both. */
function axis(o: Shown) {
  const c = Math.cos(o.yaw), s = Math.sin(o.yaw), cp = Math.cos(o.pitch), sp = Math.sin(o.pitch)
  axes[0] = s; axes[1] = 0; axes[2] = -c
  axes[3] = -sp * c; axes[4] = cp; axes[5] = -sp * s
  axes[6] = cp * c; axes[7] = sp; axes[8] = cp * s
  if (o.roll !== 0) {
    const cr = Math.cos(o.roll), sr = Math.sin(o.roll)
    for (let k = 0; k < 3; k++) {
      const x = axes[k]!, y = axes[3 + k]!
      axes[k] = x * cr + y * sr
      axes[3 + k] = y * cr - x * sr
    }
  }
}
/** The body at `i` in the light that it is in, as the node at `n`. */
function stand(o: Shown, i: number, frames: Float32Array, pose: number, lights: Float32Array, nodes: Float32Array, n: number, gone: boolean) {
  nodes[n] = models[BODY * o.body]!
  nodes[n + 1] = pose
  nodes[n + 2] = gone ? 7 : 0
  nodes[n + 3] = -1
  if (gone) return
  // On another storey than the one before the eye it has no shadow that shows.
  const x = frames[FRAME * i + 9]!, y = frames[FRAME * i + 10]!, z = frames[FRAME * i + 11]!, foot = frames[FRAME * i + 12]!
  if (known && Math.abs(foot - level[2]! - level[0]! * (x - eye[0]!) - level[1]! * (z - eye[2]!)) < 2) nodes[n + 3] = Math.max(0, y - foot)
  for (let k = 0; k < 9; k++) axes[k] = frames[FRAME * i + k]!
  for (let k = 0; k < 20; k++) got[k] = lights[20 * i + k]!
  for (let a = 0; a < 3; a++) {
    // Columns of its matrix, along the axes of the file.
    turn(axes[3 * a]!, axes[3 * a + 1]!, axes[3 * a + 2]!, way, 0)
    for (let k = 0; k < 3; k++) nodes[n + 4 + 4 * k + a] = way[k]!
  }
  turn(frames[FRAME * i + 9]!, frames[FRAME * i + 10]!, frames[FRAME * i + 11]!, way, 0)
  for (let k = 0; k < 3; k++) nodes[n + 7 + 4 * k] = way[k]! + inside[9 + k]!
  for (let c = 0; c < 3; c++) {
    // As if there were one lamp and the same light from everywhere else: what the six get differs by the lamp alone, and on the
    // mean a quarter of that is in it. Along the axes of the world first, and then along its own.
    let mean = 0, least = got[c]!
    for (let f = 0; f < FACES; f++) { mean += got[3 * f + c]! / FACES; least = Math.min(least, got[3 * f + c]!) }
    const dx = got[c]! - got[3 + c]!, dy = got[6 + c]! - got[9 + c]!, dz = got[12 + c]! - got[15 + c]!
    for (let a = 0; a < 3; a++) nodes[n + 16 + 4 * c + a] = (dx * axes[3 * a]! + dy * axes[3 * a + 1]! + dz * axes[3 * a + 2]!)
    nodes[n + 19 + 4 * c] = Math.max(least, mean - Math.sqrt(dx * dx + dy * dy + dz * dz) / 4)
  }
  for (let a = 0; a < 3; a++) nodes[n + 28 + a] = got[18]! * (sun[0]! * axes[3 * a]! + sun[1]! * axes[3 * a + 1]! + sun[2]! * axes[3 * a + 2]!)
  nodes[n + 31] = got[19]!
}

/** Metres around a body that it may show in, with all that hangs on it and its shadow. */
const REACH = 12
/** Whether one at a place shows in the picture: which way that looks along the ground, and how wide it is at a metre. */
const sees = (x: number, z: number, c: number, s: number, wide: number) => {
  const dx = x - eye[0]!, dz = z - eye[2]!, on = dx * c + dz * s
  return on > -REACH && Math.abs(dz * c - dx * s) < wide * Math.max(0, on) + REACH * (1 + wide)
}

const eye = new Float32Array(3)
/** Metres that no eye goes in one picture: it is at another place then. */
const CUT = 2
/** Rain falls in blocks that stand where they are in the world, so that one under a roof has none, wherever the eye goes. A
 *  block keeps its node for as long as it is one of those around the eye. For each: its place, how much of it has sky above,
 *  and how bright it is there. That is worked out for blocks that are new, and for one of the others in each picture, since
 *  hours go by slowly. */
const blocks = new Float32Array(4 * wet)
let again = 0, falls = false
/** Into the nodes from `start` on. */
function fall(nodes: Float32Array, start: number, time: number, hard: number) {
  const i0 = Math.round(eye[0]! / cell) - BLOCKS / 2, j0 = Math.round(eye[2]! / cell) - BLOCKS / 2, low = eye[1]! - high / 2
  const far = time * fast + low, y = low - (far - Math.floor(far / high) * high), first = hard > 0 && !falls
  falls = hard > 0
  again = (again + 1) % wet
  for (let a = 0; a < 3; a++) turn(a === 0 ? 1 : 0, a === 1 ? 1 : 0, a === 2 ? 1 : 0, axes, 3 * a)
  for (let j = j0; j < j0 + BLOCKS; j++) for (let i = i0; i < i0 + BLOCKS; i++) {
    const k = i - Math.floor(i / BLOCKS) * BLOCKS + BLOCKS * (j - Math.floor(j / BLOCKS) * BLOCKS), n = start + NODE * k, b = 4 * k, x = i * cell, z = j * cell
    if (falls && (first || k === again || blocks[b] !== i || blocks[b + 1] !== j)) {
      let open = light.length ? 0 : 9, bright = 0
      if (light.length) for (let s = 0; s < 9; s++) {
        gather(x + ((s % 3) + 0.5) * cell / 3, z + (Math.floor(s / 3) + 0.5) * cell / 3)
        if (got[19]! > 0.2) open += 1
        for (let c = 0; c < 18; c++) bright += got[c]! / (9 * 18)
      }
      blocks[b] = i; blocks[b + 1] = j; blocks[b + 2] = open; blocks[b + 3] = bright
    }
    nodes[n] = drops
    nodes[n + 1] = -1
    // Nothing of it in the mirror, and none of it at all where there is no more than a corner.
    nodes[n + 2] = falls && blocks[b + 2]! > 4 ? 6 : 7
    nodes[n + 3] = -1
    for (let a = 0; a < 3; a++) for (let c = 0; c < 3; c++) nodes[n + 4 + 4 * c + a] = axes[3 * a + c]!
    turn(x, y, z, way, 0)
    for (let c = 0; c < 3; c++) {
      nodes[n + 7 + 4 * c] = way[c]! + inside[9 + c]!
      // Water shows what is behind it and around it: the sky, and what light there is.
      nodes[n + 16 + c] = Math.min(1, 0.6 * params[12 + c]! + 0.5 * Math.sqrt(blocks[b + 3]!) + 0.05)
    }
    nodes[n + 19] = 0.6 * hard
  }
}

// Wet ground mirrors, and to a renderer that is one plane: the ground before the eye, as even as it can be. Metres to the
// middle of that, between the places that it is made of, and how many there are each way.
const BEFORE = 6, APART = 1.5, PLACES = 5
/** The slopes of the plane along the world's x and z, and its height under the middle. */
const level = new Float32Array(3)
let known = false
/** Lays the plane through the ground before the eye, by least squares; where there is none it stays as it is. */
function lay(yaw: number, dt: number) {
  const x = eye[0]! + BEFORE * Math.cos(yaw), z = eye[2]! + BEFORE * Math.sin(yaw), top = eye[1]!
  let s = 0, sx = 0, sz = 0, sxx = 0, sxz = 0, szz = 0, sy = 0, sxy = 0, szy = 0
  for (let k = 0; k < PLACES * PLACES; k++) {
    const u = ((k % PLACES) - (PLACES - 1) / 2) * APART, v = (Math.floor(k / PLACES) - (PLACES - 1) / 2) * APART, h = floor(x + u, z + v)
    // Not what is a storey up or down from here.
    if (h === NOWHERE || h > top || h < top - 4) continue
    const y = h - top
    s += 1; sx += u; sz += v; sxx += u * u; sxz += u * v; szz += v * v; sy += y; sxy += u * y; szy += v * y
  }
  let a = 0, b = 0, c = level[2]! - top
  if (s > 0) {
    const mx = sx / s, mz = sz / s, my = sy / s, xx = sxx - s * mx * mx, xz = sxz - s * mx * mz, zz = szz - s * mz * mz, xy = sxy - s * mx * my, zy = szy - s * mz * my, det = xx * zz - xz * xz
    if (s > 5 && det > 1) { a = (xy * zz - zy * xz) / det; b = (zy * xx - xy * xz) / det }
    // Steps and kerbs are no slope.
    a = Math.min(0.12, Math.max(-0.12, a)); b = Math.min(0.12, Math.max(-0.12, b))
    c = my - a * mx - b * mz
  }
  // Under the eye, where it changes least as that turns.
  const h = top + c - a * (x - eye[0]!) - b * (z - eye[2]!), soon = known ? Math.min(1, dt * 5) : 1
  if (s === 0 && !known) return
  known = true
  level[0]! += (a - level[0]!) * soon
  level[1]! += (b - level[1]!) * soon
  level[2]! += (h - level[2]!) * soon
}

/** Metres across the picture of what bodies keep from the ground, and how far it moves at a time, or shadows would crawl: a
 *  whole number of its pixels (../src/above.rs). Its middle is so far before the eye. */
const ACROSS = 64 / 3, STILL = ACROSS / 384, AHEAD = 5
/** Where that is. Its rows go by what is seen from the eye, and end in how high something is over the ground. */
function above(yaw: number) {
  const x = Math.round((eye[0]! + AHEAD * Math.cos(yaw)) / STILL) * STILL, z = Math.round((eye[2]! + AHEAD * Math.sin(yaw)) / STILL) * STILL
  turn(1 / ACROSS, 0, 0, params, OVER)
  turn(0, 0, 1 / ACROSS, params, OVER + 4)
  turn(-level[0]!, 1, -level[1]!, params, OVER + 8)
  params[OVER + 3] = (eye[0]! - x) / ACROSS + 0.5
  params[OVER + 7] = (eye[2]! - z) / ACROSS + 0.5
  params[OVER + 11] = eye[1]! - level[2]!
}

/** What there is to read over the picture, for an app that has it. The button that turns the page is no longer the game's. */
const page = host.size('words.bin') > 4 ? written(reader('words.bin'), (quads) => host.submit(5, quads, quads.length / 12)) : undefined, PAGE = 1 << BUTTONS.select
let turned = false
const pad = hand()

export function run(play: Play) {
  const { picture, advance } = play(world), { shown } = picture, count = some ? shown.length : 0, nodes = new Float32Array(NODE * (count + wet))
  const frames = new Float32Array(FRAME * count), lights = new Float32Array(20 * count), poses = new Float32Array(POSE * count), pose = new Int32Array(count), gone = new Uint8Array(count)
  glides = new Float32Array(20 * count)
  gliding = new Int32Array(count).fill(-1)
  let time = 0
  host.frame((dt: number, buttons: number, lx: number, ly: number, rx: number, ry: number) => {
    let held = standard(buttons)
    if (page) {
      const turns = (held & PAGE) !== 0
      if (turns && !turned) page.turn()
      turned = turns
      held &= ~PAGE
    }
    advance(dt, pad(held, lx, ly, rx, ry))
    if (sight) {
      const { x, y, z } = picture.eye, dx = x - eye[0]!, dy = y - eye[1]!, dz = z - eye[2]!
      opened = sight.open(dt, dx * dx + dy * dy + dz * dz > CUT * CUT)
    }
    const { yaw, pitch } = picture, c = Math.cos(yaw), s = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch)
    eye[0] = picture.eye.x
    eye[1] = picture.eye.y
    eye[2] = picture.eye.z
    turn(-s, 0, c, view, 0)
    turn(-sp * c, cp, -sp * s, view, 3)
    turn(cp * c, sp, cp * s, view, 6)
    turn(eye[0]!, eye[1]!, eye[2]!, view, 9)
    for (let k = 0; k < 3; k++) view[9 + k]! += inside[9 + k]!

    shine(picture)
    // fov, near, far, detail; where the sun is, and whether it throws shadows, as far as the renderer likes; no pass of depths alone,
    // for what is near comes first anyway; no mirror; the scene, 31 ms for a picture; the lens; up.
    const sunny = !!picture.light && params[SEEN + 16] !== 2
    view.set([picture.fov, 0.1, 1200, 1, sunny ? params[SEEN]! : up[0]!, sunny ? params[SEEN + 1]! : up[1]!, sunny ? params[SEEN + 2]! : up[2]!, sunny ? 1 : 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 31, sight ? sight.number : 0, 0, 0, 1, 0, up[0]!, up[1]!, up[2]!, 0], 12)
    if (glowing! > 0) {
      const from = dazzling! * (picture.light ? picture.light.exposure * opened : 1), white = Math.min(0.97, Math.sqrt((BRIGHT * from) / (HALF + from)))
      view[32] = VEIL * glowing!
      view[34] = white
      view[35] = 1 / (1 - white)
    }
    if (wetness > 0 || count) lay(yaw, dt)
    if (count && known) above(yaw)
    if (wetness > 0.01 && known) {
      // What points up from the ground, how high the eye is over it, and the plane from the origin of the file.
      const long = 1 / Math.sqrt(1 + level[0]! * level[0]! + level[1]! * level[1]!)
      turn(-level[0]! * long, long, -level[1]! * long, params, 32)
      params[35] = (eye[1]! - level[2]!) * long
      for (let k = 0; k < 3; k++) view[24 + k] = params[32 + k]!
      view[27] = params[35]! - (view[9]! * params[32]! + view[10]! * params[33]! + view[11]! * params[34]!)
      view[29] = 0.5
      // The pools lie still in the world, and one repeat of them is like another.
      turn(1 / POOL, 0, 0, params, 36)
      turn(0, 0, 1 / POOL, params, 40)
      params[39] = eye[0]! / POOL - Math.floor(eye[0]! / POOL)
      params[43] = eye[2]! / POOL - Math.floor(eye[2]! / POOL)
    }
    time += dt
    if (some) price(over, airs!, worth, 0)
    let bent = 0
    // Wider than any picture is high, and looking up or down it sees more to its sides.
    const wide = (2 * Math.tan(picture.fov * Math.PI / 360) + Math.abs(sp)) / Math.max(0.2, cp)
    turning = (turning + 1) % TURNS
    for (let i = 0; i < count; i++) {
      const o = shown[i]!
      gone[i] = o.hidden || (o.on >= 0 ? gone[o.on]! > 0 : !sees(o.x, o.z, c, s, wide)) ? 1 : 0
      pose[i] = -1
      // Once it is there again its light is new.
      if (gone[i]! > 0) { gliding[i] = -1; continue }
      if (models[BODY * o.body + 1]! > 1) { bend(o, poses, POSE * bent); pose[i] = bent++ }
      hang(shown, i, frames, poses, pose, lights)
    }
    for (let i = 0; i < count; i++) stand(shown[i]!, i, frames, pose[i]!, lights, nodes, NODE * i, gone[i]! > 0)
    if (bent) host.submit(7, poses, bent)
    if (wet) fall(nodes, NODE * count, time, rain)
    if (count + wet) host.submit(4, nodes, count + wet)
    if (page) page.show(picture, dt)
    host.submit(1, view, 1)
    host.submit(2, params, names.length)
  })
}
