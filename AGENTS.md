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
| **hand port** | A whole version of one game for one device, with a cook, shaders and renderer code of its own ([`docs/PORTS.md`](docs/PORTS.md)) | `console/ports/<game>/` or a repository of its own. **Never in the game** |

There is no exception inside a game at present.

## Where to read on

- [`docs/PREPARE.md`](docs/PREPARE.md): one scene prepared once, and each device's share of it. The way to a new console
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/CAPABILITIES.md`](docs/CAPABILITIES.md),
  [`docs/HOSTS.md`](docs/HOSTS.md): how the engine, the capabilities and the hosts fit together
- [`docs/WORKFLOW.md`](docs/WORKFLOW.md): branches, checks and pull requests
- [`console/README.md`](console/README.md): the consoles and how to build for them
