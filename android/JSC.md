# JavaScriptCore on Android

ThreeRT loads `libjsc.so` as a separate shared library. The launcher and games use the PocketJS JavaScriptCore C API. This build links JavaScriptCore, WTF, bmalloc and ICU from Oven's Android WebKit archives. It runs the ThreeRT host without the Bun application runtime.

## Build and verify

From the repository root, use Bash, curl, tar, an SHA-256 utility and [Android NDK r27c](https://github.com/android/ndk/wiki/Unsupported-Downloads#r27c) (27.2.12479018) on macOS or Linux x86-64. The linker targets Android API 29 and ARM64 with CRC instructions.

```sh
export THREERT_ANDROID_HOME="${THREERT_ANDROID_HOME:-$HOME/.cache/threert-android}"
export ANDROID_NDK_HOME="${ANDROID_NDK_HOME:-$THREERT_ANDROID_HOME/ndk}"
export THREERT_JSC_LIB_DIR="$THREERT_ANDROID_HOME/modern/oven-groups"
bash android/tools/jsc-build.sh
bash android/tools/jsc-build.sh --verify
```

`--verify` only checks the local library. A clean build needs about 3 GiB free. Keep the same environment when running `node android/build.ts`. The APK includes this shared library, the NDK's matching `libc++_shared.so`, the source of the local C wrappers and the notice directory described below.

To upgrade an existing cache that predates the array lock fix or the memory exports, relink locally. This uses the same pinned archive and checks the replacement before moving it into place. If the archive is missing, omit `--offline` to download it.

```sh
bash android/tools/jsc-build.sh --offline --rebuild
bash android/tools/jsc-build.sh --verify
```

| Input | Pinned value |
|---|---|
| [Oven WebKit release](https://github.com/oven-sh/WebKit/releases/tag/autobuild-e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5) | `e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5` |
| Release asset | `bun-webkit-linux-arm64-android.tar.gz`, Release, no LTO |
| Asset SHA-256 | `0bf286d1afefaa402a550842d040101f24af6fa4cee8702576af48d5abed5054` |
| Linked library SHA-256 | `ffca75449142a38a4876eb45cdc064983435c5b6afe832f4e7193f5b51672321` |
| [ICU 75.1 source](https://github.com/unicode-org/icu/releases/tag/release-75-1) | `icu4c-75_1-src.tgz`, SHA-256 `cb968df3e4d2e87e8b11c49a5d01c787bd13b9545280fc6642f826527618caef` |

The script verifies the archive before extracting the eight static libraries, three public C headers and feature manifest. `tools/jsc/exports.txt` lists all 63 exported functions, including the 52 functions declared in [PocketJS 72b7d9a](https://github.com/pocket-nexus/pocketjs/blob/72b7d9a8521b7e1aac55c9f1358853ded2076bce/engine/guest-jsc/src/jsc.rs). The linker and verifier both compare the complete dynamic symbol list with that manifest. Verification also checks the library hash, AArch64 ELF, SONAME, shared dependencies, read-only code and 16 KiB compatible segment alignment. The only non-system runtime dependency is the NDK's `libc++_shared.so`.

Eight more exports are `JSContextGetGroup`, `JSContextGroupCreate`, `JSContextGroupRetain`, `JSContextGroupRelease`, `JSContextGroupSetExecutionTimeLimit`, `JSContextGroupClearExecutionTimeLimit`, `JSGlobalContextCreateInGroup` and `JSGlobalContextRetain`. The Android bridge needs group lifetime management and worker interruption. In this [specific revision](https://github.com/oven-sh/WebKit/blob/e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5/Source/JavaScriptCore/API/JSContextRef.cpp), `JSGlobalContextRelease` can drop the final VM reference without the API lock. The bridge retains the group, releases the global context and then drops the group under the lock held by `JSContextGroupRelease`. Keep these symbols even when the Rust linker finds no direct references to them.

The last three, `JSSynchronousGarbageCollectForDebugging`, `JSReportExtraMemoryCost` and `ThreeRTCycleRunLoop`, give memory back. JavaScriptCore calls `FinalizationRegistry` callbacks, and frees what a collection found dead, from timers of its thread's WebKit run loop. ThreeRT has no such loop, so [run_loop.c](tools/jsc/run_loop.c) turns it once per frame, and in a worker once per turn, without waiting. A street of 5 million triangles leaves its unpacked archives, images and geometry behind when it has loaded. [keeper.rs](native/src/keeper.rs) then collects once, and later only when Android reports that memory is short.

The rest is left to the engine, which collects beside the running page every few seconds. Its timer for full collections multiplies by the share of the heap the last full collection freed. Our collection after a load can come right behind one of its own and free nothing. That share is then zero, the timer never fires again, and the timer for small collections keeps firing before the heap limit is reached, so nothing else asks for a full one either. Whatever survives one small collection stays: EdinburghRT grew by 300 MB a minute in three of five launches. `collect` in [memory.rs](native/src/memory.rs) therefore reports 64 MB with `JSReportExtraMemoryCost` first. A full collection drops that number, so its share is never zero. During play `keeper.rs` looks at the process every five seconds, and when it has grown by 256 MB it reports as much as the process holds, which makes the engine start a full collection of its own without stopping the page. To see what the engine does, start the app with `JSC_logGC=1`: `adb shell setprop wrap.<app id> 'logwrapper env JSC_logGC=1'` (a debuggable build, and clear the property afterwards).

`ThreeRTCycleRunLoop` calls `WTF::RunLoop::cycle` by its C++ symbol. Recheck it when updating the pin.

### Android array access from native callbacks

On 2026-12-13 ThreeRT added [locked_arrays.c](tools/jsc/locked_arrays.c) for this Android revision. [JSCallbackObject](https://github.com/oven-sh/WebKit/blob/e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5/Source/JavaScriptCore/API/JSCallbackObjectFunctions.h) drops the VM lock before calling native code. [JSTypedArray.cpp](https://github.com/oven-sh/WebKit/blob/e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5/Source/JavaScriptCore/API/JSTypedArray.cpp) can then allocate or materialize a backing store without restoring the current thread's VM atom table. A collection requested at that point can abort in `Heap::requestCollection`.

`link.sh` compiles the wrappers against the archive's C headers, omitting Apple availability annotations on Android. It renames nine original typed-array and ArrayBuffer entry points, the collection and the memory report in a temporary archive and checks the wrappers against the export list. Each wrapper reacquires the same recursive [JSLock](https://github.com/oven-sh/WebKit/blob/e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5/Source/JavaScriptCore/runtime/JSLock.cpp) before calling its private target. No VM layout offsets are used. The context cast in `API/APICast.h` and C++ lock symbols are revision-specific. Recheck both when updating the pin. macOS and other platform libraries use their existing JavaScriptCore implementations directly.

### `Math.hypot` with three values

This engine answers `Math.hypot(x, y, z)` through a `long double`. On ARM64 Android that type has 128 bits and is emulated: a call takes about 900 ns, where two or four values take 5 ns. Three is the count 3D code calls for every particle. [hypot.js](native/src/hypot.js) gives those calls a square root and leaves every other count, and sums that overflow or vanish, to the engine. `jsc_android.rs` evaluates it in the page and in each worker before anything else runs.

The [upstream build](https://github.com/oven-sh/WebKit/blob/e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5/Dockerfile.android) enables baseline, DFG and FTL JIT and WebAssembly. These flags describe compiled features. A device can restrict executable memory, and individual functions may stay interpreted. When changing the pin, run a clean launch, a game, repeated returns to the library, suspend/resume and the benchmark suite on real hardware. Recheck all notices, hashes, source material, API and allocation lifetime assumptions.

## Distribution checklist

This repository's own license covers its original code. The linked runtime contains components under other terms. Read [WebKit's licensing guidance](https://webkit.org/licensing-webkit/), [GNU Library GPL v2 §§4 and 6](https://www.gnu.org/licenses/old-licenses/lgpl-2.0.html), [GNU Lesser GPL v2.1 §§4 and 6](https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html), [MPL 2.0 §§3.1–3.3](https://www.mozilla.org/MPL/2.0/) and the individual file notices. The following procedure distributes source and relinkable materials alongside a binary.

1. **Include notices with every copy.** Package all of `android/tools/jsc/notices/` and `android/tools/jsc/locked_arrays.c` under `assets/licenses/jsc/`. Make the use of LGPL-covered JavaScriptCore and the location of its licenses prominent in the distribution materials. When an app displays copyright notices, include the library's copyright and a pointer to its licenses there too. Preserve contributor credits, terms and warranty disclaimers. Review other APK dependencies separately, including the ThreeRT host, JS bundles and assets.
2. **Provide matching sources with the download.** Supply a complete, machine-readable source archive for this exact Oven revision and ICU source, including the upstream scripts, any local changes with dates, the license texts and these link scripts. Include the MPL-covered WTF source and tell recipients where to obtain it. For a network download, offer equivalent access at the same distribution location. Keep a copy of the actual sources. The links in this document identify the inputs and cannot substitute for that distribution.
3. **Provide a way to rebuild and relink.** Supply the matching ThreeRT application source and build instructions or the necessary relinkable application objects, plus the dependency pins and build scripts. Include the exported ABI list, the APK assembly instructions, and any patches to the build. Permit users to modify the work for their own use and reverse engineer it to debug those changes. Check any additional app-store terms. A user can sign a rebuilt APK with a personal key. Keep publisher keys private.
4. **Verify the exact package.** Compare the APK library to the output from the corresponding build. Check the embedded notices, test replacing the library in a fresh build and retain a manifest of source revisions and artifact hashes. This checkout does not publish binaries or create a hosted source offer.

```sh
apk=out/android/ThreeRT.apk
unzip -p "$apk" lib/arm64-v8a/libjsc.so | cmp - "$THREERT_JSC_LIB_DIR/libjsc.so"
for f in android/tools/jsc/notices/* android/tools/jsc/locked_arrays.c; do
  unzip -p "$apk" "assets/licenses/jsc/${f##*/}" | cmp - "$f" || exit 1
done
```

### Source preparation and replacement

On a release workstation, use a fresh, private working directory for each source snapshot. An example for the upstream source archives follows. Archive the corresponding reviewed ThreeRT revision as well, including any local source changes that were used for the APK. Exclude credentials, caches and signing files.

```sh
rev=e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5
git init WebKit
git -C WebKit fetch --depth=1 https://github.com/oven-sh/WebKit.git "$rev"
git -C WebKit checkout --detach "$rev"
git -C WebKit archive --format=tar.gz --prefix=WebKit/ -o "../WebKit-$rev.tar.gz" "$rev"
curl -fLsS -o icu4c-75_1-src.tgz https://github.com/unicode-org/icu/releases/download/release-75-1/icu4c-75_1-src.tgz
printf '%s  %s\n' cb968df3e4d2e87e8b11c49a5d01c787bd13b9545280fc6642f826527618caef icu4c-75_1-src.tgz | shasum -a 256 -c -
```

To build a modified library, use the matching [Android source build](https://github.com/oven-sh/WebKit/blob/e2d48d2249d89a78f65fcc976e7ad4ab2e8eb7d5/android-release.sh) on a Linux x86-64 host with Docker Buildx. Set `THREERT_SRC` to the application source directory, `WEBKIT_SRC` to the unpacked or modified WebKit tree and `ANDROID_NDK_HOME` to NDK r27c. The upstream Docker build uses Android API 28 for the static archives. ThreeRT links the shared library against API 29.

```sh
work=$(mktemp -d)
(cd "$WEBKIT_SRC" && ANDROID_ARCH=aarch64 ANDROID_API=28 WEBKIT_RELEASE_TYPE=Release \
  LTO_FLAG='' temp="$work" bash android-release.sh)
cd "$THREERT_SRC"
export PATH="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin:$PATH"
export THREERT_JSC_LIB_DIR="$work/replacement"
bash android/tools/jsc/link.sh "$work/bun-webkit" "$THREERT_JSC_LIB_DIR"
# Configure the SDK, JDK and your own signing key as for a normal build.
node android/build.ts
```

The standalone link step accepts rebuilt libraries. The pinned downloader checks official input and output hashes, so keep a modified build in a separate directory. Test personally signed builds on a separate device or application ID to preserve data belonging to an existing installation.

### Notice provenance

- `ThreeRT-MIT.txt` is the repository license for the Android wrappers in `locked_arrays.c`.
- `WebKit-Credits.txt` groups copyright notices with the same terms from the pinned `Source/JavaScriptCore`, `Source/WTF` and `Source/bmalloc` trees. The original license headers remain in the source tree.
- `WebKit-ThirdParty.txt` collects the bundled ARM64 disassembler, Temporal, Unicode, LLVM, Dragonbox, libc++, SIMDe, dtoa, fast_float, simdutf and Valgrind header terms. `LGPL-2.0.txt` comes from `Source/JavaScriptCore/COPYING.LIB`. The LGPL 2.1 and MPL 2.0 texts come from the SPDX license list.
- `ICU-75.1.txt` comes from the Unicode project's [release license](https://github.com/unicode-org/icu/blob/release-75-1/LICENSE). `NDK-r27c.txt` contains the compiler-rt, libc++ and libc++abi portions of the matching NDK's `NOTICE.toolchain`.
