/// <reference path="./native.d.ts" />
// Web Audio (docs/WEB-AUDIO.md) on top of `__native.audio` (runtime/crates/audio), which holds the graph, the clock
// and the output. The classes here convert the page's values, keep the attributes a page reads back, and tie a
// native node's life to its JavaScript object. The rules of the specification are checked natively, where a broken
// one comes back as "Name - message" and is thrown here as the exception of that name.
import { Event, EventTarget, DOMExceptionImpl as DOMException, defineHandlers } from "./core/events.ts";
import { fire } from "./core/fire.ts";
import { installThreeRTCapabilities } from "./core/capabilities.ts";

const g = globalThis as any;
const native = checked((typeof __native === "undefined" ? undefined : __native.audio) as NativeAudio);

/** The native calls, throwing what the specification asks for. */
function checked(audio: NativeAudio): NativeAudio {
  const out: any = {};
  for (const [name, call] of Object.entries(audio ?? {})) {
    out[name] = (...args: any[]) => {
      try {
        return (call as Function)(...args);
      } catch (e: any) {
        throw exception(String(e?.message ?? e));
      }
    };
  }
  return out;
}

function exception(text: string) {
  const [, name, message] = /^(\w+) - ([^]*)$/.exec(text) ?? [, "Error", text];
  if (name === "TypeError") return new TypeError(message);
  if (name === "RangeError") return new RangeError(message);
  return new DOMException(message, name);
}

/** Node kinds, as numbered in runtime/crates/audio/src/engine.rs. */
const GAIN = 1, OSCILLATOR = 2, BUFFER_SOURCE = 3, BIQUAD = 4, COMPRESSOR = 5, STEREO_PANNER = 6, DELAY = 7, PANNER = 8, CONVOLVER = 9,
  WAVE_SHAPER = 10, ANALYSER = 11, CONSTANT_SOURCE = 12, IIR = 13, SPLITTER = 14, MERGER = 15;
/** Automation calls, as numbered there. */
const VALUE = 0, SET_AT = 1, LINEAR = 2, EXPONENTIAL = 3, TARGET = 4, CURVE = 5, CANCEL = 6, HOLD = 7;

const FLT_MAX = 3.4028234663852886e38;
/** 1200 · log2(FLT_MAX): the detune range */
const DETUNE_MAX = 153600;

const registry = (release: (id: number) => void) =>
  typeof FinalizationRegistry === "function" ? new FinalizationRegistry<number>(release) : null;
const nodes = registry((id) => native.release(id));
// Pages that let go of a context without close() still release it.
const contexts = registry((id) => native.close(id));

const floats = (v: any, what: string) => {
  if (v instanceof Float32Array) return v;
  if (v == null || typeof v !== "object") throw new TypeError(`${what} is not a sequence of numbers.`);
  return Float32Array.from(v as ArrayLike<number>);
};

/** An attribute the native node holds and the page reads back. */
function attribute(proto: object, name: string, convert: (v: any) => any = Number) {
  Object.defineProperty(proto, name, {
    configurable: true, enumerable: true,
    get(this: AudioNode) { return this._attributes[name]; },
    set(this: AudioNode, v: any) {
      const value = convert(v);
      if (value === undefined) return; // invalid enumeration values are ignored
      native.set(this._id, name, typeof value === "boolean" ? Number(value) : value);
      this._attributes[name] = value;
    },
  });
}
const oneOf = (...names: string[]) => (v: any) => names.includes(String(v)) ? String(v) : undefined;

export class AudioParam {
  readonly defaultValue: number;
  readonly minValue: number;
  readonly maxValue: number;
  /** @internal */ _context: AudioContext;
  /** @internal The native node it belongs to, and its place there. */ _id: number;
  /** @internal */ _index: number;
  /** @internal Its values come from this node, which the page may hold only through the param. */ _node: object;
  /** @internal */ _rate: AutomationRate;
  constructor(node: { context: AudioContext; _id: number } , index: number, defaultValue: number, min: number, max: number, rate: AutomationRate = "a-rate") {
    this._node = node; this._context = node.context; this._id = node._id; this._index = index;
    this.defaultValue = Math.fround(defaultValue); this.minValue = Math.fround(min); this.maxValue = Math.fround(max);
    this._rate = rate;
  }
  get automationRate() { return this._rate; }
  set automationRate(r: AutomationRate) {
    if (r !== "a-rate" && r !== "k-rate") return;
    native.paramRate(this._id, this._index, r === "k-rate");
    this._rate = r;
  }
  get value() { return native.paramValue(this._id, this._index); }
  set value(v: number) { this._do(VALUE, Number(v)); }
  /** @internal */ _do(op: number, value: number | Float32Array, time = 0, extra = 0) {
    native.param(this._id, this._index, op, value, time, extra);
    return this;
  }
  setValueAtTime(value: number, startTime: number) { return this._do(SET_AT, Number(value), Number(startTime)); }
  linearRampToValueAtTime(value: number, endTime: number) { return this._do(LINEAR, Number(value), Number(endTime)); }
  exponentialRampToValueAtTime(value: number, endTime: number) { return this._do(EXPONENTIAL, Number(value), Number(endTime)); }
  setTargetAtTime(target: number, startTime: number, timeConstant: number) { return this._do(TARGET, Number(target), Number(startTime), Number(timeConstant)); }
  setValueCurveAtTime(values: ArrayLike<number>, startTime: number, duration: number) {
    return this._do(CURVE, floats(values, "The curve"), Number(startTime), Number(duration));
  }
  cancelScheduledValues(cancelTime: number) { return this._do(CANCEL, 0, Number(cancelTime)); }
  cancelAndHoldAtTime(cancelTime: number) { return this._do(HOLD, 0, Number(cancelTime)); }
}

