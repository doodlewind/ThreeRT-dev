// What the shaders read beside the renderer's own (scene.h, SCENE_NAMES): where each begins in one array.
import * as host from 'node:wasi'
const NAMES = 'p_sun p_look p_film p_air:2 p_near p_side:4 p_around:6 p_beam p_ahead p_cast p_go p_veil:17'
export const SUN = 0, LOOK = 4, FILM = 8, AIR = 12, NEAR = 20, SIDE = 24, AROUND = 40, BEAM = 64, AHEAD = 68, CAST = 72, GO = 76, VEIL = 80, ROWS = 37
export const params = new Float32Array(ROWS * 4)
export const words = (list: string[]) => Uint8Array.from([...(list.join('\0') + '\0\0')].map((c) => c.charCodeAt(0)))
host.submit(0, words(NAMES.split(' ')), 0)
