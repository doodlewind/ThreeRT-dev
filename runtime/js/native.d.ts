// The native host API, installed by the Rust runtime as `globalThis.__native` before runtime JS runs.
// Every module owns one namespace (`sys`, `gpu`, `c2d`, `net`).

interface NativeSys {
  /** Offline asset bundles, indexed by local URL path. */
  files?: Record<string, [string, string]>;
  readAsset?(id: string): Uint8Array;
  /** Starts to read part of an asset on another thread. `takeAssetRange` gives its bytes once, and null until they are
   *  there. The end of the file cuts the range short. */
  readAssetRange?(id: string, offset: number, bytes: number): number;
  takeAssetRange?(ticket: number): ArrayBuffer | null;
  /** Runs a classic script. What it declares at the top level is there for the scripts after it. Gives what it throws. */
  evaluate?(source: string, url: string): [thrown: unknown] | undefined;
  /** The memory of this process, and what is left of the machine's (runtime/crates/system/src/memory.rs). */
  memory?: { features: string[]; footprint(): number | null; available(): number | null; collect?(): void };
  /** page time in ms (performance.now()) */
  now(): number;
  /** wake the page at page time `ms` (earliest pending timer); Infinity cancels */
  wakeAt(ms: number): void;
  /** ask for an animation frame (__rt.frame will be called) */
  requestFrame(): void;
  log(level: "log" | "info" | "warn" | "error" | "debug", message: string): void;
  /** The page wants to be replaced (navigation, reload). Once its turn ends, the host calls `__rt.unload()`, drops the
   *  page, and starts a new one with what that returned as `__boot.visit`. Hosts that cannot do this have none. */
  navigate?(): void;
  /** message to the host shell bridge */
  shell(name: string, ...args: string[]): void;
  closeWindow(): void;
  /** test hook: write a PNG of the next composited frame */
  shot(path: string): void;
  /** test hook: quit the app */
  exit(code?: number): void;
  /** Optional host-specific resource bridge. Browser-style applications use fetch. */
  resource?(name: string): string | ArrayBuffer | null;
  /** What the page kept (its localStorage, as a JSON object), and what it keeps from now on. Hosts that keep nothing
   *  between visits have neither. */
  storageGet?(): string | null;
  storageSet?(json: string): void;
  /** fill a typed array with CSPRNG bytes (returns it) */
  randomBytes<T extends ArrayBufferView>(a: T): T;
  /** SHA-1, SHA-256, SHA-384 or SHA-512 of the bytes as they are now, worked out on another thread */
  digest(algorithm: string, bytes: Uint8Array, done: (digest: ArrayBuffer) => void): void;
}

/**
 * The host operating system's own assets and state (runtime/crates/os → runtime/js/os.ts, which
 * wraps it as `ThreeRT.os`). Every call runs on the main thread; the ones that take a callback do
 * their work on a worker thread and call back on the main thread (never if the page went away).
 * JSON strings cross the boundary so a call costs one string, not one JS object per field.
 * Images come back as Canvas 2D image ids (premultiplied RGBA8, the id space of `__native.c2d`):
 * `new ImageBitmap(id, w, h)` adopts one.
 *
 * Icon sources (a string each):
 *   "/abs/path"            the Finder icon of any file, folder or app bundle
 *   "app:<bundle id>"      an installed application's icon
 *   "type:<UTI | ext>"     the icon of a content type ("type:pdf", "type:public.folder")
 *   "symbol:<name>[?color=rrggbb&weight=ultralight|thin|light|regular|medium|semibold|bold|heavy|black]"
 *                          an SF Symbol, filled with the colour (default ffffff), fitted to the cell
 *   "system:<name>"        a platform-neutral name for a well-known shell icon: trash, trash-full,
 *                          folder, home, desktop, documents, downloads, applications, computer,
 *                          network, cloud, alert, info, stop, burn
 *   "cursor:<name>"        the system cursor: arrow, pointing-hand, open-hand, closed-hand, ibeam,
 *                          crosshair, not-allowed
 *   "user:"                the signed-in user's account picture
 */
