# ThreeRT for Windows

The Windows client does what the macOS client (`macos/`) does: a library of GitHub projects (a repository with a `threert.json` that names a published package; EdinburghRT is featured) and, when **Settings › Meshy Land games** is on (off by default), Meshy Land's checked titles (the Android client's catalog and module plans), and a player that runs the Android client's page. Package sizes are what a download moves and what it keeps (a HEAD per file, `Http.EncodedLength`), and the player shows the title's poster and its loading stage until the first frame.

| Part | What it is |
| --- | --- |
| `app/` | The shell: WinUI 3 in C#, unpackaged and self-contained. Design from ThreeRT 0.4 for Windows (`Ink.cs`, `UI.cs`); library, player and input mirror `macos/ThreeRT/*.swift` |
| `../android/native` | The page, as `threert_android.dll`: JavaScriptCore, ThreeRT WebGPU on DirectX 12 (ray queries for hybrid projects), PocketJS. Its C ABI is `src/ios.rs`, the one the macOS and iOS shells call; `src/win.rs` holds what differs on Windows |
| `installer/` | Inno Setup 6, per user, the same AppId and `threert://` / `threerts://` protocols as 0.4 (installs over it) |
| `build.ts` | Builds everything on a Mac, with a Windows machine over ssh for `dotnet publish` and Inno Setup |

## How the page runs

- **Surface.** The player is a XAML `SwapChainPanel`; its `ISwapChainPanelNative` is the `layer` passed to `threert_start`, and wgpu makes a DirectX 12 composition swap chain on it (`WGPU_BACKEND=dx12`). The panel is laid out at the drawable's pixel size and scaled to the 16:9 box.
- **JavaScript.** JavaScriptCore is Playwright's WebKit build for Windows (the revision `node_modules/playwright-core` pins); `build.ts` makes its import library from the DLL's exports and links the page with `--cfg pocket_guest_jsc_linux`.
- **Ray tracing.** `dxcompiler.dll` (Microsoft's DXC) sits beside the app: wgpu uses it for shader model 6.5+, which ray queries need. Hybrid projects (EdinburghRT) trace where the adapter has `EXPERIMENTAL_RAY_QUERY`, and draw raster elsewhere. The switch is `docs/RAY-TRACING-SWITCH.md` (`app/RayTracing.cs`): Settings › Graphics › Ray tracing with this GPU's capability line (from the last page's probe), and a pill at the bar's right end while a hybrid project plays (`RT On` / `RT Off` / `Raster` ⓘ / locked on, its lamp breathing while the page switches; the tooltip explains it), a notice over the picture after each change, and the lock (`rasterBroken` in settings.json).
- **Network.** The page's `fetch` comes to the shell (`Resources.cs`), as on Android and macOS: https only, a title's own directory or package origin, pinned modules and package files verified by SHA-256 and kept by digest in `%LOCALAPPDATA%\ThreeRT\Blobs`; other files through a revalidating disk cache. A pinned download that is cut off goes on from where it stopped (`Download.cs`: the bytes as sent are kept, with their ETag, and asked for with `Range` and `If-Range`), also after the app was closed; a server without ranges sends the file again. The net crate's own sockets are not built for Windows.
- **HUD.** A publisher's CSS menus are drawn by WebView2 over the picture, loading `hud.js` as macOS's WKWebView does: a document served for the title's address (requests outside the title's hosts refused), the `TRT:` console bridge to `chrome.webview.postMessage`, the document kept 960 CSS pixels wide with Chromium's device metrics.
- **Input.** Keys as DOM codes from scan codes (`key`, with the layout's character), the mouse over the game polled each frame (`hover`), pointer lock with raw input (`motion`, `mouse`, the cursor pinned and hidden; Esc releases it), the wheel from raw input, an Xbox-style controller from `Windows.Gaming.Input` (`button`, `axis`). The protocol is `android/runtime/desktop.ts`.
- **Audio.** None yet: the page's Web Audio has no output device on Windows, so titles play silent.

Shortcuts: Alt+Left back, F11 full screen, Ctrl+Shift+R restart, Ctrl+Shift+T ray tracing, Ctrl+Shift+I compatibility report, Ctrl+O add a GitHub project. Plain Ctrl+letter stays with the game.

When a title does not work, start with its report: the checklist button in the player's bar, or **Settings › Reports** afterwards ([docs/DIAGNOSTICS.md](../docs/DIAGNOSTICS.md)). Reports are kept in `%LOCALAPPDATA%\ThreeRT\reports`.

Logs: `%LOCALAPPDATA%\ThreeRT\Logs\client.log` (the shell, with the ray tracing switch's `ray tracing:` lines) and `page.log` (the page, `THREERT_LOG`). Test hooks as on macOS: `THREERT_OPEN`, `THREERT_DRIVE` (also `settings`, `fail`, `report`, `compatibilityReport`), `THREERT_STATE` (also `ray`, `rayNotice`, `gpu`, `report`), `THREERT_QUIT`, `THREERT_DIAGNOSTIC=1` (`app/Hooks.cs`).

## Build

On Windows, everything runs on the one machine: Node 24, Rust with Visual Studio's C++ tools (the toolchain
`rust-toolchain.toml` names; `dumpbin` and `lib` come from Visual Studio), the .NET 8 SDK and Inno Setup 6. After
`npm ci` at the root and in `android/`:

```powershell
node windows/build.ts --on-windows --version 0.6.0 --release
```

`.github/workflows/windows-client.yml` is that build on a hosted Windows runner (every push to the branch that
changes the client, or by hand with a version): the run's artifact holds the three downloads.

On a Mac with Node, Rust (`rustup target add x86_64-pc-windows-msvc`), `cargo install cargo-xwin` and Homebrew LLVM,
with a Windows machine that has the .NET 8 SDK and Inno Setup 6 reachable by ssh:

```sh
node windows/build.ts --version 0.6.0 --remote thinktest
```

Outputs in `windows/dist`: `ThreeRT/` (the app's folder), `ThreeRT-<version>-windows-x64-setup.exe`, `ThreeRT-<version>-windows-x64.zip` and `ThreeRT-<version>-windows-x64-SHA256SUMS.txt`. The installer is an unsigned preview, as 0.4.3 was. `--local-only` builds the page, JavaScriptCore, the DLL and DXC without the app (`windows/build/ThreeRT-stage`); `--skip-js` and `--skip-cargo` reuse what an earlier run built.

The C# can be type-checked on the Mac without the XAML compiler: `dotnet build windows/app/check`.