interface NodeOptions { channelCount?: number; channelCountMode?: ChannelCountMode; channelInterpretation?: ChannelInterpretation }
interface Shape { inputs?: number; outputs?: number; count?: number; mode?: ChannelCountMode; interpretation?: ChannelInterpretation }

/** A new native node, for the constructors: `kind` and what that kind is made with. */
const create = (context: AudioContext, kind: number, ...args: any[]) => {
  if (!(context instanceof AudioContext)) throw new TypeError("parameter 1 is not of type 'BaseAudioContext'.");
  return native.node(context._id, kind, ...args);
};

export class AudioNode extends EventTarget {
  readonly context: AudioContext;
  readonly numberOfInputs: number;
  readonly numberOfOutputs: number;
  declare channelCount: number;
  declare channelCountMode: ChannelCountMode;
  declare channelInterpretation: ChannelInterpretation;
  /** @internal */ _id: number;
  /** @internal */ _attributes: Record<string, any>;
  constructor(context: AudioContext, id: number, shape: Shape = {}) {
    super();
    if (!(context instanceof AudioContext)) throw new TypeError("Illegal constructor");
    this.context = context; this._id = id;
    this.numberOfInputs = shape.inputs ?? 1; this.numberOfOutputs = shape.outputs ?? 1;
    this._attributes = { channelCount: shape.count ?? 2, channelCountMode: shape.mode ?? "max", channelInterpretation: shape.interpretation ?? "speakers" };
    nodes?.register(this, id);
  }
  /** @internal The constructors' options: every one given is set like the attribute or param of its name. */
  _options(options: Record<string, any> | null | undefined, ...names: string[]) {
    for (const name of [...names, "channelCount", "channelCountMode", "channelInterpretation"]) {
      const v = options?.[name];
      if (v === undefined) continue;
      const own = (this as any)[name];
      if (own instanceof AudioParam) own.value = v;
      else (this as any)[name] = v;
    }
  }
  connect(destination: AudioNode | AudioParam, output = 0, input = 0): any {
    const param = destination instanceof AudioParam;
    if (!param && !(destination instanceof AudioNode)) throw new TypeError("Failed to execute 'connect' on 'AudioNode': Overload resolution failed.");
    native.connect(this._id, Number(output) >>> 0, destination._id, param ? 0 : Number(input) >>> 0, param ? destination._index : -1);
    return param ? undefined : destination;
  }
  disconnect(destination?: AudioNode | AudioParam | number, output?: number, input?: number) {
    const place = (v?: number) => v === undefined ? -1 : Number(v) >>> 0;
    if (destination instanceof AudioParam) native.disconnect(this._id, place(output), destination._id, -1, destination._index);
    else if (destination instanceof AudioNode) native.disconnect(this._id, place(output), destination._id, place(input), -1);
    else native.disconnect(this._id, place(destination), 0, -1, -1);
  }
}
attribute(AudioNode.prototype, "channelCount", (v) => Number(v) >>> 0);
attribute(AudioNode.prototype, "channelCountMode", oneOf("max", "clamped-max", "explicit"));
attribute(AudioNode.prototype, "channelInterpretation", oneOf("speakers", "discrete"));

export class AudioDestinationNode extends AudioNode {
  readonly maxChannelCount = 2;
}

/** Where the listener is and looks; panners place their sound around it. */
export class AudioListener {
  readonly positionX: AudioParam; readonly positionY: AudioParam; readonly positionZ: AudioParam;
  readonly forwardX: AudioParam; readonly forwardY: AudioParam; readonly forwardZ: AudioParam;
  readonly upX: AudioParam; readonly upY: AudioParam; readonly upZ: AudioParam;
  constructor(context: AudioContext, id: number) {
    const param = (i: number, v = 0) => new AudioParam({ context, _id: id }, i, v, -FLT_MAX, FLT_MAX);
    this.positionX = param(0); this.positionY = param(1); this.positionZ = param(2);
    this.forwardX = param(3); this.forwardY = param(4); this.forwardZ = param(5, -1);
    this.upX = param(6); this.upY = param(7, 1); this.upZ = param(8);
  }
  setPosition(x: number, y: number, z: number) {
    this.positionX.value = x; this.positionY.value = y; this.positionZ.value = z;
  }
  setOrientation(x: number, y: number, z: number, upX: number, upY: number, upZ: number) {
    this.forwardX.value = x; this.forwardY.value = y; this.forwardZ.value = z;
    this.upX.value = upX; this.upY.value = upY; this.upZ.value = upZ;
  }
}

export class GainNode extends AudioNode {
  readonly gain: AudioParam;
  constructor(context: AudioContext, options?: NodeOptions & { gain?: number }) {
    super(context, create(context, GAIN));
    this.gain = new AudioParam(this, 0, 1, -FLT_MAX, FLT_MAX);
    this._options(options, "gain");
  }
}