interface NativeOS {
  /** JSON {platform: "macos"|"linux"|"windows"|..., version: string, providers: string[]} —
   *  providers name the calls below this build implements on this platform */
  info(): string;
  /** installed applications (scanned on a worker thread): cb(JSON AppRecord[]) */
  apps(cb: (json: string) => void): void;
  /** running GUI applications: JSON AppRecord[] (+ pid, active) */
  running(): string;
  /** the Dock's kept applications, in Dock order: JSON AppRecord[] */
  dock(): string;
  /** draw `sources` (JSON string[]) into one image: a grid of `cols` columns of `cell`×`cell` px
   *  cells, row-major, each icon fitted and centred in its cell. cb(imageId, width, height,
   *  missingJson) — `missing` lists the indices that could not be drawn (their cells stay clear);
   *  imageId 0 if nothing could be allocated */
  icons(sources: string, cell: number, cols: number, cb: (id: number, w: number, h: number, missing: string) => void): void;
  /** decode an image file (every system codec: HEIC, ICNS, PNG, JPEG, TIFF, ...) with its longest
   *  side at most `maxSize` px: cb(imageId, width, height), id 0 on failure */
  image(path: string, maxSize: number, cb: (id: number, w: number, h: number) => void): void;
  /** desktop picture of screen `index` (0 = main): JSON {path: string|null, fill: [r,g,b]|null} or null */
  wallpaper(index: number): string | null;
  /** JSON {dark, accent: [r,g,b], highlight: [r,g,b], reduceMotion, reduceTransparency, increaseContrast}
   *  (colours sRGB 0..1) */
  appearance(): string;
  /** JSON [{x, y, width, height, scale, maxFps, edr, name, safeTop}], main screen first; points,
   *  origin at the main screen's top-left, y down; edr = max extended-dynamic-range headroom (1 = SDR);
   *  safeTop = height of the camera housing (notch) area, 0 without one */
  screens(): string;
  /** on-screen windows front to back, this process excluded: JSON [{id, pid, app, bundleId, title, x,
   *  y, width, height, layer}] (same coordinates as screens(); titles are "" without Screen Recording) */
  windows(): string;
  /** may this app capture the screen? With `prompt`, ask the user (the system dialog, once) when it
   *  may not; never prompts otherwise */
  captureAccess?(prompt: boolean): boolean;
  /** a still of "screen:<index>" (this app's own windows left out) or "window:<id>", longest side
   *  <= maxSize: cb(imageId, w, h), id 0 without access or on failure (never prompts) */
  capture?(source: string, maxSize: number, cb: (id: number, w: number, h: number) => void): void;
  /** the system's preview of a file (a PDF's first page, an image, a video frame...), `size` px:
   *  cb(imageId, w, h), id 0 on failure */
  thumbnail?(path: string, size: number, cb: (id: number, w: number, h: number) => void): void;
  /** seconds since the last keyboard, mouse or trackpad input anywhere in the session */
  idleSeconds(): number;
  /** JSON {battery: 0..1 | null (no battery), charging, lowPower, thermal: 0 nominal .. 3 critical} */
  power(): string;
  /** JSON string[]: the system's alert sound names ("Glass"), then its interface sounds as
   *  "<group>/<name>" ("finder/empty trash") */
  sounds(): string;
  /** play a system sound by name, or an audio file by absolute path (volume 0..1; overlapping
   *  plays allowed); false if unknown */
  playSound(name: string, volume: number): boolean;
  /** JSON [{name, path, kind: "file"|"dir"|"app", ext}] — the visible items of the user's Desktop folder */
  desktopItems(): string;
  /** JSON {name, fullName} of the signed-in user */
  user(): string;
}

