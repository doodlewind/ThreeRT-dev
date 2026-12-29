// What the programs in ../shaders read beside the renderer's own: where each begins in one array.
import * as host from './host.ts'
const NAMES = 'p_sun p_look p_film p_air:2 p_near p_side:4 p_around:6 p_beam p_ahead p_cast p_go p_veil:17'
export const SUN = 0, LOOK = 4, FILM = 8, AIR = 12, NEAR = 20, SIDE = 24, AROUND = 40, BEAM = 64, AHEAD = 68, CAST = 72, GO = 76, VEIL = 80, ROWS = 37
export const params = new Float32Array(ROWS * 4)
host.submit(host.NAMES, host.words(NAMES.split(' ')), 0)
export const send = () => host.submit(host.PARAMS, params, ROWS)
