// What a world in pieces (../world) is on this console: how its bytes go, and how much of it there is room and time for.
// Nothing here knows a game.
import { join } from 'node:path'

const HERE = import.meta.dirname, TITLE = (id) => id + '00001'
export default {
  name: 'ps3',
  order: 'big',
  /** Where a cube of six pictures may begin in a piece. */
  cube: 128,
  /** Radians of a pixel of what one looks at. */
  pixel: 0.0008,
  /** The ground's three levels: which of its pictures' each begins with, and how far off its surface may be, in units of each band's own error. */
  ground: [{ mip: 0, off: 0.4 }, { mip: 1, off: 1.5 }, { mip: 3, off: 6 }],
  /** What is far: how far off, in texels. `lock` is for the levels whose border stays; the others get a skirt of so many texels. */
  ranges: { off: 1.7, lock: () => true, skirt: 0 },
  /** What stands about has as many triangles as it was baked with. */
  things: null,
  /** How far off the surface of a body may be, for each metre that the eye keeps away. */
  bodies: 0.0008,
  /** Pieces ahead that have the first level, the first two, and any. The second set is for where much stands close by; `late` is for the later half of a piece there. */
  reach: { ground: [3, 8, 24], things: [2, 5, 20], water: 20, dense: { ground: [2, 5, 24], things: [1, 3, 20], late: 2 } },

  /** The commands for its programs: a script through tsn, and the shaders through Cg. */
  program: ({ out, files, app, id, title, shaders }) => [
    ['python3', join(HERE, 'tools/native.py'), '--out', join(out, 'exe'), '--app', app, '--appid', TITLE(id), '--title', title, '--pkg'],
    ['cp', join(out, 'exe/EBOOT.BIN'), files],
    ['python3', join(HERE, 'tools/shaders.py'), join(files, 'shaders'), join(HERE, 'native/shaders'), ...shaders],
  ],
  /** By its package the console knows it, once; what a package holds is replaced after that. */
  send: ({ out, files, host, id }) => [
    ['python3', join(HERE, 'tools/device.py'), host, 'ensure', join(out, 'exe', TITLE(id) + '.pkg')],
    ['python3', join(HERE, 'tools/device.py'), host, 'push', TITLE(id), files],
  ],
}