/** One application, as `__native.os` reports it. `id` is the bundle id when there is one, else the path. */
interface NativeAppRecord {
  id: string;
  name: string;
  path: string;
  bundleId: string | null;
  version: string | null;
  /** the app's declared category ("public.app-category.developer-tools"), null if none */
  category: string | null;
  /** shipped with the OS (/System/Applications, /System/Library/CoreServices, ...) */
  system: boolean;
  pid?: number;
  active?: boolean;
}

/**
 * Web Audio's graph, clock and output. Contexts, nodes and AudioBuffer contents are numbers. A call that breaks a
 * rule of the specification throws an Error whose message is "ExceptionName - message". Node kinds and automation
 * calls are numbered in runtime/js/audio.ts; a node's params are numbered in the order of its class there.
 */
interface NativeAudio {
  /** f(node): a started source ended */
  setHandler(f: (node: number) => void): void;
  /** what this host can do: `ThreeRT.capabilities.audio` */
  features(): string[];
  /** the rate every context runs at */
  rate(): number;
  /** seconds from rendering a frame to hearing it */
  latency(): number;
  /** a running context: [context, destination node, listener] */
  create(): [number, number, number];
  time(context: number): number;
  pause(context: number, paused: boolean): void;
  close(context: number): void;

  /** `size`: a delay's longest time, or the channels of a splitter or merger; the coefficients: an IIR filter's */
  node(context: number, kind: number, size?: number, feedforward?: Float64Array, feedback?: Float64Array): number;
  /** the page let go of a node: it plays on while it sounds */
  release(node: number): void;
  connect(from: number, output: number, to: number, input: number, param: number): void;
  /** undo the connections that match every part given (-1, or 0 for `to`: any) */
  disconnect(from: number, output: number, to: number, input: number, param: number): void;

  /** one automation call; a curve's points are `value`, its duration (or a target's time constant) `extra` */
  param(node: number, param: number, op: number, value: number | Float32Array, time: number, extra: number): void;
  paramValue(node: number, param: number): number;
  paramRate(node: number, param: number, kRate: boolean): void;

  start(node: number, when: number, offset?: number, duration?: number): void;
  stop(node: number, when: number): void;
  /** an attribute by its name: a number, or an enumeration value */
  set(node: number, attribute: string, value: number | string): void;
  wave(oscillator: number, real: Float32Array, imag: Float32Array, disableNormalization: boolean): void;
  curve(shaper: number, curve: Float32Array | null): void;
  reduction(compressor: number): number;
  response(filter: number, hz: Float32Array, magnitudes: Float32Array, phases: Float32Array): void;
  analyse(analyser: number, frequency: boolean, out: Float32Array | Uint8Array): void;

  /** store an AudioBuffer's content under `id` (0: a new id); null channels keep what `id` held, or are silent */
  bufferStore(id: number, sampleRate: number, length: number, channels: (Float32Array | null)[]): number;
  bufferRead(id: number, channel: number): Float32Array | null;
  bufferRelease(id: number): void;
  setBuffer(node: number, buffer: number): void;
  /** decode a sound file on a worker thread: f(id, channels, length, sampleRate), or f(0, message) */
  decode(data: ArrayBuffer, f: (id: number, channels: any, length?: number, sampleRate?: number) => void): void;

  // ---- media elements: `<audio>`, for runtime/dom/media.ts
  /** What becomes of the file an element has now: it was "opened" (its seconds) or "failed"; it is "ready" to be heard from
   *  where it was put, has "lapped" or "ended"; "duration" is how long it is, where that turns out only at its end. */
  mediaHandler(f: (element: number, event: "opened" | "failed" | "ready" | "lapped" | "ended" | "duration", value?: number) => void): void;
  /** whether this platform decodes what the others do not */
  reads(format: "opus" | "webm" | "he-aac"): boolean;
  media(): number;
  mediaClose(element: number): void;
  /** a file in the place of the one it has; it stands at its start */
  mediaOpen(element: number, file: ArrayBuffer | null): void;
  /** the node that plays it in this context from now on; without one it plays on its own */
  mediaNode(element: number, context: number): number;
  mediaPlay(element: number, playing: boolean): void;
  mediaVolume(element: number, volume: number): void;
  mediaLoop(element: number, looping: boolean): void;
  mediaSpeed(element: number, speed: number): void;
  mediaSeek(element: number, seconds: number): void;
  /** seconds into its file */
  mediaTime(element: number): number;
}

