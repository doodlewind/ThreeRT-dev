# Client and project compatibility

The project publisher, installed player and GPU change independently. A player
downloads the project's code and assets, but provides its own copy of Three.js
and the hybrid renderer. A new game build can therefore reach a player released
months earlier. See [project packaging](PROJECTS.md), how a player
[finds and fetches a new build](CONTENT-UPDATES.md) and the
[ray tracing switch](RAY-TRACING-SWITCH.md).

## Which version makes a decision?

| Signal | Decision |
| --- | --- |
| Project `version` and `build` | Identify the publisher's release. A change to the digest of `files.json` triggers an update. |
| Package `format` | Select the required container contract before committing any files. All clients in this release understand format 1. |
| `renderer`, entry, module plan and files | Determine whether the installed player can start the project. A new required renderer needs explicit support. |
| `hybrid` and optional `hybridV2` | Describe a portable lighting setup and additive preferences. The player can ignore unsupported preferences one at a time. |
| Actual device capabilities and user preference | Decide whether tracing can run and whether it should run. Hardware availability, explicit off and a setup error are separate states. |
| Client and SDK versions | Identify release builds for tests, support and updates. They do not select a code path in a game. |

The baseline includes the game's JavaScript. A format-1 game must run against
the globals provided by the supported players. Feature-test newer methods in
game code, and supply a working path when they are absent. A settings adapter
cannot supply a missing JavaScript API.

## Writer contract

Authors use the SDK's strict [settings](../packages/three/src/hybrid/settings/settings.ts)
in `threert.json`. The CLI, API and desktop flags still diagnose mistakes.
`threert package` calls [packageHybrid](../android/catalog/hybrid-package.ts)
to compile the publishing format.

1. Validate all source fields. Resolve an explicit preset into ordinary scale,
   sample, bounce and transparency settings. Preserve zero, false and explicit
   overrides. The [sample resolver](../packages/three/src/hybrid/settings/quality.ts)
   is shared with the renderer, including the rule for redundant ambient
   occlusion. A missing preset leaves the choice with the device.
2. Put original options in `hybrid`. Never serialize a preset name. Give an
   older reader a complete, usable setup even if it discards every new key.
3. Keep `targetFps`, `maxRenderPixels`, `nearLights`, per-effect ray scales and
   temporal upscaling in `hybridV2`. Temporal upscaling carries `auto` in the base.
   Omit the extension when empty. This is still package format 1.

For example, the source setting `{"quality":"high","diffuseBounces":1,
"reflectionSamples":4,"upscaler":"temporal","targetFps":60}` produces
the following two fields.

```json
{
  "hybrid": {
    "renderScale": 0.87, "rayScale": 0.5, "shadowSamples": 4, "aoSamples": 0,
    "diffuseSamples": 4, "reflectionSamples": 4, "diffuseBounces": 1,
    "reflectionBounces": 1, "maxTransparentLayers": 8, "maxTransmissionCrossings": 8,
    "upscaler": "auto"
  },
  "hybridV2": { "targetFps": 60, "upscaler": "temporal" }
}
```

## Reader contract

Every host passes both objects into the shared page runtime. The original
`hybrid` object can name a current preset.
[readPackageHybrid](../android/catalog/hybrid-package.ts) applies the valid
fields of the base first, then supported refinements.
Malformed or unknown optional values produce a diagnostic where the page sees
them. A rejected override leaves the last valid value intact. The extension
has an allowlist and cannot change the ray tracing switch.

Explicit effect switches and bounce rules can still change the final sample
counts. Android applies its handheld budget before the page boots, removing
desktop scale overrides and refinements. The user's switch remains independent
of the package. GPU support and native setup are still checked normally.

`threert package` also writes `builtWith` (`{sdk, three}`): the versions the package was made with. It is information
for the [compatibility report](DIAGNOSTICS.md). A reader must not refuse a package because of it.

## Update safety

* Check container format, renderer, entry and matching module digest before
  replacement. Verify content as it arrives. A cache hit uses the previously
  checked content-addressed blob.
* Commit a complete candidate by atomic replacement. A failed download,
  incompatible candidate or incomplete file set leaves the previous plan
  available. A first install without a usable plan reports an error. Cancelling
  an Android install must not start the game.
* Apple, Windows and Android remember the installed plan's URL separately from the
  repository's latest URL. A changed GitHub manifest cannot redirect a
  cached launch to a new root while an update is pending. If a legacy cache
  lacks that URL, use the last known project address. Prefer the installed
  package's input declaration, with the repository declaration for older plans.
* The commit point certifies an intact, understood package. It cannot predict
  arbitrary game logic or driver failures after launch. Keep the last known
  good publication and its immutable assets available for operational rollback.
  Exercise native rendering before promotion.

## Evolving the contract

| Change | Publication rule |
| --- | --- |
| Rename or rebalance a preset | Expand it during packaging. Published packages keep their numbers. |
| Add an optional field or an enum value | Classify it explicitly in the typed wire table. Route new preferences to the extension with a defined baseline. Test an unaware reader. |
| Increase an existing numeric limit | Preserve the old legal range in the base. Add a separately negotiated refinement before emitting higher values. |
| Require a new script API, renderer or incompatible layout | Keep a compatible artifact at the existing package URL. Introduce a separate versioned publication and a required format for the breaking artifact. Ship readers first, then promote the new publication. |

An old binary cannot enforce a new optional `minimumClient` key. Avoid
repurposing a legacy URL or using an app-version comparison to simulate
capability detection. For a future mandatory contract, retain old decoders,
add a test for an unsupported first install, and prove that an installed copy
survives rejection of an update. Retire an old baseline only as an explicit
support decision.

## Release checks

* Run `npm test`, `npm --prefix android test` and `bash android/tests/jvm.sh`.
  Both Apple builds run the [Swift cache tests](../macos/tests/packages.swift).
  `dotnet run --project windows/tests -- android/catalog/test/admission.tsv`
  exercises the Windows reader on any .NET 8 machine.
* The root test suite builds a minified player and checks the renderer with
  portable and unknown preferences. Client builds run the same
  check against their own bundle. To include older clients, supply their trusted
  page scripts as additional arguments. This executes the supplied JS.
  No GPU is involved in this construction check.

```sh
node tools/check-package-compat.ts macos/build/page/three-hybrid.js \
  /path/to/old/ThreeRT.app/Contents/Resources/page/three-hybrid.js
```

* On ray-query hardware check an actual old player against a new package,
  then a new player against frozen old packages, the current package, and
  a deliberately unknown optional preference. Verify a presented traced
  frame, off with reason `disabled`, and a traced frame after re-enabling.
  Also check a launch with the preference already off.
* On Apple hosts use a dedicated `THREERT_DATA` directory, `THREERT_OPEN`,
  `THREERT_DIAGNOSTIC=1` and `THREERT_STATE`. Set `THREERT_INSTALLED=1`
  to exercise the installed plan without an automatic package update.
  See [Hooks.swift](../macos/ThreeRT/Hooks.swift). Older releases may write
  to shared preferences, so use a separate test account or application domain.
* Verify fresh installation and upgrade, an offline relaunch, an incompatible
  replacement, and recovery on the next valid update. Compare both package
  URL aliases and all decoded file hashes when publishing a manifest-only fix.
