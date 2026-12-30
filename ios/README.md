# ThreeRT for iOS: the game shell

`ios/` turns one game project into an iOS app. It is the iOS half of [threert](../cli/README.md); the Android half
is the ThreeRT player built with `--app` ([android/README.md](../android/README.md)). Both run the same native page,
so a game behaves the same on a handheld and an iPhone. A ray traced game (`"renderer": "hybrid"`) has
[another shell](../iphone/README.md#one-game-as-its-own-app).

```sh
threert build ios                      # build/ios/<Name>-dev.app for the simulator
threert run ios                        # build, install and launch in a booted (or newly booted) simulator
threert dev ios                        # the game from a dev server on this Mac, relaunched on save
threert build ios --release --iphone --identity "Apple Development: …" --profile <file.mobileprovision>
```

`node ios/build.ts --app <staged> --out <Name.app>` is the build underneath: the CLI stages the game with
`threert bundle` and passes the folder.

## What is in the app

| | |
| --- | --- |
| `Shell/Shell.m` | The UIKit shell: one scene, a `CAMetalLayer` view letterboxed to 16:9, a `CADisplayLink`, the splash, touches, game controllers, a hardware keyboard, the game's files, `localStorage`, and an error card that retries on tap |
| `Shell/threert.h` | The C interface of the native page |
| `../android/native` | The native page, built as a static library (`cargo rustc --crate-type staticlib`, targets `aarch64-apple-ios-sim` and `aarch64-apple-ios`). `src/ios.rs` exports the C interface; wgpu renders with Metal. |
| `build.ts` | clang, `actool` (the launch screen's colour), `plutil`, `sips` and `codesign`. No Xcode project. |

The app bundle holds the executable, `runtime.js` and `three.js` (the same bundles as the Android build), the staged
game in `app/`, the icons, an asset catalog with the launch screen's colour, and the licenses. It is landscape only, full screen, iOS 16 or newer, iPhone and iPad.

## How it runs a game

1. The launch screen is the splash's colour. The shell reads `app/app.json` and shows the splash until the game's
   first frame: the turning ThreeRT mark, or the game's own image and colour ([cli/README.md](../cli/README.md#splash)).
   It decides how the game will be played: with a connected controller it is
   controller mode, otherwise touch mode. Capabilities follow [android/INPUT.md](../android/INPUT.md): touch always;
   buttons and both sticks with an extended gamepad; text with a keyboard. A game that cannot be played on this
   device gets the error card with the reason.
2. The page starts at the drawable size (the game's `resolution`, or the screen's height if smaller) and evaluates
   `three.js`, then `game.js`, in a fresh JavaScriptCore realm.
3. Every frame the display link drives the page. The game's own files come from the shell, which reads them in `app/` (or
   from the dev server in a development build). For everything else the native page has connections of its own
   ([cli/README.md](../cli/README.md#network)).
4. Going to the background sends `suspend` to the game and stops drawing; coming back sends `resume`.

Controller buttons map to `a b x y l1 r1 l2 r2`, the D-pad, `start` (Menu) and `select` (Options). A keyboard maps
arrows, Space and Return (A), Escape (B), X and Y.

## Development builds

A build without `--release` adds three launch arguments (simulator, `xcrun simctl launch … <id> <args>`):

| | |
| --- | --- |
| `-threertDev http://127.0.0.1:8642` | Read `game.js` and every file from the dev server. `threert dev ios` passes it. |
| `-threertInput touch` or `gamepad` | Force a mode, for trying touch controls in a simulator that has the Mac's controller |
| `-threertDrive '[[ms, event], …]'` | Send input events at times after the first frame, for smoke tests nobody touches: `[[800, {"type":"touch","id":1,"phase":"down","x":480,"y":320}], [900, {"type":"touch","id":1,"phase":"up","x":480,"y":320}]]` |

Release builds ignore all three.

## On an iPhone or iPad

`--iphone` builds for `aarch64-apple-ios` and signs with your identity and a development profile that covers the
app's id (a wildcard team profile works; the app is signed under its own id). Install the result with
`xcrun devicectl device install app --device <udid> build/iphone/<Name>.app`. The dev server is not reachable from a
phone, so use the simulator for the dev loop. App Store and TestFlight packaging (an `.ipa`, a distribution profile,
upload) are not automated yet.

## Limits

- No sound: the shell has no audio output yet.
- No Xcode project means no Xcode debugging of the shell. Use `threert run ios` and read the console it prints.
