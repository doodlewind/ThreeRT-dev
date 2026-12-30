// `WebAssembly` as a page has it, on the engine's own.
//
// JavaScriptCore settles `WebAssembly.instantiate` / `compile` from its deferred-work timer, which
// runs on the platform run loop (CFRunLoop on Apple platforms). A ThreeRT host drives the page
// from its own loop — the headless renderer sleeps between frames, the Wayland wallpaper polls its
// socket — so on those hosts the promise never settles and a wasm library (a physics engine, a
// decoder) waits forever. The synchronous constructors work everywhere, so the promise APIs are
// rebuilt on them: compile on the calling thread, settle in a microtask. Streaming variants read
// the response body first.
//
// A game compiled ahead of time can use only modules that its build has seen. A host that is asked
// for them (`sys.recordWasm`, runtime/crates/system/src/wasm.rs) gets the bytes of each one here,
// where they all come by, whatever they were made from.

export function installWasm() {
  const engine = (globalThis as any).WebAssembly;
  if (!engine) return;
  // (An object of its own: a compiled page's engine lets nobody change its built-in ones.)
  const W: any = Object.defineProperties({}, Object.getOwnPropertyDescriptors(engine));
  const toBytes = (src: any): any => (ArrayBuffer.isView(src) || src instanceof ArrayBuffer ? src : new Uint8Array(src));
  const settle = <T>(fn: () => T): Promise<T> => new Promise((resolve, reject) => {
    try { resolve(fn()); } catch (e) { reject(e); }
  });
  W.validate ??= () => true;
  const sys = (globalThis as any).__native?.sys;
  if (sys?.recordWasm) {
    const keep = (src: any) => {
      try {
        const file = sys.recordWasm(ArrayBuffer.isView(src) ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength) : new Uint8Array(src));
        if (file) sys.log("info", `WebAssembly module kept: ${file}`);
      } catch (e) { sys.log("error", `WebAssembly module not kept: ${e}`); }
    };
    const { validate } = W;
    // What a library asks about is what it loads next, or a few bytes that tell it what the engine can do.
    W.validate = (src: any) => { const valid = validate.call(engine, src); if (valid) keep(src); return valid; };
    W.Module = new Proxy(engine.Module, { construct(Module, args, made) { const module = Reflect.construct(Module, args, made); keep(args[0]); return module; } });
  }
  W.compile = (bytes: any) => settle(() => new W.Module(toBytes(bytes)));
  W.instantiate = (src: any, imports?: any) => settle(() => {
    if (src instanceof W.Module) return new W.Instance(src, imports);
    const module = new W.Module(toBytes(src));
    return { module, instance: new W.Instance(module, imports) };
  });
  W.compileStreaming = async (res: any) => W.compile(await (await res).arrayBuffer());
  W.instantiateStreaming = async (res: any, imports?: any) => W.instantiate(await (await res).arrayBuffer(), imports);
  Object.defineProperty(globalThis, "WebAssembly", { value: W, writable: true, configurable: true });
}
