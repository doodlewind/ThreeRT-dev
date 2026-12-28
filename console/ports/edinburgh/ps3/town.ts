// Everyone else in the street, as far as this renderer shows them: the walk says where they are.
import type { State } from '../walk/simulation.ts'
import { car, walker } from './nodes.ts'

/** Hands what is near enough to the renderer. Nobody stands below the street's lowest paving: there is no ground there. */
export function draw({ people, cars, weather, camera: eye }: State) {
  for (let i = 0; i < people.length; i++) {
    const p = people[i]!, near = Math.hypot(p.x - eye.x, p.y - eye.y)
    if (p.z > 70 && near < 62) walker(i, p, near)
  }
  for (let i = 0; i < cars.length; i++) {
    const c = cars[i]!
    if (c.z > 70 && Math.hypot(c.x - eye.x, c.y - eye.y) < 110) car(i, c, weather.headlights)
  }
}
