// The entry of a player without a game: that runs in an engine of its own (apart.ts), so one library does for all of them
// (library.py --app far.ts).
import { far } from './apart.ts'
import { run } from './player.ts'

run(far)
