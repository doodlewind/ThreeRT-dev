// node move.mjs PORT NAME QUERY: how much of a picture changes when only the eye does
import fs from 'node:fs'
import { browser, HERE, OUT } from '../paths.mjs'
const [port, name, query] = process.argv.slice(2)
const b = await browser()
const page = await b.newPage({ viewport: { width: 1280, height: 720 } })
page.on('pageerror', (e) => console.log('[pageerror]', String(e.stack).slice(0, 400)))
let n = 0; page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && n++ < 4) console.log('[' + m.type() + ']', m.text().slice(0, 500)) })
await page.addInitScript('window.__move = true'); await page.addInitScript({ path: HERE + '/shading/hookmove.js' })
await page.goto(`http://localhost:${port}/?${query}`)
await page.waitForFunction(() => window.longway?.started, null, { timeout: 60000 })
await page.waitForTimeout(2500)
await page.evaluate(() => { __watch.wide = 1280; __watch.high = 720; __watch.want = 1 })
await page.waitForFunction(() => Object.keys(__watch.pictures ?? {}).length === 8 || __watch.errors.length, null, { timeout: 20000 })
await page.waitForTimeout(300)
const r = await page.evaluate(() => ({ errors: __watch.errors.slice(0, 3), got: Object.keys(__watch.pictures ?? {}), ...(__watch.pictures?.by40 ? __watch.compare() : {}) }))
fs.writeFileSync(`${OUT}/out/move-${name}.json`, JSON.stringify(r)); console.log(name, r.got.join(), r.errors.map((e) => e.slice(0, 500)).join('\n'), r.w, r.h, 'mean', r.mean)
await b.close()
