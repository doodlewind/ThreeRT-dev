# macos/Widget: the host of things on the Mac's desktop

What `threert build macos` puts around a page ([docs/WIDGETS.md](../../docs/WIDGETS.md)), and parts for programs of their own.

```
Kit/        Widget.swift    the panel: shape, move, size, pin, menu, files, whether anybody sees it
            Page.swift      one running page, its frames, timers and events (../../ios/Shell/threert.h)
            Overlay.swift   the page's HTML, in a web view that loads nothing
            Content.swift   the page's files and the host's contract
            Keys.swift      keys as the web names them
            Hooks.swift     for scripted runs
App/        main.swift      the program for one packaged page
tests/      widget.ts       uses two built widgets by script (run.ts: how)
```

## Between frames nothing runs

After every call into the page the host asks `threert_rest()` how long it can be left alone. The display's clock ticks only
while the page asks for frames, a timer waits for its next timer, and `threert_set_waker` calls when work done elsewhere is
ready. The pointer is followed by the system's mouse-moved events, which need no permission.

On the page's side (`boot.demand`), its markup is looked at after its code ran, not on a clock, and three.js asks for frames
only for an animation loop (`android/runtime/demand.ts`).

## A program of your own

Compile `Kit/*.swift` with your sources and the header `ios/Shell/threert.h`, link the native library, and put ThreeRT's four
scripts into the bundle. `cli/src/macos.ts` exports each step (`scripts`, `library`, `macApp`):

```swift
let contract = try Contract(at: resources.appendingPathComponent("threert.host.json"))      // yours
let widget = Widget(name: "Player", contract: contract, keep: support.appendingPathComponent("place.json"), size: contract.size)
widget.items = { [Widget.Item("Library…") { showLibrary() }] }                              // more in its menu
widget.onDrop = { urls in library.add(urls) }                                               // files are yours, not the page's
widget.onHover = { on in controls(on) }                                                      // the pointer is on a solid part
widget.onMessage = { type, m in if type == "host" { … m["value"] … } }                      // ThreeRT.host.post(value)
widget.open(Page.Launch(title: "Player", content: PageContent(pageFolder), scripts: scripts, contract: contract, host: ["messages": true]))
widget.page.post(["time": 12.5])                                                            // ThreeRT.host.onMessage
```

`PageContent(folder, more:)` serves files to the page that are not in its package. The page reaches nothing else: no network, no
files, no other API of the program. `ThreeRT.widget` does what your contract lists: without `widget.move` a page cannot move
the thing, without `widget.near` it does not learn where the pointer goes, and `close()` quits only a program of the form
`widget`. What the contract says `varies`, name in `Page.Launch.present` when it is there.

There is one page in a process.