// ---------------------------------------------------------------- sources

/** Started sources with `ended` listeners stay reachable until they end (as in browsers), so the
 *  event fires even when the page dropped its reference. */
const playing = new Map<number, AudioScheduledSourceNode>();

export class AudioScheduledSourceNode extends AudioNode {
  /** @internal */ _started = false;
  /** @internal */ _wantEnded = false;
  start(when = 0) { this._begin(Number(when)); }
  /** @internal */ _begin(when: number, offset?: number, duration?: number) {
    native.start(this._id, when, offset, duration);
    this._started = true;
    if (this._wantEnded) playing.set(this._id, this);
  }
  stop(when = 0) { native.stop(this._id, Number(when)); }
  override addEventListener(type: string, fn: any, options?: any) {
    if (type === "ended" && !this._wantEnded) {
      this._wantEnded = true;
      if (this._started) playing.set(this._id, this);
    }
    super.addEventListener(type, fn, options);
  }
}
defineHandlers(AudioScheduledSourceNode.prototype, ["ended"]);

function ended(id: number) {
  const node = playing.get(id);
  playing.delete(id);
  if (node) fire(node, new Event("ended"));
}

export class ConstantSourceNode extends AudioScheduledSourceNode {
  readonly offset: AudioParam;
  constructor(context: AudioContext, options?: { offset?: number }) {
    super(context, create(context, CONSTANT_SOURCE), { inputs: 0 });
    this.offset = new AudioParam(this, 0, 1, -FLT_MAX, FLT_MAX);
    this._options(options, "offset");
  }
}

/** One period of a waveform, as its cosine (`real`) and sine (`imag`) terms. */
export class PeriodicWave {
  /** @internal */ _real: Float32Array;
  /** @internal */ _imag: Float32Array;
  /** @internal */ _raw: boolean;
  constructor(context: AudioContext, options: { real?: ArrayLike<number>; imag?: ArrayLike<number>; disableNormalization?: boolean } = {}) {
    if (!(context instanceof AudioContext)) throw new TypeError("Failed to construct 'PeriodicWave': parameter 1 is not of type 'BaseAudioContext'.");
    const { real, imag } = options;
    const length = real?.length ?? imag?.length ?? 2;
    this._real = real ? Float32Array.from(real) : new Float32Array(length);
    this._imag = imag ? Float32Array.from(imag) : new Float32Array(length);
    if (!real && !imag) this._imag[1] = 1; // a sine
    if (this._real.length !== this._imag.length || length < 2) {
      throw new DOMException(`Failed to construct 'PeriodicWave': real (${this._real.length}) and imag (${this._imag.length}) must have the same length, at least 2.`, "IndexSizeError");
    }
    this._raw = !!options.disableNormalization;
  }
}

const oscillatorType = oneOf("sine", "square", "sawtooth", "triangle");

export class OscillatorNode extends AudioScheduledSourceNode {
  readonly frequency: AudioParam;
  readonly detune: AudioParam;
  constructor(context: AudioContext, options?: NodeOptions & { type?: OscillatorType; frequency?: number; detune?: number; periodicWave?: PeriodicWave }) {
    super(context, create(context, OSCILLATOR), { inputs: 0 });
    const nyquist = context.sampleRate / 2;
    this.frequency = new AudioParam(this, 0, 440, -nyquist, nyquist);
    this.detune = new AudioParam(this, 1, 0, -DETUNE_MAX, DETUNE_MAX);
    this._attributes.type = "sine";
    if (options?.periodicWave) this.setPeriodicWave(options.periodicWave);
    else this._options(options, "type");
    this._options(options, "frequency", "detune");
  }
  get type(): OscillatorType { return this._attributes.type; }
  set type(t: OscillatorType) {
    if (t === "custom") throw new DOMException("Failed to set the 'type' property on 'OscillatorNode': 'type' cannot be set directly to 'custom'.  Use setPeriodicWave() to create a custom Oscillator type.", "InvalidStateError");
    if (oscillatorType(t) === undefined) return;
    native.set(this._id, "type", t);
    this._attributes.type = t;
  }
  setPeriodicWave(wave: PeriodicWave) {
    if (!(wave instanceof PeriodicWave)) throw new TypeError("Failed to execute 'setPeriodicWave' on 'OscillatorNode': parameter 1 is not of type 'PeriodicWave'.");
    native.wave(this._id, wave._real, wave._imag, wave._raw);
    this._attributes.type = "custom";
  }
}

// ---- AudioBuffer: the samples live in JS (getChannelData) and, once a node takes them, natively.
// A buffer is copied to native when a node acquires it (a source at start(), or when `buffer` is set on a
// started one; a convolver when `buffer` is set) and only if it changed since: getChannelData() and
// copyToChannel() mark it changed, so writes through an array from getChannelData() before a start are heard
// (writes after that start without calling getChannelData() again are not, as with the spec's acquire).
// Decoded buffers start out native-only; their JS arrays are made on first use.

const buffers = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<{ id: number }>((h) => { if (h.id) native.bufferRelease(h.id); }) : null;

