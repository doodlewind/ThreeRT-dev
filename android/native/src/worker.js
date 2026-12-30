// Classic, in-memory workers for geometry loaders. The two independent JSC
// VMs exchange metadata plus binary slices, never JS handles or base64.
(function (g) {
  const views = new Set([
    'DataView', 'Uint8ClampedArray', 'Uint8Array', 'Int8Array', 'Uint16Array', 'Int16Array',
    'Uint32Array', 'Int32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'
  ]);
  function pack(value, snapshot) {
    const seen = new Map(), buffers = [], objects = [];
    function encode(x) {
      if (x === undefined) return ['u'];
      if (typeof x === 'number' && !isFinite(x)) return ['n', String(x)];
      if (typeof x === 'function' || typeof x === 'symbol' || typeof x === 'bigint')
        throw new TypeError('Unsupported Worker message value');
      if (typeof x !== 'object' || x === null) return x;
      if (seen.has(x)) return ['r', seen.get(x)];
      const id = objects.length;
      seen.set(x, id);
      objects.push(null);
      if (x instanceof ArrayBuffer) {
        objects[id] = ['b', buffers.length];
        buffers.push(snapshot ? x.slice(0) : x);
      } else if (ArrayBuffer.isView(x)) {
        const name = Object.prototype.toString.call(x).slice(8, -1);
        if (!views.has(name)) throw new TypeError('Unsupported Worker view');
        objects[id] = ['v', name, encode(x.buffer), x.byteOffset, name === 'DataView' ? x.byteLength : x.length];
      } else if (Array.isArray(x)) {
        objects[id] = ['a', x.map(encode)];
      } else {
        objects[id] = ['o', Object.keys(x).map(k => [k, encode(x[k])])];
      }
      return ['r', id];
    }
    return [JSON.stringify([encode(value), objects]), buffers];
  }
  function unpack(meta, buffers) {
    const objects = meta[1], ready = new Map();
    function decode(x) {
      if (!Array.isArray(x)) return x;
      if (x[0] === 'u') return undefined;
      if (x[0] === 'n') return Number(x[1]);
      const id = x[1];
      if (ready.has(id)) return ready.get(id);
      const info = objects[id];
      let value;
      if (info[0] === 'b') value = buffers[info[1]];
      else if (info[0] === 'v' && views.has(info[1]))
        value = new g[info[1]](decode(info[2]), info[3], info[4]);
      else {
        value = info[0] === 'a' ? [] : {};
        ready.set(id, value);
        if (Array.isArray(value)) info[1].forEach(y => value.push(decode(y)));
        else for (const [key, y] of info[1])
          Object.defineProperty(value, key, { value: decode(y), enumerable: true, writable: true, configurable: true });
      }
      ready.set(id, value);
      return value;
    }
    return decode(meta[0]);
  }

  if (g.__thread) {
    const host = g.__thread, listeners = new Set(), timers = new Map();
    let closed = false, next = 1;
    g.self = g;
    g.location = { href: 'blob:threert-worker' };
    g.importScripts = () => { throw new Error('Only self-contained Blob workers are supported'); };
    g.performance = { now: host.now };
    g.console = {};
    for (const level of ['debug', 'log', 'info', 'warn', 'error'])
      g.console[level] = (...args) => host.log(args.map(String).join(' '));
    g.addEventListener = (name, fn) => { if (name === 'message') listeners.add(fn); };
    g.removeEventListener = (name, fn) => { if (name === 'message') listeners.delete(fn); };
    g.postMessage = data => { if (!closed) host.post(...pack(data, false)); };
    g.onmessage = null;
    g.close = () => { closed = true; };
    g.queueMicrotask = f => Promise.resolve().then(f);
    g.setTimeout = (fn, delay, ...args) => {
      const id = next++;
      timers.set(id, { when: host.now() + Math.max(0, Number(delay) || 0), fn, args });
      return id;
    };
    g.clearTimeout = id => timers.delete(id);
    g.__workerTick = function () {
      if (closed) return -1;
      const now = host.now();
      for (const [id, t] of Array.from(timers)) {
        if (t.when <= now && timers.delete(id)) t.fn(...t.args);
        if (closed) return -1;
      }
      let wait = 60000;
      for (const t of timers.values()) wait = Math.min(wait, t.when - now);
      return Math.max(1, wait);
    };
    g.__workerReceive = function (meta, buffers) {
      const event = { type: 'message', data: unpack(meta, buffers), target: g };
      if (typeof g.onmessage === 'function') g.onmessage(event);
      for (const fn of listeners) fn.call(g, event);
    };
    // Like the main runtime, worker VMs have no WebKit run loop to settle
    // deferred Wasm work. Compile synchronously here, off the render thread.
    const W = g.WebAssembly;
    if (W) {
      W.compile = bytes => Promise.resolve().then(() => new W.Module(bytes));
      W.instantiate = (src, imports) => Promise.resolve().then(() => {
        if (src instanceof W.Module) return new W.Instance(src, imports);
        const module = new W.Module(src);
        return { module, instance: new W.Instance(module, imports) };
      });
    }
    return;
  }

  // Run after runtime.js has installed URL, Blob and fetch. Only blob: is local.
  // All HTTP(S) still uses the runtime and the Java transport installed at boot.
  const host = g.__native.workers, urls = new Map(), network = g.fetch;
  let seq = 0, workerId = 0;
  g.URL.createObjectURL = function (blob) {
    if (!(blob instanceof g.Blob)) throw new TypeError('Expected Blob');
    const url = 'blob:' + (g.location && g.location.origin || 'null') + '/threert-' + (++seq);
    urls.set(url, blob);
    return url;
  };
  g.URL.revokeObjectURL = url => { urls.delete(String(url)); };
  g.fetch = function (input, init) {
    const url = String(input && input.url || input);
    if (url.slice(0, 5) !== 'blob:') return network.call(g, input, init);
    const signal = init && init.signal || input.signal;
    if (signal && signal.aborted) return Promise.reject(signal.reason || new Error('aborted'));
    const key = url.split('#')[0], blob = urls.get(key);
    const method = String(init && init.method || input.method || 'GET').toUpperCase();
    if (!blob || method !== 'GET') return Promise.reject(new TypeError('Unavailable blob URL'));
    const response = new g.Response(blob, {
      status: 200, statusText: 'OK',
      headers: { 'content-length': String(blob.size), 'content-type': blob.type }
    });
    response._url = key;
    return Promise.resolve(response);
  };

  g.Worker = class Worker extends g.EventTarget {
    constructor(url, options) {
      super();
      const blob = urls.get(String(url));
      if (!blob || options && options.type === 'module') throw new TypeError('Expected a classic Blob Worker');
      if (blob.size > 8 * 1024 * 1024) throw new RangeError('Worker source is too large');
      this._id = ++workerId;
      this._pending = [];
      this.addEventListener('message', e => { if (this.onmessage) this.onmessage(e); });
      this.addEventListener('error', e => { if (this.onerror) this.onerror(e); });
      blob.text().then(source => {
        if (!this._id) return;
        host.start(this._id, source, (meta, buffers) => {
          if (!this._id) return;
          if (meta === undefined) {
            this._id = 0;
            this._pending = null;
          } else if (meta === null) this._error(buffers);
          else this._fire(new g.MessageEvent('message', {data: unpack(meta, buffers)}));
        });
        for (const args of this._pending) host.post(this._id, ...args);
        this._pending = null;
      }).catch(e => this._error(e));
    }
    _error(error) {
      if (!this._id) return;
      this.terminate();
      const message = String(error);
      g.console.error('Worker: ' + message);
      this._fire(new g.ErrorEvent('error', { message, error }));
    }
    postMessage(data) {
      if (!this._id) return;
      // No transfer/detach API exists on older JSC. A single native copy
      // snapshots the payload, adopted without copying in the destination VM.
      if (this._pending) {
        if (this._pending.length >= 256) throw new Error('Worker queue full');
        this._pending.push(pack(data, true));
      } else host.post(this._id, ...pack(data, false));
    }
    terminate() {
      if (this._id) host.end(this._id);
      this._id = 0;
      this._pending = null;
    }
  };
})(globalThis);
