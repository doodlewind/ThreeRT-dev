# One simulation, whoever draws it

A game that is to run on a console next to the browser is written once more, as a rule: the rules, the camera, the
weather, the traffic, in the console's own code. Then there are two games, and they drift apart.

Here there is one. **What happens in a game is a module without a picture. Every device runs that module as it is, and
draws its state.** The game does not know the devices, and a device writes none of the game's rules.

```text
                  walk/simulation.ts, the same file everywhere
 a pad,      ┌───────────────────────────────────────────────┐        state
 a finger, ─►│  advance(seconds, input)      press("night")  │ ─► numbers in a shape ─► three.js in a browser
 a script    └───────────────────────────────────────────────┘    that never changes    a console's renderer
  as words                  asks: inside? elevation?
```

[EdinburghRT](https://github.com/threert/EdinburghRT/blob/main/WALK.md) is built like this: one walk in a browser, on a
PlayStation 3, on a PlayStation Vita and on a CardputerZero.

## What the game does

Four things, and all of them are good for the game itself:

1. **What happens imports nothing that draws**: no three.js, no page, no package. It needs a few functions of three's
   `MathUtils`, not three.
2. **What somebody asks for has a name**: `press("weather")`, `move: { x, y }`. A keyboard, a pad and a finger are tables
   from their keys to these words. So a device with other buttons is one more table, and not in the game.
3. **The state is a plain object**: numbers, booleans, objects and lists of them, and its shape never changes. What nobody
   is told by a number (names, places that stay) is not in it.
4. **The same input gives the same state.** No clock and no chance of its own. Time comes in as seconds.

What a device draws changes nothing in the state: whoever is left out of a small picture still walks there.

## What ThreeRT does with it

`console/state` has what a console needs between such a module and its renderer. It knows no game, and a game says nothing
extra for it.

```sh
node console/state/bundle.ts app.ts out/app.js --state state.ts --rust src/state.rs --of "the game"
```

- **`app.ts`** is the device's: it calls the simulation once a frame and says what its buttons mean.
- **The bundle** has the game's own modules and nothing that stands in for another. If one of them wants three.js, the error
  says which. Keep what draws apart from what happens, then there is nothing to fake.
- **`state.ts`** exports the state as it is before the first frame. The layout of a row of numbers is made from that object.
  The script finds `write(state, row)` in `threert:state`, and Rust has structs with the game's own names:
  `state.weather.rain`, `state.people[3].yaw`. Nobody counts places in an array by hand.
- **The first number is a digest** of all names and kinds. A program that was built for another state says so at its first
  frame, and does not draw wrong numbers.
- **`facts`**, if `state.ts` exports them, become constants: what the game knows from the start.

The script is compiled ahead of time by [tsn](https://github.com/typenoon/tsn) where there is no JavaScript engine, or
evaluated where there is one (`--iife`).

## Is it the same game there?

A recording is a script too: `step(n)` plays its frame `n`. One tool plays it here and on every engine that the game runs
on, and compares all numbers of the state.

```sh
node console/state/replay.ts recording.ts out/replay --native               # here, and compiled by tsn for this machine
node console/state/replay.ts recording.ts out/replay --logs console.log     # what a console wrote while it ran out/replay/replay.js
```

The recording brings its input and its ground, so nothing depends on where it runs. Record a visit to everything: each
action, each place, a pause, a stall.

## How to tell that the boundary is right

- A second game goes through `console/state` without a change there. (`console/state/test/cards.ts`: the battle of
  `examples/cards`, which was never written for it.)
- A new device adds a table of buttons and a renderer. The game's repository stays as it is.
- A new number in the game's state reaches every device at its next build, under its name.