function channelIndex(buffer: AudioBuffer, channel: any, method: string) {
  const c = Number(channel) >>> 0;
  if (c >= buffer.numberOfChannels) throw new DOMException(`Failed to execute '${method}' on 'AudioBuffer': The ${method === "getChannelData" ? "channel" : "channelNumber"} provided (${channel}) is outside the range [0, ${buffer.numberOfChannels - 1}].`, "IndexSizeError");
  return c;
}

export class AudioBuffer {
  /** @internal */ _length: number;
  /** @internal */ _rate: number;
  /** @internal */ _channels: (Float32Array | null)[];
  /** @internal */ _h = { id: 0 };
  /** @internal */ _dirty = true;
  constructor(options: { length: number; numberOfChannels?: number; sampleRate: number }) {
    if (options == null || typeof options !== "object") throw new TypeError("Failed to construct 'AudioBuffer': 1 argument required, but only 0 present.");
    for (const k of ["length", "sampleRate"] as const) {
      if (options[k] === undefined) throw new TypeError(`Failed to construct 'AudioBuffer': Failed to read the '${k}' property from 'AudioBufferOptions': Required member is undefined.`);
    }
    const nch = options.numberOfChannels === undefined ? 1 : Number(options.numberOfChannels) >>> 0;
    const len = Number(options.length) >>> 0;
    const rate = Number(options.sampleRate);
    if (nch < 1 || nch > 32) throw new DOMException(`Failed to construct 'AudioBuffer': The number of channels provided (${nch}) is outside the range [1, 32].`, "NotSupportedError");
    if (len < 1) throw new DOMException(`Failed to construct 'AudioBuffer': The number of frames provided (${len}) is less than or equal to the minimum bound (0).`, "NotSupportedError");
    if (!(rate >= 3000 && rate <= 768000)) throw new DOMException(`Failed to construct 'AudioBuffer': The sample rate provided (${rate}) is outside the range [3000, 768000].`, "NotSupportedError");
    this._length = len; this._rate = rate;
    this._channels = new Array(nch).fill(null);
    buffers?.register(this, this._h);
  }
  get sampleRate() { return this._rate; }
  get length() { return this._length; }
  get duration() { return this._length / this._rate; }
  get numberOfChannels() { return this._channels.length; }
  /** @internal */ _channel(c: number): Float32Array {
    let a = this._channels[c];
    if (!a) {
      a = (this._h.id && native.bufferRead(this._h.id, c)) || new Float32Array(this._length);
      this._channels[c] = a;
    }
    return a;
  }
  getChannelData(channel: number): Float32Array {
    const c = channelIndex(this, channel, "getChannelData");
    this._dirty = true; // the page may write through it until the next start
    return this._channel(c);
  }
  copyFromChannel(destination: Float32Array, channelNumber: number, bufferOffset = 0) {
    if (!(destination instanceof Float32Array)) throw new TypeError("Failed to execute 'copyFromChannel' on 'AudioBuffer': parameter 1 is not of type 'Float32Array'.");
    const c = channelIndex(this, channelNumber, "copyFromChannel");
    const off = Number(bufferOffset) >>> 0;
    if (off >= this._length) return;
    const n = Math.min(this._length - off, destination.length);
    destination.set(this._channel(c).subarray(off, off + n));
  }
  copyToChannel(source: Float32Array, channelNumber: number, bufferOffset = 0) {
    if (!(source instanceof Float32Array)) throw new TypeError("Failed to execute 'copyToChannel' on 'AudioBuffer': parameter 1 is not of type 'Float32Array'.");
    const c = channelIndex(this, channelNumber, "copyToChannel");
    const off = Number(bufferOffset) >>> 0;
    if (off >= this._length) return;
    const n = Math.min(this._length - off, source.length);
    this._channel(c).set(source.subarray(0, n), off);
    this._dirty = true;
  }
  /** @internal The native content id, copied over first if the page changed the samples. */
  _acquire(): number {
    if (this._dirty || !this._h.id) {
      this._h.id = native.bufferStore(this._h.id, this._rate, this._length, this._channels);
      this._dirty = false;
    }
    return this._h.id;
  }
  /** @internal A buffer whose content is already native (decodeAudioData). */
  static _native(id: number, channels: number, length: number, sampleRate: number) {
    const b = new AudioBuffer({ length, numberOfChannels: channels, sampleRate });
    b._h.id = id;
    b._dirty = false;
    return b;
  }
}

function bufferOrNull(b: any, node: string): AudioBuffer | null {
  if (b == null) return null;
  if (!(b instanceof AudioBuffer)) throw new TypeError(`Failed to set the 'buffer' property on '${node}': The provided value is not of type 'AudioBuffer'.`);
  return b;
}

