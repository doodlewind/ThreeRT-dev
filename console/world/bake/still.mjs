// What the game itself shows at places on its way, to lay beside a console's picture: world.js's `picture(s, view)` draws it and
// gives back the canvas.
import fs from 'node:fs'
import { join } from 'node:path'
import { facts } from '../facts.mjs'
import { pages } from './browser.mjs'

export async function stills({ port, game, baked, out, at, views }) {
  const { start, open, close } = pages({ port, game, baked, world: await facts(port, game) })
  fs.mkdirSync(out, { recursive: true })
  try {
    const { browser, page } = await open(await start(true), true, [1280, 720])
    for (const s of at) for (const view of views) {
      const url = await page.evaluate(async ([s, view]) => { const c = await game.picture(s, view); return typeof c === 'string' ? c : c.toDataURL('image/png') }, [s, view])
      fs.writeFileSync(join(out, `${s}-${view}.png`), Buffer.from(url.split(',')[1], 'base64'))
    }
    await browser.close()
  } finally { close() }
  console.log(at.length * views.length, 'stills in', out)
}
