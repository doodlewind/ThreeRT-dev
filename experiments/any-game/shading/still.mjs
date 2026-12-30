// The car and the camera stand; only time goes on. How much of the picture changes? node still.mjs PORT NAME QUERY
import fs from 'node:fs'
import { browser, HERE, OUT } from '../paths.mjs'
const [port, name, query] = process.argv.slice(2)
const b = await browser()
const page = await b.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: 'no-preference' })
await page.goto(`http://localhost:${port}/?${query}`)
await page.waitForFunction(() => window.longway?.started, null, { timeout: 100000 })
await page.waitForTimeout(2500)
await page.evaluate(() => { const d = longway.drive, r = longway.director, tick = d.tick, f = r.frame; let kept; d.tick = (dt) => { d.state.time += dt }; r.frame = function (...a) { return kept ??= structuredClone(f.apply(this, a)) } })
await page.waitForTimeout(2500)
const shot = async () => 'data:image/png;base64,' + (await page.screenshot()).toString('base64')
const at = [0, .1, 1, 5, 15], shots = [], time0 = await page.evaluate(() => longway.drive.state.time), t0 = Date.now()
for (const t of at) { await page.waitForTimeout(Math.max(0, t * 1000 - (Date.now() - t0))); shots.push(await shot()) }
const time1 = await page.evaluate(() => longway.drive.state.time); await page.goto('about:blank')
const res = await page.evaluate(async (shots) => { const px = []; for (const s of shots) { const i = new Image(); i.src = s; await i.decode(); const c = new OffscreenCanvas(1280, 720), x = c.getContext('2d'); x.drawImage(i, 0, 0); px.push(x.getImageData(0, 0, 1280, 720).data) } return px.slice(1).map((p) => { const q = px[0]; let sum = 0, over = 0, over10 = 0, n = 0; for (let i = 0; i < p.length; i += 4) { const e = (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2])) / 765; sum += e; n++; if (e > .03) over++; if (e > .1) over10++ } return [sum / n * 100, over / n * 100, over10 / n * 100].map((x) => x.toFixed(2)).join('/') }) }, shots)
shots.forEach((s, i) => fs.writeFileSync(`${OUT}/shots/still-${name}-${i}.png`, Buffer.from(s.split(',')[1], 'base64')))
console.log(name.padEnd(7), at.slice(1).map((t, i) => t + 's ' + res[i]).join('   '))
console.log(name, 'time went on by', (time1 - time0).toFixed(1)); await b.close()
