// What a world in pieces (../world) is on this console: see ../ps3/world.mjs. Its screen is half as fine, and it draws a
// fifth of the triangles.
import { join } from 'node:path'
import { forGxm } from './tools/texels.mjs'

const HERE = import.meta.dirname, STILL = ['env', 'PLAYER=areas', 'bun', join(HERE, 'tools/still.ts')]

export default {
  name: 'vita',
  order: 'little',
  cube: 2048,
  texels: forGxm,
  pixel: 0.0012,
  ground: [{ mip: 1, off: 3 }, { mip: 2, off: 8 }, { mip: 4, off: 9, free: true }],
  ranges: { off: 2.6, lock: (level) => level < 1, skirt: 6 },
  /** One level coarser than they were baked, and no more triangles in a piece than this for each. */
  things: { solid: [9000, 3000, 1100], sheet: [2500, 900, 300], leaves: [17000, 5000, 0], cards: [9000, 4500, 1800], grass: [5200] },
  bodies: 0.003,
  reach: { ground: [2, 6, 22], things: [1, 3, 16], water: 20, dense: { ground: [2, 4, 18], things: [1, 2, 12], late: 1 } },

  /** What all share is in its order after ./tools/scene.py; large files go on the card in volumes, for what a cable loses is sent again. */
  pack: ({ out, files, python }) => [
    python(join(HERE, 'tools/scene.py'), join(files, 'scene.pak'), join(files, 'world.pak')),
    ['sh', '-c', 'mkdir -p "$1/card" && cd "$2" && for f in areas?.pak world.pak sounds.pak; do split -b 8m -a 3 -d $f "$1/card/$f."; done; cp *.bin "$1/card/"', 'sh', out, files],
  ],
  program: ({ out, app, python }) => [
    python(join(HERE, '../still/app/library.py'), '--app', app, '--out', join(out, 'library'), '--vita'),
    [...STILL, 'build', join(out, 'library'), join(out, 'player')],
  ],
  /** With Pocket Devkit open on a Vita on USB. Its own compiler makes the shaders, once. */
  send: ({ out, data }) => [
    ['env', '-u', 'PLAYER', 'bun', join(HERE, 'tools/still.ts'), 'compiler', join(out, 'compiler')],
    ['env', '-u', 'PLAYER', 'bun', join(HERE, 'tools/still.ts'), 'boot', join(out, 'compiler')],
    ['sh', '-c', 'cd "$1/.." && ONLY="$(ls world/shaders vita/areas/shaders | sed -n "s/\\.[vf]\\.cg$//p" | sort -u | tr "\\n" ,)post,quad,average,blur" bun vita/tools/still.ts programs "$2/card/programs.bin" vita/areas/shaders "$3" world/shaders ps3/native/shaders', 'sh', HERE, out, data],
    [...STILL, 'boot', join(out, 'player')],
    ['env', 'WAIT=1200', ...STILL, 'card', join(out, 'card')],
    [...STILL, 'boot', join(out, 'player')],
  ],
}
