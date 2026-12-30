// Where everything is. GAME is a checkout of the game with its packages installed; OUT takes whatever is made.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
export const HERE = import.meta.dirname, ROOT = resolve(HERE, '../..'), OUT = resolve(process.env.OUT ?? join(ROOT, 'out/any-game'))
if (!process.env.GAME) throw new Error('GAME=... is a checkout of the game (README.md)')
export const GAME = resolve(process.env.GAME), use = createRequire(join(ROOT, 'package.json'))
for (const d of ['rec', 'out', 'shots', 'tree']) fs.mkdirSync(join(OUT, d), { recursive: true })
/** Chrome with WebGPU and nobody looking. */
export const browser = () => use('playwright-core').chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu', '--mute-audio', '--autoplay-policy=no-user-gesture-required'] })