export class AudioBufferSourceNode extends AudioScheduledSourceNode {
  readonly playbackRate: AudioParam;
  readonly detune: AudioParam;
  declare loop: boolean;
  declare loopStart: number;
  declare loopEnd: number;
  /** @internal */ _buffer: AudioBuffer | null = null;
  /** @internal */ _bufferSet = false;
  constructor(context: AudioContext, options?: { buffer?: AudioBuffer | null; detune?: number; loop?: boolean; loopStart?: number; loopEnd?: number; playbackRate?: number }) {
    super(context, create(context, BUFFER_SOURCE), { inputs: 0 });
    this.playbackRate = new AudioParam(this, 0, 1, -FLT_MAX, FLT_MAX, "k-rate");
    this.detune = new AudioParam(this, 1, 0, -FLT_MAX, FLT_MAX, "k-rate");
    Object.assign(this._attributes, { loop: false, loopStart: 0, loopEnd: 0 });
    this._options(options, "buffer", "playbackRate", "detune", "loop", "loopStart", "loopEnd");
  }
  get buffer() { return this._buffer; }
  set buffer(v: AudioBuffer | null) {
    const b = bufferOrNull(v, "AudioBufferSourceNode");
    if (b && this._bufferSet) throw new DOMException("Failed to set the 'buffer' property on 'AudioBufferSourceNode': Cannot set buffer to non-null after it has been already been set to a non-null buffer.", "InvalidStateError");
    if (b) this._bufferSet = true;
    this._buffer = b;
    if (this._started) native.setBuffer(this._id, b ? b._acquire() : 0);
  }
  override start(when = 0, offset?: number, duration?: number) {
    // (A start the rules reject below leaves the buffer unacquired only in the native node, which keeps the first.)
    if (this._buffer && !this._started) native.setBuffer(this._id, this._buffer._acquire());
    this._begin(Number(when), offset === undefined ? undefined : Number(offset), duration === undefined ? undefined : Number(duration));
  }
}
attribute(AudioBufferSourceNode.prototype, "loop", Boolean);
attribute(AudioBufferSourceNode.prototype, "loopStart");
attribute(AudioBufferSourceNode.prototype, "loopEnd");

// ---------------------------------------------------------------- effects

function frequencyResponse(node: AudioNode, hz: Float32Array, mag: Float32Array, phase: Float32Array) {
  [hz, mag, phase].forEach((a, i) => {
    if (!(a instanceof Float32Array)) throw new TypeError(`Failed to execute 'getFrequencyResponse' on '${node.constructor.name}': parameter ${i + 1} is not of type 'Float32Array'.`);
  });
  native.response(node._id, hz, mag, phase);
}

export class BiquadFilterNode extends AudioNode {
  readonly frequency: AudioParam;
  readonly detune: AudioParam;
  readonly Q: AudioParam;
  readonly gain: AudioParam;
  declare type: BiquadFilterType;
  constructor(context: AudioContext, options?: NodeOptions & { type?: BiquadFilterType; frequency?: number; detune?: number; Q?: number; gain?: number }) {
    super(context, create(context, BIQUAD));
    this.frequency = new AudioParam(this, 0, 350, 0, context.sampleRate / 2);
    this.detune = new AudioParam(this, 1, 0, -DETUNE_MAX, DETUNE_MAX);
    this.Q = new AudioParam(this, 2, 1, -FLT_MAX, FLT_MAX);
    this.gain = new AudioParam(this, 3, 0, -FLT_MAX, 1541);
    this._attributes.type = "lowpass";
    this._options(options, "type", "frequency", "detune", "Q", "gain");
  }
  getFrequencyResponse(frequencyHz: Float32Array, magResponse: Float32Array, phaseResponse: Float32Array) {
    frequencyResponse(this, frequencyHz, magResponse, phaseResponse);
  }
}
attribute(BiquadFilterNode.prototype, "type", oneOf("lowpass", "highpass", "bandpass", "lowshelf", "highshelf", "peaking", "notch", "allpass"));

export class IIRFilterNode extends AudioNode {
  constructor(context: AudioContext, options: NodeOptions & { feedforward: ArrayLike<number>; feedback: ArrayLike<number> }) {
    if (options?.feedforward == null || options.feedback == null) throw new TypeError("Failed to construct 'IIRFilterNode': feedforward and feedback are required.");
    super(context, create(context, IIR, 0, Float64Array.from(options.feedforward), Float64Array.from(options.feedback)));
    this._options(options);
  }
  getFrequencyResponse(frequencyHz: Float32Array, magResponse: Float32Array, phaseResponse: Float32Array) {
    frequencyResponse(this, frequencyHz, magResponse, phaseResponse);
  }
}

export class DynamicsCompressorNode extends AudioNode {
  readonly threshold: AudioParam;
  readonly knee: AudioParam;
  readonly ratio: AudioParam;
  readonly attack: AudioParam;
  readonly release: AudioParam;
  constructor(context: AudioContext, options?: NodeOptions & { threshold?: number; knee?: number; ratio?: number; attack?: number; release?: number }) {
    super(context, create(context, COMPRESSOR), { mode: "clamped-max" });
    this.threshold = new AudioParam(this, 0, -24, -100, 0, "k-rate");
    this.knee = new AudioParam(this, 1, 30, 0, 40, "k-rate");
    this.ratio = new AudioParam(this, 2, 12, 1, 20, "k-rate");
    this.attack = new AudioParam(this, 3, 0.003, 0, 1, "k-rate");
    this.release = new AudioParam(this, 4, 0.25, 0, 1, "k-rate");
    this._options(options, "threshold", "knee", "ratio", "attack", "release");
  }
  /** gain reduction now applied, in dB (≤ 0) */
  get reduction() { return native.reduction(this._id); }
}

export class DelayNode extends AudioNode {
  readonly delayTime: AudioParam;
  constructor(context: AudioContext, options?: NodeOptions & { maxDelayTime?: number; delayTime?: number }) {
    const longest = Number(options?.maxDelayTime ?? 1);
    super(context, create(context, DELAY, longest));
    this.delayTime = new AudioParam(this, 0, 0, 0, longest);
    this._options(options, "delayTime");
  }
}

