// Each test takes one USB lease and samples published status locally. Do not
// read back pixels while the Vita is timing interactive frames.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { devkit, pocket, root, share, title } from './paths.ts'
import { json } from './assets.ts'

const { encodePNG } = await import(join(pocket, 'tools/png.ts'))
const { guardDeviceCommand } = await import(join(pocket, 'tools/device-lease.ts'))
const { VitaUsbClient } = await import(join(devkit, 'vita/tools/vita-dev-client.ts'))
const client = new VitaUsbClient(share, title, 90000)

export async function device() {
  await guardDeviceCommand('vita:usb')
  const first = client.status()
  const id: string = first.nativeBuild
  const boot: string = first.boot
  if (
    !/^[a-f0-9]{32}$/.test(id) ||
    !boot ||
    first.app !== 'EdinburghRT' ||
    first.engine?.stage !== 'walking' ||
    first.error
  )
    throw Error('Expected an active EdinburghRT guest')
  const dir = join(root, '.pocket-build/validation/edinburgh', id)
  mkdirSync(dir, { recursive: true })
  function status() {
    const s = client.status()
    if (
      s.nativeBuild !== id ||
      s.boot !== boot ||
      s.error ||
      s.engine?.stage !== 'walking' ||
      s.engine?.renderer !== 'sceGxm' ||
      s.engine?.resolution?.join('x') !== '960x544'
    )
      throw Error('Guest changed ' + json(s))
    return s
  }
  const stage = (body: unknown, name = 'test') =>
    client.command('stage', {
      name: 'edrt-' + name + '.json',
      into: 'card',
      payload: Buffer.from(JSON.stringify(body)),
    })
  async function manual() {
    status()
    await stage({ stop: 1, tag: 'manual' })
    await client.waitFor(
      (s: Record<string, any>) =>
        s.nativeBuild === id &&
        s.boot === boot &&
        s.engine?.tag === 'manual' &&
        s.engine.pose.view === 1 &&
        !s.engine.walk.classic,
    )
  }
  async function capture(path: string, after: number) {
    status()
    const cap = await client.command('capture')
    if (cap.source !== 'GXM' || cap.nativeBuild !== id || cap.width !== 960 || cap.height !== 544 || cap.frame < after)
      throw Error('invalid capture')
    const bytes = readFileSync(join(client.directory, cap.requestId + '.rgba'))
    if (bytes.length !== 960 * 544 * 4) throw Error('incomplete capture')
    for (let i = 3; i < bytes.length; i += 4) bytes[i] = 255
    writeFileSync(path, encodePNG(bytes, 960, 544))
    writeFileSync(path + '.json', json(cap))
  }
  return { client, id, boot, dir, status, stage, manual, capture }
}

export type Window = {
  frames: number
  frame: number
  flips: number
  us: number
  vblanks: number
  fps: number
  over2: number
  early: number
  p50: number
  p95: number
  max: number
  workMaxUs: number
  cpuUs: number
  recordUs: number
  presentUs: number
  waitUs: number
  gcUs: number
  peakTsnUs: number
  peakGcUs: number
}

export function checkWindow(w: Window, after: number) {
  if (
    w.frames !== 120 ||
    w.frame !== after + w.frames ||
    !(w.us > 0) ||
    !Number.isSafeInteger(w.vblanks) ||
    Math.abs((w.flips * 1e6) / w.us - w.fps) > 0.001
  )
    throw Error('Invalid or discontinuous display window ' + json({ after, w }))
}

export function summary(id: string, windows: Window[]) {
  if (!windows.length) throw Error('No measurements')
  const total = (key: keyof Window) => windows.reduce((acc, w) => acc + w[key], 0)
  const us = total('us'),
    flips = total('flips')
  const frames = total('frames'),
    vblanks = total('vblanks'),
    over2 = total('over2'),
    early = total('early')
  const fps = (flips * 1e6) / us
  const minimum = Math.min(...windows.map((w) => w.fps))
  const passed = windows.every(
    (w) =>
      w.flips === w.frames && !w.over2 && !w.early && w.vblanks >= w.frames && w.vblanks <= w.frames * 2 && w.fps > 30,
  )
  return {
    id,
    frames,
    flips,
    us,
    fps,
    minimum,
    vblanks,
    over2,
    early,
    windows: windows.length,
    peakWorkUs: Math.max(...windows.map((w) => w.workMaxUs)),
    maxIntervalUs: Math.max(...windows.map((w) => w.max)),
    passed,
  }
}
