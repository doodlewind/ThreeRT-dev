// Capture only after a verified display flip. Build a variable-rate clip
// using the Vita's own refresh numbers, without interpolation or time scaling.
import { join } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { device } from './device.ts'
const { client, dir: base, id, status, stage, manual } = await device()
const dir = join(base, 'clips')
const presets = {
  tour: { stop: 1, buttons: 16896, seconds: 0.26 },
  rain: { stop: 7, buttons: 1048576, seconds: 0.24 },
  night: { stop: 9, buttons: 524288, seconds: 0.24 },
  close: { stop: 2, buttons: 524288, seconds: 0.24 },
  bridge: { stop: 6, buttons: 2097152, seconds: 0.24 },
  walk: { view: 1, axes: [0.38, -1, 0.036, 0.004] },
  umbrellas: { view: 10, axes: [0, -0.15, -0.001, 0.007] },
  doorway: { view: 11, axes: [-0.065, -0.26, 0.004, -0.012] },
  rise: { view: 2, buttons: 4096 | 16384, axes: [0, 0.2, 0.061, 0.068] },
  flags: { view: 4, axes: [-0.32, -0.96, 0.019, -0.014] },
  arcade: { view: 12, axes: [0.046, -0.08, 0.003, 0.007] },
  steeple: { view: 9, axes: [0.18, -0.12, -0.01, -0.028] },
}
const label = (Bun.argv[2] || 'walk') as keyof typeof presets
const record = Number(Bun.argv[3] ?? 16)
const after = Number(Bun.argv[4] ?? 0.4)
const command = Bun.argv[5] ? JSON.parse(Bun.argv[5]) : {}
if (
  !Object.hasOwn(presets, label) ||
  !Number.isInteger(record) ||
  record < 2 ||
  record > 80 ||
  !(after >= 0 && after < 170)
)
  throw Error('bad clip preset or length')
mkdirSync(dir, { recursive: true })
const tag = label + '-' + Date.now()
const file = join(dir, tag)
const data = { seconds: record / 25 + after + 0.6, ...presets[label], ...command, record, after, tag }
console.log(file)
const stamps: [number, number, number][] = []
let format = ''
try {
  const staged = await stage(data)
  const start = Date.now()
  let groups = 0
  while (Date.now() - start < (after + 18 + record / 6) * 1000) {
    await Bun.sleep(100)
    const s = status()
    if (s.engine.tag !== tag) continue
    if (s.engine.clip?.error) throw Error(s.engine.clip.error)
    if (s.engine.clip?.frames === record) {
      groups = s.engine.clip.groups
      writeFileSync(file + '.status.json', JSON.stringify({ data, staged, s }, null, 2))
      console.log(JSON.stringify(s.engine.clip))
      break
    }
  }
  if (!groups) throw Error('Record timed out')

  writeFileSync(file + '.raw', '')
  for (let i = 0; i < groups; i++) {
    const reply = await stage(i, 'grab')
    if (!format) format = reply.format
    if (
      !['mjpeg', 'rgb24'].includes(format) ||
      reply.nativeBuild !== id ||
      reply.group !== i ||
      reply.source !== 'GXM-copy' ||
      reply.width !== 960 ||
      reply.height !== 544 ||
      reply.format !== format
    )
      throw Error('bad capture')
    writeFileSync(file + '.' + i + '.json', JSON.stringify(reply, null, 2))
    const bytes = readFileSync(join(client.directory, reply.requestId + '.rgba'))
    if (format === 'mjpeg') {
      let at = 0
      for (const n of reply.lengths) {
        if (n < 64 || bytes[at] !== 255 || bytes[at + 1] !== 216) throw Error('Missing JPEG frame')
        at += n
      }
      if (at !== bytes.length || reply.lengths.length !== reply.frames) throw Error('JPEG length mismatch')
    } else if (bytes.length !== reply.frames * 960 * 544 * 3) throw Error('incomplete clip segment')
    appendFileSync(file + '.raw', bytes)
    stamps.push(...reply.stamps)
    console.log('Fetched ' + stamps.length + ' of ' + record)
  }
} finally {
  await manual()
}
if (stamps.length !== record) throw Error('missing frames')
writeFileSync(file + '.time.json', JSON.stringify(stamps))
let pts = '2*N'
const gaps: Record<string, number> = {}
for (let i = 1; i < record; i++) {
  const current = stamps[i]!,
    previous = stamps[i - 1]!
  if (current[0] !== previous[0] + 1 || current[2] <= previous[2]) throw Error('nonmonotonic capture')
  const gap = (current[1] - previous[1]) >>> 0
  if (gap < 1 || gap > 600) throw Error('bad vblank interval')
  gaps[gap] = (gaps[gap] || 0) + 1
  if (gap !== 2) pts += (gap > 2 ? '+' : '') + (gap - 2) + '*gte(N\\,' + i + ')'
}
const fps = ((record - 1) * 1e6) / (stamps.at(-1)![2] - stamps[0]![2])
const ff = Bun.spawn(
  [
    'ffmpeg',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    ...(format === 'mjpeg' ? ['-f', 'mjpeg'] : ['-f', 'rawvideo', '-pixel_format', format, '-video_size', '960x544']),
    '-framerate',
    '60000/1001',
    '-i',
    file + '.raw',
    '-vf',
    'settb=1001/60000,setpts=' + pts,
    '-fps_mode',
    'vfr',
    '-enc_time_base',
    '1001/60000',
    '-video_track_timescale',
    '60000',
    '-c:v',
    'libx264',
    '-preset',
    'slow',
    '-crf',
    '14',
    '-bf',
    '0',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    file + '.mp4',
  ],
  { stderr: 'inherit' },
)
if ((await ff.exited) !== 0) throw Error('ffmpeg encode failed')
console.log(JSON.stringify({ file: file + '.mp4', fps, gaps }))
