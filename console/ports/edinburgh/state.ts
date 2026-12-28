// What console/state of ThreeRT makes the renderers' structs from: the walk's state as it is before the first frame (its
// shape does not depend on the ground), and what of the walk never changes.
import { statures } from './walk/crowd.ts'
import { moods } from './walk/forecast.ts'
import { stops } from './walk/play.ts'
import { simulate } from './walk/simulation.ts'

export default simulate({ inside: () => true, elevation: () => 87 }).state

/** The hours whose sun the ports' light is baked for: of the dry street, and of the one after the rain. */
export const baked = [moods[0]!.hour, moods[3]!.hour] as const

export const facts = { baked: [...baked], statures, stops: stops.map(({ name, x, y }) => ({ name, x, y })) }
