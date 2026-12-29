# Worlds in pieces: a game that is larger than a console's memory

A game for Three.js draws a long world with materials that no console runs. Here is the way from its own source to a console:

1. `bake` runs the game in Chrome and has its own materials draw what stands still into pictures and vertices.
2. `pack` cuts that into pieces, each as fine as one console has room and time for.
3. `program` compiles the game's own simulation, camera, controls and sound for the console, with [`play/`](play) under it.
4. `send` puts all of it on the machine.

```sh
node console/world/make.ts bake    --port DIR --game DIR --out DIR
node console/world/make.ts pack    --port DIR --game DIR --out DIR --device ps3
node console/world/make.ts program --port DIR --game DIR --out DIR --device ps3
node console/world/make.ts send    --port DIR --game DIR --out DIR --device ps3 --host 192.168.0.2
```

`--device vita` is the whole difference for the other console. `pack` comes before `program`: the script has what it says of the
world. `bake` goes on where it stopped; `--from`, `--to` do only some pieces, `--only ground,sky` only some kinds.

## Who says what

| | Says | Knows nothing of |
| --- | --- | --- |
| The game | itself. It runs in a browser and has no line for this | consoles, bakes |
| Its description, a directory with the four files below | what there is in this world, where, and how exact it has to look | consoles |
| A console's `world.mjs` ([PS3](../ps3/world.mjs), [Vita](../vita/world.mjs)) | how many triangles, texels and pieces, the order of its bytes, and the commands that only it needs | games |
| This directory | everything else | either |

[`example/`](example) is a whole one in 80 lines beside its game: a ball that rolls round a hill, with no water, mountains, plants
or sound. [`ports/longway`](../ports/longway) has all of those.

A new game changes nothing in a console's directory, and a new console nothing in a game's.
[`check.mjs`](check.mjs) looks for names of one in the other.

## The description of a world

| File | Where it runs | What it has |
| --- | --- | --- |
| `facts.js` | Node | Numbers; what is not said has a plain value ([`facts.mjs`](facts.mjs)). The way through the world (`way`), how long a piece is, bands of ground and water with the error that each may have, where much stands close by (`dense`), sites, plants, how the light and the lens are (`look`, `develop`), and `source`: lines of the game's programs that a bake has to have otherwise |
| `world.js` | Chrome, in the bake | Which of the game's objects are what: ground, water, `ranges` far off, things, sites, sky, bodies. It draws nothing |
| `play.ts` | the console | `run({ controls, tick, picture, … })` of `threert:world`: the game's own modules, called as its page calls them |
| what `play.ts` needs | the console | Where bodies are, and the sun and air at a place, if the game has them only in modules that draw |

`picture()` gives back a station on the way, three.js's camera, the time and the light. A body is `stand(name, node, place)`, and what
moves on it `hang(name, node, on, place)`. Which level of what is drawn, what is fetched next, how fine the picture is and when it
gets coarser to stay in time is never asked of the game.

## What a game finds under it

The game's modules are compiled as they are. [`play/page.ts`](play/page.ts) and [`play/sound.ts`](play/sound.ts) are as much of a browser as they ask for:

| A game says | On a console |
| --- | --- |
| `navigator.getGamepads()` | The pad with the standard mapping, analogue sticks |
| `pointerdown`, `pointermove` on a canvas | The right stick, as a finger that drags from the middle |
| `AudioContext`, buffers, gains, filters, pans, delays | Voices and buses of the console's mixer |
| `XMLHttpRequest`, `Blob`, timers, `AbortController`, `performance.now()` | Files beside the program, and the frame's clock |
| `three`, `three/webgpu` | Three.js's own mathematics. What draws is an error of the bundler, with the name of the module |

## What it cannot do yet

- The world lies along one way, a round. One that is open to all sides needs pieces in two directions.
- What was baked stands still: clouds, waterfalls and foam. Grass, leaves and small waves move.
- The programs in [`shaders/`](shaders) are by hand in Cg, for any world in pieces, with a game's numbers from `look`. A game's own
  materials get to a console only as what the bake saw.
- Light on bodies has two heights of the sun and sixteen sides.
- `source` changes text in a copy of the game's modules. A game that has another line there ends the bake with an error.
