// Chrome with a game's world in it: as a bake wants it (./serve.mjs), or `plain`, as the game is.
import { fork } from 'node:child_process'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

export function pages({ port, game, baked, world }) {
  const servers = []
  /** A server for the game; its port. */
  const start = (plain) => {
    const child = fork(join(import.meta.dirname, 'serve.mjs'), [game, port, baked, ...(plain ? ['plain'] : [])])
    servers.push(child)
    return new Promise((done, fail) => child.once('message', done).once('exit', () => fail(new Error('the game cannot be served'))))
  }
  // Only what a page has to know of the facts: numbers.
  const told = JSON.stringify({ piece: world.piece, tile: world.way.tile, length: world.way.length, bands: world.ground.bands, water: world.water.bands, rows: world.ranges.rows, sunny: world.sunny })
  async function open(number, plain, [w, h] = plain ? [640, 360] : [1280, 720]) {
    const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--enable-dawn-features=allow_unsafe_apis'] })
    const page = await browser.newPage({ viewport: { width: w, height: h } })
    let n = 0
    page.on('console', (m) => { if (m.type() !== 'debug' && !/favicon/.test(m.location().url) && n++ < 8) console.log(`[${m.type()}]`, m.text().slice(0, 900)) })
    page.on('pageerror', (e) => console.log('[pageerror]', e.stack))
    await page.goto(`http://localhost:${number}/bake.html?w=${w}&h=${h}${plain ? '&plain' : '&facts=' + encodeURIComponent(told)}`)
    await page.waitForFunction(() => window.ready != null, null, { timeout: 60000 })
    await page.evaluate(() => window.ready)
    return { browser, page }
  }
  return { start, open, close: () => { for (const s of servers) s.kill() } }
}
