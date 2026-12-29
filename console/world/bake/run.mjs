// Everything that stands still in a world, drawn by the game's own materials in Chrome and written down: what is there stays, so
// that a bake goes on where it stopped. See ./baker.js for how, and ../README.md for the files.
import { fork } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { facts } from '../facts.mjs'

const three = (n) => String(n).padStart(3, '0'), five = (n) => String(n).padStart(5, '0')
export async function bake({ port, game, baked, from, to, run, python, only }) {
  const world = await facts(port, game), pieces = world.way.length / world.piece, last = Math.min(to, pieces), named = from > 0 || to < pieces
  const servers = [], start = async (plain) => {
    const child = fork(join(import.meta.dirname, 'serve.mjs'), [game, port, baked, ...(plain ? ['plain'] : [])])
    servers.push(child)
    return new Promise((done, fail) => child.once('message', done).once('exit', () => fail(new Error('the game cannot be served'))))
  }
  // Only what a page has to know of the facts: numbers.
  const told = JSON.stringify({ piece: world.piece, tile: world.way.tile, length: world.way.length, bands: world.ground.bands, water: world.water.bands, rows: world.ranges.rows, sunny: world.sunny })
  async function open(number, plain) {
    const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis'] })
    const [w, h] = plain ? [640, 360] : [1280, 720], page = await browser.newPage({ viewport: { width: w, height: h } })
    let n = 0
    page.on('console', (m) => { if (m.type() !== 'debug' && !/favicon/.test(m.location().url) && n++ < 8) console.log(`[${m.type()}]`, m.text().slice(0, 900)) })
    page.on('pageerror', (e) => console.log('[pageerror]', e.stack))
    await page.goto(`http://localhost:${number}/bake.html?w=${w}&h=${h}${plain ? '&plain' : '&facts=' + encodeURIComponent(told)}`)
    await page.waitForFunction(() => window.ready != null, null, { timeout: 60000 })
    await page.evaluate(() => window.ready)
    return { browser, page }
  }
  /** Pages at work on a list, `most` of them side by side. */
  async function work(kind, list, most, number, plain, one) {
    if (only && !only.includes(kind) || !list.length) return
    fs.mkdirSync(join(baked, kind), { recursive: true })
    const queue = list.slice(), began = Date.now()
    await Promise.all(Array.from({ length: Math.min(most, list.length) }, async () => {
      const { browser, page } = await open(number, plain)
      try { for (let item; (item = queue.shift()) !== undefined;) await one(page, item) } finally { await browser.close() }
    }))
    console.log(`${kind}: ${list.length} in ${Math.round((Date.now() - began) / 1000)} s`)
  }
  const file = (kind, name) => join(baked, kind, name), is = (kind, name) => fs.existsSync(file(kind, name + '.json'))
  /** Arrays from the page, one after another; the numbers last, for they say that all is there. */
  const write = (kind, name, data, rest, ending = 'bin') => { fs.writeFileSync(file(kind, `${name}.${ending}`), Buffer.concat(data.map((d) => Buffer.from(d, 'base64')))); fs.writeFileSync(file(kind, name + '.json'), JSON.stringify(rest)) }
  const span = Array.from({ length: Math.max(0, last - from) }, (_, i) => from + i), missing = (kind, name = three) => span.filter((i) => !is(kind, name(i)))
  // What a page hands over: `parts` with arrays under `keys` become ranges in bytes, or lengths.
  const inPage = `window.pack=(parts,keys,ranges)=>{const data=[];let at=0;const list=parts.map(p=>{const r={...p};for(const k of keys)if(p[k]){const a=p[k],b=new Uint8Array(a.buffer,a.byteOffset,a.byteLength);data.push(base64(b));r[k]=ranges==='bytes'?b.length:ranges?[at,b.length]:a.length;at+=b.length}return r});return {list,data}}`
  const ask = async (page, body, arg) => { await page.evaluate(inPage); return page.evaluate(body, arg) }

  try {
    const number = await start()
    await work('ground', missing('ground'), 1, number, false, async (page, i) => {
      const { list, data } = await ask(page, async (i) => pack((await bake.piece(i)).map(({ bytes, ...r }) => ({ ...r, texels: bytes })), ['texels', 'place', 'uv', 'index'], true), i)
      write('ground', three(i), data, list)
    })
    // Those next to one stretch of the way together: the light goes with it.
    let ranges = []
    if (!only || only.includes('ranges')) {
      const { browser, page } = await open(number)
      try { ranges = (await page.evaluate(() => bake.ranges())).filter((r) => r.seen.length) } finally { await browser.close() }
      fs.mkdirSync(join(baked, 'ranges'), { recursive: true })
      fs.writeFileSync(file('ranges', 'list.json'), JSON.stringify(ranges))
    }
    const name = (r) => `${r.kind}-${String(r.id).padStart(4, '0')}`, every = world.way.length / world.ranges.rows
    const groups = Map.groupBy(ranges.filter((r) => !is('ranges', name(r)) && (!named || r.row * every >= from * world.piece && r.row * every < last * world.piece)), (r) => Math.floor(r.row / 3) * 3 + 1)
    await work('ranges', [...groups.keys()].sort((a, b) => a - b), 2, number, false, async (page, row) => {
      await page.evaluate((s) => bake.stand(s), (row + 0.5) * every)
      for (const r of groups.get(row)) {
        const { list: [rest], data } = await ask(page, async (r) => pack([await bake.range(r)].map(({ bytes, ...o }) => ({ ...o, texels: bytes })), ['texels', 'place', 'uv', 'index'], true), r)
        write('ranges', name(r), data, rest)
      }
    })
    await work('things', is('things', 'cards') ? [] : ['atlas'], 1, number, false, async (page) => {
      const all = await page.evaluate(async () => Object.entries(await bake.atlas()).map(([name, { texels, ...v }]) => ({ name, ...v, data: base64(new Uint8Array(texels.buffer)) })))
      for (const { data, ...a } of all) write('things', a.name, [data], a, 'half')
    })
    await work('things', missing('things'), 1, number, false, async (page, i) => {
      const { list, data } = await ask(page, async (i) => {
        const parts = []
        for (let level = 0; level < 3; level++) for (const [kind, o] of Object.entries(await bake.things(i, level))) parts.push({ level, kind, ...o })
        parts.push({ kind: 'cards', rows: await bake.plants(i) })
        return pack(parts, ['place', 'light', 'uv', 'index', 'rows'])
      }, i)
      write('things', three(i), data, list)
    })
    await work('water', missing('water'), 1, number, false, async (page, i) => {
      const { list, data } = await ask(page, async (i) => pack(await bake.water(i), ['bytes', 'weight', 'place', 'uv', 'index'], 'bytes'), i)
      write('water', three(i), data, list)
    })
    const skies = Array.from({ length: world.way.length / world.skies.every }, (_, i) => i * world.skies.every).filter((s) => !is('sky', five(s)) && s >= from * world.piece && s < last * world.piece)
    await work('sky', skies, 1, number, false, async (page, s) => {
      const { data, ...rest } = await page.evaluate(async (s) => { const { base, bytes, ...r } = await bake.sky(s); return { ...r, data: [base, bytes].map(base64) } }, s)
      write('sky', five(s), data, rest)
    })
    await work('around', missing('around', (i) => five(i * world.piece)), 1, number, false, async (page, i) => {
      const s = i * world.piece, r = await page.evaluate(async (s) => ({ sun: await bake.sunshine(s), cube: base64(new Uint8Array((await bake.environment(s)).buffer)) }), s)
      write('around', five(s), [r.cube], r.sun.map((v) => +v.toFixed(3)), 'half')
    })
    await work('sites', world.sites.filter(({ name, s }) => !is('sites', name) && s >= from * world.piece && s < last * world.piece), 1, number, false, async (page, { name, s }) => {
      const { list, data } = await ask(page, async (s) => pack(await bake.builtAt(s), ['place', 'index']), s), stem = file('sites', name)
      write('sites', name, data, { s, list, surfaces: world.surfaces }, 'raw')
      fs.renameSync(stem + '.json', stem + '.list')
      await run(python(join(import.meta.dirname, 'unwrap.py'), stem))
      const { w, h, charts } = JSON.parse(fs.readFileSync(stem + '.charts'))
      const r = await page.evaluate(async ([s, charts, w, h]) => { const { bytes, ...r } = await bake.builtLight(s, charts, w, h); return { ...r, data: base64(bytes) } }, [s, charts, w, h])
      write('sites', name, [r.data], { s, w, h, gain: r.gain, levels: r.levels, list }, 'bc1')
    })
    await work('bodies', named ? [] : Object.keys(world.bodies).filter((n) => !is('bodies', n)), 2, number, false, async (page, name) => {
      const { list, data, nodes, pictures } = await ask(page, async (name) => {
        const { parts, nodes, pictures } = await bake.body(name)
        return { ...pack(parts.map(({ info, ...a }) => ({ ...info, ...a })), ['at', 'normal', 'uv', 'color', 'finish', 'index']), nodes, pictures }
      }, name)
      for (const [k, v] of Object.entries(pictures)) fs.writeFileSync(file('bodies', k + '.png'), Buffer.from(v.split(',')[1], 'base64'))
      write('bodies', name, data, { nodes, parts: list })
    })
    // The meter reads the game as it is, from a server that changes nothing.
    if (!named && !fs.existsSync(join(baked, 'meter.json')) && (!only || only.includes('meter'))) {
      const plain = await start(true)
      const rows = []
      await work('meter', Array.from({ length: world.way.length / world.meter.every }, (_, i) => i * world.meter.every), 1, plain, true, async (page, s) => {
        rows.push([s, ...await page.evaluate(async ([s, views]) => { const r = []; if (!game.meter) return Array(views).fill([1, 0]).flat(); for (let v = 0; v < views; v++) r.push(...await game.meter(s, v)); return r }, [s, world.meter.views])])
      })
      fs.writeFileSync(join(baked, 'meter.json'), JSON.stringify(rows))
    }
  } finally { for (const s of servers) s.kill() }
}
