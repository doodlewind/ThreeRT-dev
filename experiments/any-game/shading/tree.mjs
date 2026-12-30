// node tree.mjs PORT NAME QUERY: the game's scene tree, and how much of it moves
import fs from 'node:fs'
import { browser, HERE, OUT } from '../paths.mjs'
const [port, name, query] = process.argv.slice(2)
const b = await browser()
const page = await b.newPage({ viewport: { width: 1280, height: 720 } })
await page.goto(`http://localhost:${port}/?${query}`)
await page.waitForFunction(() => window.longway?.started, null, { timeout: 60000 }); await page.waitForTimeout(2000)
const r = await page.evaluate(async () => {
  const { world } = longway.rt, { scene } = world, list = [], ids = new Map()
  scene.traverse((o) => { ids.set(o, list.length); list.push(o) })
  const snap = () => list.map((o) => Array.from(o.matrixWorld.elements)), local = () => list.map((o) => [o.position.toArray(), o.quaternion.toArray(), o.scale.toArray()].flat())
  const moved = new Uint32Array(list.length), own = new Uint32Array(list.length); let was = snap(), wl = local(), n = 0
  const t = { update: 0, matrices: 0, updates: 0 }
  const up = world.update; world.update = function (...a) { const s = performance.now(), v = up.apply(this, a); t.update += performance.now() - s; t.updates++; return v }
  for (let i = 0; i < 60; i++) { await new Promise(requestAnimationFrame); const now = snap(), l = local(); for (let k = 0; k < list.length; k++) { if (now[k].some((v, j) => v !== was[k][j])) moved[k]++; if (l[k].some((v, j) => v !== wl[k][j])) own[k]++ } was = now; wl = l; n++ }
  for (let i = 0; i < 2000; i++) { const s = performance.now(); scene.updateMatrixWorld(true); t.matrices += performance.now() - s }
  const up2 = (o) => { for (; o; o = o.parent) if (!o.visible) return false; return true }
  return { objects: list.length, meshes: list.filter((o) => o.isMesh).length, seen: list.filter((o) => o.isMesh && up2(o)).length, moved: moved.filter((v) => v > 0).length, own: own.filter((v) => v > 0).length, update: t.update / t.updates, matrices: t.matrices / 2000,
    tree: list.map((o, i) => ({ p: ids.get(o.parent) ?? -1, m: +!!o.isMesh, v: +o.visible, auto: +o.matrixAutoUpdate, own: own[i], moved: moved[i], name: o.name, n: o.geometry?.attributes.position?.count, x: local()[i].map((v) => +v.toPrecision(7)) })) }
})
fs.writeFileSync(`${OUT}/out/tree-${name}.json`, JSON.stringify(r.tree)); delete r.tree; console.log(name, r); await b.close()
