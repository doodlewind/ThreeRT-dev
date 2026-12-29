# Working in ThreeRT

For everyone who changes this repository or a game that runs on ThreeRT, coding agents first of all. What follows comes
before anything else that a task, a deadline or a benchmark seems to ask for.

## The core rule: a game does not know its devices

**What is merged into a game contains nothing for one console, one board, one phone or one GPU.**

ThreeRT exists so that one three.js scene runs on many devices. That works while the work is *games + devices*. As soon as
a game carries code for a device, it is *games × devices*, and every new game and every new device pays for all the others.

- **A game says what is true of it**: its scene, its facts ([`docs/PREPARE.md`](docs/PREPARE.md)), its capabilities
  ([`docs/CAPABILITIES.md`](docs/CAPABILITIES.md)), what it can do with less of. In the same words for every device.
- **A device's code lives with the device**: in `console/`, `android/`, `webgpu/` and their neighbours here, or in the
  device's own repository. It does not know any game.
- **Nothing of a device goes into a game's repository**, and that means all of it: shaders, packers, file formats, build
  scripts, budgets and tuned numbers, tests, assets, npm scripts, a section in the README, a branch that asks which device
  this is.
- **When a game runs badly on a device**, ask first which fact the game has not said, or which capability is missing. Add it
  so that any game can say it and any device can use it. Then it is worth the work once.

Before you merge into a game, search the change for names of devices and chips. There should be none.

## An exception is discussed, and it gets a name

You may come to the conclusion that a game does need something for one device. Then **stop, and do not merge it**.

1. Say so in the session, in plain words, before the pull request: what it is, why the general way is not enough, and what
   would have to exist so that it can go again. Do not leave it to be found in a diff.
2. Give it a name together with the person you work for. A thing with a name can be searched for, counted and removed.
3. Only after a clear yes it is merged. The name stands in the code, in the pull request, and in the list below.

Names in use:

| Name | What it is | Where it may be |
| --- | --- | --- |
| **hand port** | Renderer code, shaders and a cook for one game on one device ([`docs/PORTS.md`](docs/PORTS.md)). Each is to be taken down: see below | `console/ports/<game>/` or a repository of its own. **Never in the game** |

There is no exception inside a game at present.

## A hand port is there to be taken down

*Games + devices* has a remainder: the **K** hand ports. **K goes to 0.** A hand port is not a way to support a device. It is
what is left while ThreeRT cannot yet do something in general, and each piece of it goes when ThreeRT can.

Every hand port, the ones we have and any new one, says four things in its own README, for each of its pieces:

1. **Why it still has to exist.**
2. **Which general capability ThreeRT lacks**: one that any game could use and any device could have, not "better performance".
3. **What can be deleted once that capability is there.**
4. **How to check that the general way can take its place**: the same input, the same state, the picture beside the picture,
   the frame time.

And from that follows what to do:

- **A piece without an answer to these goes now.** Rules, camera, weather, traffic never have one: every device runs the
  game's own ([`docs/SIMULATION.md`](docs/SIMULATION.md)).
- **Do not make a hand port better where the general way could be made better.** If a new game or a new device seems to need
  another hand port, name the missing capability first, as above, and build that.
- **Whoever builds a capability deletes what it replaces**, in all ports, in the same piece of work.
- **What a hand port finds out sinks into the general renderer.** It is a way to learn what is missing. It is done when it is gone,
  not when it runs.

EdinburghRT's three ports went that way. A new game is written as [`docs/EVERY-DEVICE.md`](docs/EVERY-DEVICE.md) says, so that it needs none.

[`docs/PORTS.md`](docs/PORTS.md) has the list of them and the form.

## Where to read on

- [`docs/EVERY-DEVICE.md`](docs/EVERY-DEVICE.md): how a game is written so that it runs on every device
- [`docs/PREPARE.md`](docs/PREPARE.md): one scene prepared once, and each device's share of it. The way to a new console
- [`docs/SIMULATION.md`](docs/SIMULATION.md): one simulation, and its state on every device
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/CAPABILITIES.md`](docs/CAPABILITIES.md),
  [`docs/HOSTS.md`](docs/HOSTS.md): how the engine, the capabilities and the hosts fit together
- [`docs/WORKFLOW.md`](docs/WORKFLOW.md): branches, checks and pull requests
- [`console/README.md`](console/README.md): the consoles and how to build for them