/** Threads with an engine of their own (runtime/crates/worker, runtime/js/worker.ts). */
interface NativeWorkers {
  /** How many threads run at once on this machine. */
  cores: number;
  /** Starts one, which runs `runtime` with `boot` as its `__boot`. Without a runtime it runs that of the worker that starts
   *  it. `hears` is called with what the worker says, and with nothing when it has ended. Returns its number. */
  start(runtime: string | null, boot: string, hears: (text?: string, buffers?: ArrayBuffer[]) => void): number;
  /** The bytes are copied before this returns. */
  post(id: number, text: string, buffers: ArrayBuffer[]): void;
  /** What a worker waits for in its `owner.answer()`. */
  answer(id: number, text: string | null): void;
  /** Ends it at once, also in the middle of a script. */
  stop(id: number): void;
}

/** What a worker has to whoever started it. */
interface NativeOwner {
  post(text: string, buffers: ArrayBuffer[]): void;
  /** Waits for what the owner answers to what was said to it. */
  answer(): string | null;
  /** Ends this worker when its script returns. */
  close(): void;
}

interface NativeHost {
  sys: NativeSys;
  /** absent where the host has no workers */
  workers?: NativeWorkers;
  /** in a worker */
  owner?: NativeOwner;
  /** WebGPU over wgpu (webgpu/, webgpu/js/webgpu.ts); absent without a GPU device */
  gpu?: any;
  /** Canvas 2D + image decoding/encoding (runtime/crates/canvas2d, runtime/js/canvas2d.ts) */
  c2d?: any;
  /** fetch / WebSocket / storage / clipboard (runtime/crates/net, runtime/js/net.ts) */
  net?: any;
  /** Web Audio (runtime/crates/audio, runtime/js/audio.ts) */
  audio?: NativeAudio;
  /** the OS's own assets: app icons, wallpaper, appearance, screens, windows, sounds (runtime/crates/os) */
  os?: NativeOS;
}

declare var __native: NativeHost;

/** Boot parameters from the host. */
declare var __boot: { platform?: string; arch?: string; url: string; width: number; height: number; dpr: number; title: string;
  /** The user's, the most wanted first, by the names the system has for them. */
  languages?: string[];
  /** What the page before this one in the same window returned from `__rt.unload()`. */
  visit?: string;
  /** In a worker: the name it was given. */
  worker?: string;
  /** In a worker: `NativeSys.files` of its page. */
  files?: Record<string, [string, string]> };

/** Entry points the host calls (defined by runtime/index.ts). */
interface RuntimeEntry {
  boot(): void;
  /** Runs one timer that is due, or delivers one message. True: another waits, and the host calls again. */
  timers(now: number): boolean;
  frame(now: number): void;
  /** animation-frame callbacks waiting; 0 → a frame would draw nothing (hosts may skip it) */
  pendingFrames(): number;
  /** So many frames in a row, with this one, were asked for during the one before. */
  frameRun(): number;
  windowEvent(name: string, ...data: number[]): void;
  /** The page goes. Returns what a next one in its place starts from. */
  unload(): string;
  /** In a worker: what whoever started it says (worker.ts). */
  receive?(text: string, buffers: ArrayBuffer[]): void;
  /** UI engine → DOM events (see runtime/dom/events) */
  [key: string]: any;
}
declare var __rt: RuntimeEntry;
