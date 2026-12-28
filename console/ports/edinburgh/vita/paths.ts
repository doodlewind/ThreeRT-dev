import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const root = resolve(import.meta.dir, '..')
export const out = join(root, 'out/vita')
export const title = 'P25BFE5E2'
const checkout = [
  process.env.POCKET_DEVKIT_ROOT,
  // Beside the checkout of ThreeRT.
  join(root, '../../../../pocket-devkit'),
].find((dir) => dir && existsSync(join(dir, 'vita/tools/vita-dev.ts')))
if (!checkout) throw Error('Set POCKET_DEVKIT_ROOT to the Pocket Devkit checkout')
export const devkit = realpathSync(checkout)
export const pocket = join(devkit, 'vendor/pocketjs')

export const share = join(devkit, '.pocket-build/vita-usb/share')
export const standaloneTitle = 'EDINRT001'