export class StereoPannerNode extends AudioNode {
  readonly pan: AudioParam;
  constructor(context: AudioContext, options?: NodeOptions & { pan?: number }) {
    super(context, create(context, STEREO_PANNER), { mode: "clamped-max" });
    this.pan = new AudioParam(this, 0, 0, -1, 1);
    this._options(options, "pan");
  }
}

/** A sound at a place, heard from the context's listener. */
export class PannerNode extends AudioNode {
  readonly positionX: AudioParam; readonly positionY: AudioParam; readonly positionZ: AudioParam;
  readonly orientationX: AudioParam; readonly orientationY: AudioParam; readonly orientationZ: AudioParam;
  declare panningModel: PanningModelType;
  declare distanceModel: DistanceModelType;
  declare refDistance: number;
  declare maxDistance: number;
  declare rolloffFactor: number;
  declare coneInnerAngle: number;
  declare coneOuterAngle: number;
  declare coneOuterGain: number;
  constructor(context: AudioContext, options?: NodeOptions & Record<string, any>) {
    super(context, create(context, PANNER), { mode: "clamped-max" });
    const param = (i: number, v = 0) => new AudioParam(this, i, v, -FLT_MAX, FLT_MAX);
    this.positionX = param(0); this.positionY = param(1); this.positionZ = param(2);
    this.orientationX = param(3, 1); this.orientationY = param(4); this.orientationZ = param(5);
    Object.assign(this._attributes, {
      panningModel: "equalpower", distanceModel: "inverse", refDistance: 1, maxDistance: 10000, rolloffFactor: 1,
      coneInnerAngle: 360, coneOuterAngle: 360, coneOuterGain: 0,
    });
    this._options(options, "panningModel", "distanceModel", "refDistance", "maxDistance", "rolloffFactor", "coneInnerAngle", "coneOuterAngle", "coneOuterGain",
      "positionX", "positionY", "positionZ", "orientationX", "orientationY", "orientationZ");
  }
  setPosition(x: number, y: number, z: number) {
    this.positionX.value = x; this.positionY.value = y; this.positionZ.value = z;
  }
  setOrientation(x: number, y: number, z: number) {
    this.orientationX.value = x; this.orientationY.value = y; this.orientationZ.value = z;
  }
}
attribute(PannerNode.prototype, "panningModel", oneOf("equalpower", "HRTF"));
attribute(PannerNode.prototype, "distanceModel", oneOf("linear", "inverse", "exponential"));
for (const name of ["refDistance", "maxDistance", "rolloffFactor", "coneInnerAngle", "coneOuterAngle", "coneOuterGain"]) attribute(PannerNode.prototype, name);

export class ConvolverNode extends AudioNode {
  declare normalize: boolean;
  /** @internal */ _buffer: AudioBuffer | null = null;
  constructor(context: AudioContext, options?: NodeOptions & { buffer?: AudioBuffer | null; disableNormalization?: boolean }) {
    super(context, create(context, CONVOLVER), { mode: "clamped-max" });
    this._attributes.normalize = true;
    if (options?.disableNormalization) this.normalize = false;
    this._options(options, "buffer");
  }
  get buffer() { return this._buffer; }
  set buffer(v: AudioBuffer | null) {
    const b = bufferOrNull(v, "ConvolverNode");
    native.setBuffer(this._id, b ? b._acquire() : 0);
    this._buffer = b;
  }
}
attribute(ConvolverNode.prototype, "normalize", Boolean);

export class WaveShaperNode extends AudioNode {
  declare oversample: OverSampleType;
  /** @internal */ _curve: Float32Array | null = null;
  constructor(context: AudioContext, options?: NodeOptions & { curve?: ArrayLike<number>; oversample?: OverSampleType }) {
    super(context, create(context, WAVE_SHAPER));
    this._attributes.oversample = "none";
    if (options?.curve) this.curve = floats(options.curve, "The curve");
    this._options(options, "oversample");
  }
  get curve() { return this._curve; }
  set curve(v: Float32Array | null) {
    if (v != null && !(v instanceof Float32Array)) throw new TypeError("Failed to set the 'curve' property on 'WaveShaperNode': The provided value is not of type 'Float32Array'.");
    native.curve(this._id, v ?? null);
    this._curve = v ? v.slice() : null;
  }
}
attribute(WaveShaperNode.prototype, "oversample", oneOf("none", "2x", "4x"));

