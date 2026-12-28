// The entry of an app without a script of its own. One that has a game behind it brings a `Play` in the place of `route`
// (library.py --play).
import { run } from './player.ts'
import { route } from './route.ts'

run(route)