export class AnalyserNode extends AudioNode {
  declare fftSize: number;
  declare minDecibels: number;
  declare maxDecibels: number;
  declare smoothingTimeConstant: number;
  constructor(context: AudioContext, options?: NodeOptions & { fftSize?: number; minDecibels?: number; maxDecibels?: number; smoothingTimeConstant?: number }) {
    super(context, create(context, ANALYSER));
    Object.assign(this._attributes, { fftSize: 2048, minDecibels: -100, maxDecibels: -30, smoothingTimeConstant: 0.8 });
    // (Whichever of the two moves outwards goes first, so that they never cross on the way.)
    const order = Number(options?.minDecibels ?? -100) < -30 ? ["minDecibels", "maxDecibels"] : ["maxDecibels", "minDecibels"];
    this._options(options, "fftSize", "smoothingTimeConstant", ...order);
  }
  get frequencyBinCount() { return this.fftSize / 2; }
  /** @internal */ _read(frequency: boolean, array: any, type: Function, method: string) {
    if (!(array instanceof (type as any)) && !(type === Uint8Array && array instanceof Uint8ClampedArray)) {
      throw new TypeError(`Failed to execute '${method}' on 'AnalyserNode': parameter 1 is not of type '${type.name}'.`);
    }
    native.analyse(this._id, frequency, array);
  }
  getFloatFrequencyData(array: Float32Array) { this._read(true, array, Float32Array, "getFloatFrequencyData"); }
  getByteFrequencyData(array: Uint8Array) { this._read(true, array, Uint8Array, "getByteFrequencyData"); }
  getFloatTimeDomainData(array: Float32Array) { this._read(false, array, Float32Array, "getFloatTimeDomainData"); }
  getByteTimeDomainData(array: Uint8Array) { this._read(false, array, Uint8Array, "getByteTimeDomainData"); }
}
attribute(AnalyserNode.prototype, "fftSize", (v) => Number(v) >>> 0);
for (const name of ["minDecibels", "maxDecibels", "smoothingTimeConstant"]) attribute(AnalyserNode.prototype, name);

export class ChannelSplitterNode extends AudioNode {
  constructor(context: AudioContext, options?: NodeOptions & { numberOfOutputs?: number }) {
    const n = Number(options?.numberOfOutputs ?? 6) >>> 0;
    super(context, create(context, SPLITTER, n), { outputs: n, count: n, mode: "explicit", interpretation: "discrete" });
    this._options(options);
  }
}

export class ChannelMergerNode extends AudioNode {
  constructor(context: AudioContext, options?: NodeOptions & { numberOfInputs?: number }) {
    const n = Number(options?.numberOfInputs ?? 6) >>> 0;
    super(context, create(context, MERGER, n), { inputs: n, count: 1, mode: "explicit" });
    this._options(options);
  }
}

/** What an `<audio>` element plays (runtime/dom/media.ts), in a graph instead of on its own. */
export class MediaElementAudioSourceNode extends AudioNode {
  readonly mediaElement: any;
  constructor(context: AudioContext, options: { mediaElement: any }) {
    const what = "Failed to construct 'MediaElementAudioSourceNode': ";
    if (arguments.length < 2) throw new TypeError(`${what}2 arguments required, but only ${arguments.length} present.`);
    if (!(context instanceof AudioContext)) throw new TypeError(`${what}parameter 1 is not of type 'AudioContext'.`);
    const element = options?.mediaElement;
    if (element === undefined) throw new TypeError(`${what}Failed to read the 'mediaElement' property from 'MediaElementAudioSourceOptions': Required member is undefined.`);
    if (!isMediaElement(element)) throw new TypeError(`${what}Failed to read the 'mediaElement' property from 'MediaElementAudioSourceOptions': Failed to convert value to 'HTMLMediaElement'.`);
    const id = element._source(context._id);
    if (!id) throw new DOMException(`${what}HTMLMediaElement already connected previously to a different MediaElementSourceNode.`, "InvalidStateError");
    super(context, id, { inputs: 0 });
    this.mediaElement = element;
    element._source(context._id, this);
  }
}
const isMediaElement = (it: any) => typeof g.HTMLMediaElement === "function" && it instanceof g.HTMLMediaElement;

// ---------------------------------------------------------------- AudioContext

function isDetached(b: ArrayBuffer) {
  const d = (b as any).detached;
  if (typeof d === "boolean") return d;
  try { new Uint8Array(b); return false; } catch { return true; }
}

type AudioState = "suspended" | "running" | "closed";

export class AudioContext extends EventTarget {
  readonly sampleRate: number;
  readonly destination: AudioDestinationNode;
  readonly listener: AudioListener;
  readonly baseLatency: number;
  readonly audioWorklet = undefined;
  /** @internal */ _id: number;
  /** @internal */ _state: AudioState = "running";
  /** @internal */ _closedAt = 0;
  constructor(_options: { latencyHint?: any; sampleRate?: number } = {}) {
    super();
    const [id, destination, listener] = native.create();
    this._id = id;
    this.sampleRate = native.rate();
    this.baseLatency = 128 / this.sampleRate;
    this.destination = new AudioDestinationNode(this, destination, { outputs: 0, mode: "explicit" });
    this.listener = new AudioListener(this, listener);
    contexts?.register(this, id);
  }
  get currentTime() { return this._state === "closed" ? this._closedAt : native.time(this._id); }
  get outputLatency() { return native.latency(); }
  get state() { return this._state; }
  /** @internal */ _setState(s: AudioState) {
    if (this._state === s) return;
    this._state = s;
    setTimeout(() => fire(this, new Event("statechange")), 0);
  }
  createAnalyser() { return new AnalyserNode(this); }
  createBiquadFilter() { return new BiquadFilterNode(this); }
  createBuffer(numberOfChannels: number, length: number, sampleRate: number) { return new AudioBuffer({ numberOfChannels, length, sampleRate }); }
  createBufferSource() { return new AudioBufferSourceNode(this); }
  createChannelMerger(numberOfInputs = 6) { return new ChannelMergerNode(this, { numberOfInputs }); }
  createChannelSplitter(numberOfOutputs = 6) { return new ChannelSplitterNode(this, { numberOfOutputs }); }
  createConstantSource() { return new ConstantSourceNode(this); }
  createConvolver() { return new ConvolverNode(this); }
  createDelay(maxDelayTime = 1) { return new DelayNode(this, { maxDelayTime }); }
  createDynamicsCompressor() { return new DynamicsCompressorNode(this); }
  createGain() { return new GainNode(this); }
  createIIRFilter(feedforward: ArrayLike<number>, feedback: ArrayLike<number>) { return new IIRFilterNode(this, { feedforward, feedback }); }
  createMediaElementSource(mediaElement: any) {
    const what = "Failed to execute 'createMediaElementSource' on 'AudioContext': ";
    if (!isMediaElement(mediaElement)) throw new TypeError(`${what}parameter 1 is not of type 'HTMLMediaElement'.`);
    try {
      return new MediaElementAudioSourceNode(this, { mediaElement });
    } catch (e: any) {
      throw e instanceof DOMException ? new DOMException(e.message.replace(/^.*?: /, what), e.name) : e;
    }
  }
  createOscillator() { return new OscillatorNode(this); }
  createPanner() { return new PannerNode(this); }
  createPeriodicWave(real: ArrayLike<number>, imag: ArrayLike<number>, constraints?: { disableNormalization?: boolean }) {
    return new PeriodicWave(this, { real, imag, disableNormalization: constraints?.disableNormalization });
  }
  createStereoPanner() { return new StereoPannerNode(this); }
  createWaveShaper() { return new WaveShaperNode(this); }
  /** Decodes on a worker thread, resampled to this context's rate. Detaches `audioData`, as the spec does. */
  decodeAudioData(audioData: ArrayBuffer, successCallback?: ((b: AudioBuffer) => void) | null, errorCallback?: ((e: DOMException) => void) | null): Promise<AudioBuffer> {
    if (!(audioData instanceof ArrayBuffer)) return Promise.reject(new TypeError("Failed to execute 'decodeAudioData' on 'BaseAudioContext': parameter 1 is not of type 'ArrayBuffer'."));
    const fail = (e: DOMException) => { if (typeof errorCallback === "function") errorCallback(e); };
    if (isDetached(audioData)) {
      const e = new DOMException("Failed to execute 'decodeAudioData' on 'BaseAudioContext': Cannot decode detached ArrayBuffer.", "DataCloneError");
      setTimeout(() => fail(e), 0);
      return Promise.reject(e);
    }
    let bytes = audioData;
    try { if (typeof (audioData as any).transfer === "function") bytes = (audioData as any).transfer(); } catch { /* not detachable (Wasm memory): decode a copy */ }
    return new Promise((resolve, reject) => {
      native.decode(bytes, (id, channels, length, sampleRate) => {
        if (!id) {
          const e = new DOMException(`Unable to decode audio data${channels ? ` (${channels})` : ""}.`, "EncodingError");
          reject(e);
          fail(e);
          return;
        }
        const b = AudioBuffer._native(id, channels, length!, sampleRate!);
        resolve(b);
        if (typeof successCallback === "function") successCallback(b);
      });
    });
  }
  getOutputTimestamp() { return { contextTime: Math.max(0, this.currentTime - this.outputLatency), performanceTime: performance.now() }; }
  resume(): Promise<void> {
    if (this._state === "closed") return Promise.reject(new DOMException("Cannot resume a closed AudioContext.", "InvalidStateError"));
    native.pause(this._id, false);
    this._setState("running");
    return Promise.resolve();
  }
  suspend(): Promise<void> {
    if (this._state === "closed") return Promise.reject(new DOMException("Cannot suspend a closed AudioContext.", "InvalidStateError"));
    native.pause(this._id, true);
    this._setState("suspended");
    return Promise.resolve();
  }
  close(): Promise<void> {
    if (this._state === "closed") return Promise.reject(new DOMException("Cannot close a closed AudioContext.", "InvalidStateError"));
    this._closedAt = this.currentTime;
    native.close(this._id);
    for (const [id, node] of playing) if (node.context === this) playing.delete(id);
    this._setState("closed");
    return Promise.resolve();
  }
}
defineHandlers(AudioContext.prototype, ["statechange"]);

// ---------------------------------------------------------------- install

/** The Web Audio globals, and what they can do on this host as `ThreeRT.capabilities.audio`. */
export function installAudio() {
  native.setHandler(ended);
  installThreeRTCapabilities().setAudioFeatures(native.features());
  Object.assign(g, {
    AudioContext, webkitAudioContext: AudioContext, BaseAudioContext: AudioContext, AudioNode, AudioParam, AudioListener, AudioBuffer,
    AudioDestinationNode, AudioScheduledSourceNode, AudioBufferSourceNode, ConstantSourceNode, OscillatorNode, PeriodicWave,
    AnalyserNode, BiquadFilterNode, ChannelMergerNode, ChannelSplitterNode, ConvolverNode, DelayNode, DynamicsCompressorNode, GainNode,
    IIRFilterNode, MediaElementAudioSourceNode, PannerNode, StereoPannerNode, WaveShaperNode,
  });
}
