// A port of three.js r188's animation module (MIT licence, https://github.com/mrdoob/three.js) for this package's
// objects: AnimationMixer / AnimationAction / AnimationClip, the keyframe tracks and interpolants, PropertyBinding /
// PropertyMixer, AnimationObjectGroup, AnimationUtils, Clock, Timer and EventDispatcher, with three's names, internals
// and arithmetic (test/three-compat-animation*.test.ts hold it to three's results bit for bit). An Object3D here has
// no `uuid`, so where three reads `root.uuid` / `object.uuid`, `uuidOf` answers.
import { MathUtils, Quaternion } from "./math.ts";

export const LoopOnce = 2200;
export const LoopRepeat = 2201;
export const LoopPingPong = 2202;
export const InterpolateDiscrete = 2300;
export const InterpolateLinear = 2301;
export const InterpolateSmooth = 2302;
export const InterpolateBezier = 2303;
export const ZeroCurvatureEnding = 2400;
export const ZeroSlopeEnding = 2401;
export const WrapAroundEnding = 2402;
export const NormalAnimationBlendMode = 2500;
export const AdditiveAnimationBlendMode = 2501;

export type AnimationActionLoopStyles = typeof LoopOnce | typeof LoopRepeat | typeof LoopPingPong;
export type InterpolationModes = typeof InterpolateDiscrete | typeof InterpolateLinear | typeof InterpolateSmooth | typeof InterpolateBezier;
export type InterpolationEndingModes = typeof ZeroCurvatureEnding | typeof ZeroSlopeEnding | typeof WrapAroundEnding;
export type AnimationBlendMode = typeof NormalAnimationBlendMode | typeof AdditiveAnimationBlendMode;

type TypedArray = Int8Array | Uint8Array | Uint8ClampedArray | Int16Array | Uint16Array | Int32Array | Uint32Array | Float32Array | Float64Array;
/** What keyframes and mixed values are held in: a typed array, or a plain array (booleans, strings). */
export type AnimationBuffer = TypedArray | any[];
/** A track name taken apart (`PropertyBinding.parseTrackName`). */
export interface ParsedPath {
  nodeName: string | undefined;
  objectName: string | undefined;
  objectIndex: string | number | undefined;
  propertyName: string;
  propertyIndex: string | number | undefined;
}
/** The control points of a Bezier track: `[time, value]` pairs per keyframe and component. */
export interface KeyframeTrackSettings {
  inTangents?: AnimationBuffer;
  outTangents?: AnimationBuffer;
}

const _uuids = new WeakMap<object, string>();
/** three's `object.uuid`: the object's own, or one kept for it here. */
function uuidOf(object: any): string {
  const uuid = object.uuid;
  if (typeof uuid === "string") return uuid;
  let made = _uuids.get(object);
  if (made === undefined) {
    made = MathUtils.generateUUID();
    _uuids.set(object, made);
  }
  return made;
}

function warn(...params: any[]): void {
  console.warn("THREE." + params.shift(), ...params);
}

function error(...params: any[]): void {
  console.error("THREE." + params.shift(), ...params);
}

function isTypedArray(array: any): boolean {
  return ArrayBuffer.isView(array) && !(array instanceof DataView);
}

/** three's EventDispatcher. */
/**
 * A root that samples clips of its own (model.ts `GLTFModel`: its file's clips are the engine's to sample and blend).
 * A mixer hands such a root its actions on those clips, each one's time in its clip and its weight after every
 * update, in place of sampling tracks. This, `tracksOf` and the lines that use them are this module's only additions
 * to three.js's.
 */
export interface ClipHost {
  /** Whether the root samples `action`'s clip itself. */
  hostsAction(action: AnimationAction): boolean;
  /** `mixer`'s active actions that the root samples, in the mixer's order (a weight of 0: active, not counted). */
  setLayers(mixer: AnimationMixer, layers: HostedLayer[]): void;
  /**
   * An action left the mixer's active ones (`remaining`: those still active on the root): what only it animated goes
   * back at once, what another active action animates too stays as it was until the next update, as three.js's
   * bindings have it.
   */
  dropLayer(mixer: AnimationMixer, action: AnimationAction, remaining: AnimationAction[]): void;
  /** A node of the root's own that a track of an action sampled here names (null: none): the root hosts no more. */
  findAnimationNode(name: string): unknown;
  /** A mixer samples a clip on the root's nodes: every clip on it is sampled by its mixer. */
  readonly scripted: boolean;
}

export interface HostedLayer {
  action: AnimationAction;
  time: number;
  weight: number;
}

function hostOf(root: any): ClipHost | null {
  return root && typeof root.hostsAction === "function" && typeof root.setLayers === "function" ? root : null;
}

/** A clip's tracks for a mixer that samples it (a model's clip gives them without counting the asking as scene code's). */
function tracksOf(clip: any): KeyframeTrack[] {
  return typeof clip._tracks === "function" ? clip._tracks() : clip.tracks;
}

export class EventDispatcher {
  declare _listeners: Record<string, Array<(event: any) => void>> | undefined;

  addEventListener(type: string, listener: (event: any) => void): void {
    if (this._listeners === undefined) this._listeners = {};
    const listeners = this._listeners;
    if (listeners[type] === undefined) {
      listeners[type] = [];
    }
    if (listeners[type].indexOf(listener) === -1) {
      listeners[type].push(listener);
    }
  }

  hasEventListener(type: string, listener: (event: any) => void): boolean {
    const listeners = this._listeners;
    if (listeners === undefined) return false;
    return listeners[type] !== undefined && listeners[type].indexOf(listener) !== -1;
  }

  removeEventListener(type: string, listener: (event: any) => void): void {
    const listeners = this._listeners;
    if (listeners === undefined) return;
    const listenerArray = listeners[type];
    if (listenerArray !== undefined) {
      const index = listenerArray.indexOf(listener);
      if (index !== -1) {
        listenerArray.splice(index, 1);
      }
    }
  }

  dispatchEvent(event: { type: string; [key: string]: any }): void {
    const listeners = this._listeners;
    if (listeners === undefined) return;
    const listenerArray = listeners[event.type];
    if (listenerArray !== undefined) {
      event.target = this;
      // Make a copy, in case listeners are removed while iterating.
      const array = listenerArray.slice(0);
      for (let i = 0, l = array.length; i < l; i++) {
        array[i].call(this, event);
      }
      event.target = null;
    }
  }
}

/** The base of the interpolants: finds the keyframe interval of a time (cached; linear, then binary search). */
export class Interpolant {
  declare parameterPositions: AnimationBuffer;
  declare _cachedIndex: number;
  declare resultBuffer: AnimationBuffer;
  declare sampleValues: AnimationBuffer;
  declare valueSize: number;
  declare settings: any;
  declare DefaultSettings_: any;

  constructor(parameterPositions: AnimationBuffer, sampleValues: AnimationBuffer, sampleSize: number, resultBuffer?: AnimationBuffer | null) {
    this.parameterPositions = parameterPositions;
    this._cachedIndex = 0;
    this.resultBuffer = resultBuffer !== undefined ? (resultBuffer as AnimationBuffer) : new (sampleValues as any).constructor(sampleSize);
    this.sampleValues = sampleValues;
    this.valueSize = sampleSize;
    this.settings = null;
    this.DefaultSettings_ = {};
  }

  evaluate(t: number): AnimationBuffer {
    const pp = this.parameterPositions;
    let i1 = this._cachedIndex,
      t1 = pp[i1],
      t0 = pp[i1 - 1];

    validate_interval: {
      seek: {
        let right: number;

        linear_scan: {
          forward_scan: if (!(t < t1)) {
            for (let giveUpAt = i1 + 2; ; ) {
              if (t1 === undefined) {
                if (t < t0) break forward_scan;

                // after end
                i1 = pp.length;
                this._cachedIndex = i1;
                return this.copySampleValue_(i1 - 1);
              }

              if (i1 === giveUpAt) break; // this loop

              t0 = t1;
              t1 = pp[++i1];

              if (t < t1) {
                // we have arrived at the sought interval
                break seek;
              }
            }

            // prepare binary search on the right side of the index
            right = pp.length;
            break linear_scan;
          }

          if (!(t >= t0)) {
            // looping?
            const t1global = pp[1];

            if (t < t1global) {
              i1 = 2; // + 1, using the scan for the details
              t0 = t1global;
            }

            // linear reverse scan
            for (let giveUpAt = i1 - 2; ; ) {
              if (t0 === undefined) {
                // before start
                this._cachedIndex = 0;
                return this.copySampleValue_(0);
              }

              if (i1 === giveUpAt) break; // this loop

              t1 = t0;
              t0 = pp[--i1 - 1];

              if (t >= t0) {
                // we have arrived at the sought interval
                break seek;
              }
            }

            // prepare binary search on the left side of the index
            right = i1;
            i1 = 0;
            break linear_scan;
          }

          // the interval is valid
          break validate_interval;
        } // linear scan

        // binary search
        while (i1 < right) {
          const mid = (i1 + right) >>> 1;

          if (t < pp[mid]) {
            right = mid;
          } else {
            i1 = mid + 1;
          }
        }

        t1 = pp[i1];
        t0 = pp[i1 - 1];

        // check boundary cases, again
        if (t0 === undefined) {
          this._cachedIndex = 0;
          return this.copySampleValue_(0);
        }

        if (t1 === undefined) {
          i1 = pp.length;
          this._cachedIndex = i1;
          return this.copySampleValue_(i1 - 1);
        }
      } // seek

      this._cachedIndex = i1;

      this.intervalChanged_(i1, t0, t1);
    } // validate_interval

    return this.interpolate_(i1, t0, t, t1);
  }

  getSettings_(): any {
    return this.settings || this.DefaultSettings_;
  }

  copySampleValue_(index: number): AnimationBuffer {
    // copies a sample value to the result buffer
    const result = this.resultBuffer,
      values = this.sampleValues,
      stride = this.valueSize,
      offset = index * stride;

    for (let i = 0; i !== stride; ++i) {
      result[i] = values[offset + i];
    }

    return result;
  }

  interpolate_(..._args: number[] /* i1, t0, t, t1 */): AnimationBuffer {
    throw new Error("THREE.Interpolant: Call to abstract method.");
    // implementations shall return this.resultBuffer
  }

  intervalChanged_(..._args: number[] /* i1, t0, t1 */): void {
    // empty
  }
}

/** A cubic Bezier through the track's tangents (`settings.inTangents` / `outTangents`); linear without them. */
export class BezierInterpolant extends Interpolant {
  declare inTangents: AnimationBuffer | undefined;
  declare outTangents: AnimationBuffer | undefined;

  override interpolate_(i1: number, t0: number, t: number, t1: number): AnimationBuffer {
    const result = this.resultBuffer;
    const values = this.sampleValues;
    const stride = this.valueSize;

    const offset1 = i1 * stride;
    const offset0 = offset1 - stride;

    const inTangents = this.inTangents;
    const outTangents = this.outTangents;

    // If no tangent data, fall back to linear interpolation
    if (!inTangents || !outTangents) {
      const weight1 = (t - t0) / (t1 - t0);
      const weight0 = 1 - weight1;

      for (let i = 0; i !== stride; ++i) {
        result[i] = values[offset0 + i] * weight0 + values[offset1 + i] * weight1;
      }

      return result;
    }

    const tangentStride = stride * 2;
    const i0 = i1 - 1;

    for (let i = 0; i !== stride; ++i) {
      const v0 = values[offset0 + i];
      const v1 = values[offset1 + i];

      // outTangent of previous keyframe (C0)
      const outTangentOffset = i0 * tangentStride + i * 2;
      const c0x = outTangents[outTangentOffset];
      const c0y = outTangents[outTangentOffset + 1];

      // inTangent of current keyframe (C1)
      const inTangentOffset = i1 * tangentStride + i * 2;
      const c1x = inTangents[inTangentOffset];
      const c1y = inTangents[inTangentOffset + 1];

      // Find the curve parameter s where the Bezier X(s) matches t, then evaluate Y(s)
      const s = solveBezierParameter(t, t0, c0x, c1x, t1);

      result[i] = cubicBezier(s, v0, c0y, c1y, v1);
    }

    return result;
  }
}

function cubicBezier(s: number, p0: number, p1: number, p2: number, p3: number): number {
  const k = 1 - s;
  return k * k * k * p0 + 3 * k * k * s * p1 + 3 * k * s * s * p2 + s * s * s * p3;
}

function cubicBezierSlope(s: number, p0: number, p1: number, p2: number, p3: number): number {
  const k = 1 - s;
  return 3 * k * k * (p1 - p0) + 6 * k * s * (p2 - p1) + 3 * s * s * (p3 - p2);
}

// Solves cubicBezier( s, x0, x1, x2, x3 ) = x for s in [0,1] using Newton-Raphson
function solveBezierParameter(x: number, x0: number, x1: number, x2: number, x3: number): number {
  let s = (x - x0) / (x3 - x0);

  for (let i = 0; i < 8; i++) {
    const error = cubicBezier(s, x0, x1, x2, x3) - x;
    if (Math.abs(error) < 1e-10) break;

    const slope = cubicBezierSlope(s, x0, x1, x2, x3);
    if (Math.abs(slope) < 1e-10) break;

    s = Math.max(0, Math.min(1, s - error / slope));
  }

  return s;
}

/** A cubic through four keyframes (Catmull-Rom like), with a choice of ending at either end of the track. */
export class CubicInterpolant extends Interpolant {
  declare _weightPrev: number;
  declare _offsetPrev: number;
  declare _weightNext: number;
  declare _offsetNext: number;

  constructor(parameterPositions: AnimationBuffer, sampleValues: AnimationBuffer, sampleSize: number, resultBuffer?: AnimationBuffer | null) {
    super(parameterPositions, sampleValues, sampleSize, resultBuffer);

    this._weightPrev = -0;
    this._offsetPrev = -0;
    this._weightNext = -0;
    this._offsetNext = -0;

    this.DefaultSettings_ = {
      endingStart: ZeroCurvatureEnding,
      endingEnd: ZeroCurvatureEnding,
    };
  }

  override intervalChanged_(i1: number, t0: number, t1: number): void {
    const pp = this.parameterPositions;
    let iPrev = i1 - 2,
      iNext = i1 + 1,
      tPrev = pp[iPrev],
      tNext = pp[iNext];

    if (tPrev === undefined) {
      switch (this.getSettings_().endingStart) {
        case ZeroSlopeEnding:
          // f'(t0) = 0
          iPrev = i1;
          tPrev = 2 * t0 - t1;
          break;

        case WrapAroundEnding:
          // use the other end of the curve
          iPrev = pp.length - 2;
          tPrev = t0 + pp[iPrev] - pp[iPrev + 1];
          break;

        default:
          // ZeroCurvatureEnding
          // f''(t0) = 0 a.k.a. Natural Spline
          iPrev = i1;
          tPrev = t1;
      }
    }

    if (tNext === undefined) {
      switch (this.getSettings_().endingEnd) {
        case ZeroSlopeEnding:
          // f'(tN) = 0
          iNext = i1;
          tNext = 2 * t1 - t0;
          break;

        case WrapAroundEnding:
          // use the other end of the curve
          iNext = 1;
          tNext = t1 + pp[1] - pp[0];
          break;

        default:
          // ZeroCurvatureEnding
          // f''(tN) = 0, a.k.a. Natural Spline
          iNext = i1 - 1;
          tNext = t0;
      }
    }

    const halfDt = (t1 - t0) * 0.5,
      stride = this.valueSize;

    this._weightPrev = halfDt / (t0 - tPrev);
    this._weightNext = halfDt / (tNext - t1);
    this._offsetPrev = iPrev * stride;
    this._offsetNext = iNext * stride;
  }

  override interpolate_(i1: number, t0: number, t: number, t1: number): AnimationBuffer {
    const result = this.resultBuffer,
      values = this.sampleValues,
      stride = this.valueSize,
      o1 = i1 * stride,
      o0 = o1 - stride,
      oP = this._offsetPrev,
      oN = this._offsetNext,
      wP = this._weightPrev,
      wN = this._weightNext,
      p = (t - t0) / (t1 - t0),
      pp = p * p,
      ppp = pp * p;

    // evaluate polynomials
    const sP = -wP * ppp + 2 * wP * pp - wP * p;
    const s0 = (1 + wP) * ppp + (-1.5 - 2 * wP) * pp + (-0.5 + wP) * p + 1;
    const s1 = (-1 - wN) * ppp + (1.5 + wN) * pp + 0.5 * p;
    const sN = wN * ppp - wN * pp;

    // combine data linearly
    for (let i = 0; i !== stride; ++i) {
      result[i] = sP * values[oP + i] + s0 * values[o0 + i] + s1 * values[o1 + i] + sN * values[oN + i];
    }

    return result;
  }
}

/** The keyframe before the time, held. */
export class DiscreteInterpolant extends Interpolant {
  constructor(parameterPositions: AnimationBuffer, sampleValues: AnimationBuffer, sampleSize: number, resultBuffer?: AnimationBuffer | null) {
    super(parameterPositions, sampleValues, sampleSize, resultBuffer);
  }

  override interpolate_(i1: number /*, t0, t, t1 */): AnimationBuffer {
    return this.copySampleValue_(i1 - 1);
  }
}

/** Linear between the two keyframes around the time. */
export class LinearInterpolant extends Interpolant {
  constructor(parameterPositions: AnimationBuffer, sampleValues: AnimationBuffer, sampleSize: number, resultBuffer?: AnimationBuffer | null) {
    super(parameterPositions, sampleValues, sampleSize, resultBuffer);
  }

  override interpolate_(i1: number, t0: number, t: number, t1: number): AnimationBuffer {
    const result = this.resultBuffer,
      values = this.sampleValues,
      stride = this.valueSize,
      offset1 = i1 * stride,
      offset0 = offset1 - stride,
      weight1 = (t - t0) / (t1 - t0),
      weight0 = 1 - weight1;

    for (let i = 0; i !== stride; ++i) {
      result[i] = values[offset0 + i] * weight0 + values[offset1 + i] * weight1;
    }

    return result;
  }
}

/** Spherical linear between the two quaternion keyframes around the time. */
export class QuaternionLinearInterpolant extends Interpolant {
  constructor(parameterPositions: AnimationBuffer, sampleValues: AnimationBuffer, sampleSize: number, resultBuffer?: AnimationBuffer | null) {
    super(parameterPositions, sampleValues, sampleSize, resultBuffer);
  }

  override interpolate_(i1: number, t0: number, t: number, t1: number): AnimationBuffer {
    const result = this.resultBuffer,
      values = this.sampleValues,
      stride = this.valueSize,
      alpha = (t - t0) / (t1 - t0);

    let offset = i1 * stride;

    for (let end = offset + stride; offset !== end; offset += 4) {
      Quaternion.slerpFlat(result, 0, values, offset - stride, values, offset, alpha);
    }

    return result;
  }
}

function convertArray(array: any, type: any): any {
  if (!array || array.constructor === type) return array;

  if (typeof type.BYTES_PER_ELEMENT === "number") {
    return new type(array); // create typed array
  }

  return Array.prototype.slice.call(array); // create Array
}

function hasTangents(settings: any): boolean {
  return settings !== undefined && settings.inTangents !== undefined && settings.outTangents !== undefined;
}

function getKeyframeOrder(times: ArrayLike<number>): number[] {
  function compareTime(i: number, j: number): number {
    return times[i] - times[j];
  }

  const n = times.length;
  const result = new Array(n);
  for (let i = 0; i !== n; ++i) result[i] = i;

  result.sort(compareTime);

  return result;
}

function sortedArray(values: any, stride: number, order: ArrayLike<number>): any {
  const nValues = values.length;
  const result = new values.constructor(nValues);

  for (let i = 0, dstOffset = 0; dstOffset !== nValues; ++i) {
    const srcOffset = order[i] * stride;

    for (let j = 0; j !== stride; ++j) {
      result[dstOffset++] = values[srcOffset + j];
    }
  }

  return result;
}

function flattenJSON(jsonKeys: any[], times: any[], values: any[], valuePropertyName: string): void {
  let i = 1,
    key = jsonKeys[0];

  while (key !== undefined && key[valuePropertyName] === undefined) {
    key = jsonKeys[i++];
  }

  if (key === undefined) return; // no data

  let value = key[valuePropertyName];
  if (value === undefined) return; // no data

  if (Array.isArray(value)) {
    do {
      value = key[valuePropertyName];

      if (value !== undefined) {
        times.push(key.time);
        values.push(...value); // push all elements
      }

      key = jsonKeys[i++];
    } while (key !== undefined);
  } else if (value.toArray !== undefined) {
    // ...assume THREE.Math-ish

    do {
      value = key[valuePropertyName];

      if (value !== undefined) {
        times.push(key.time);
        value.toArray(values, values.length);
      }

      key = jsonKeys[i++];
    } while (key !== undefined);
  } else {
    // otherwise push as-is

    do {
      value = key[valuePropertyName];

      if (value !== undefined) {
        times.push(key.time);
        values.push(value);
      }

      key = jsonKeys[i++];
    } while (key !== undefined);
  }
}

function subclip(sourceClip: AnimationClip, name: string, startFrame: number, endFrame: number, fps = 30): AnimationClip {
  const clip = sourceClip.clone();

  clip.name = name;

  const tracks: KeyframeTrack[] = [];

  for (let i = 0; i < clip.tracks.length; ++i) {
    const track = clip.tracks[i];
    const valueSize = track.getValueSize();

    const times: any[] = [];
    const values: any[] = [];

    for (let j = 0; j < track.times.length; ++j) {
      const frame = track.times[j] * fps;

      if (frame < startFrame || frame >= endFrame) continue;

      times.push(track.times[j]);

      for (let k = 0; k < valueSize; ++k) {
        values.push(track.values[j * valueSize + k]);
      }
    }

    if (times.length === 0) continue;

    track.times = convertArray(times, track.times.constructor);
    track.values = convertArray(values, track.values.constructor);

    tracks.push(track);
  }

  clip.tracks = tracks;

  // find minimum .times value across all tracks in the trimmed clip

  let minStartTime = Infinity;

  for (let i = 0; i < clip.tracks.length; ++i) {
    if (minStartTime > clip.tracks[i].times[0]) {
      minStartTime = clip.tracks[i].times[0];
    }
  }

  // shift all tracks such that clip begins at t=0

  for (let i = 0; i < clip.tracks.length; ++i) {
    clip.tracks[i].shift(-1 * minStartTime);
  }

  clip.resetDuration();

  return clip;
}

function makeClipAdditive(targetClip: AnimationClip, referenceFrame = 0, referenceClip: AnimationClip = targetClip, fps = 30): AnimationClip {
  if (fps <= 0) fps = 30;

  const numTracks = referenceClip.tracks.length;
  const referenceTime = referenceFrame / fps;

  // Make each track's values relative to the values at the reference frame
  for (let i = 0; i < numTracks; ++i) {
    const referenceTrack = referenceClip.tracks[i];
    const referenceTrackType = referenceTrack.ValueTypeName;

    // Skip this track if it's non-numeric
    if (referenceTrackType === "bool" || referenceTrackType === "string") continue;

    // Find the track in the target clip whose name and type matches the reference track
    const targetTrack = targetClip.tracks.find(function (track) {
      return track.name === referenceTrack.name && track.ValueTypeName === referenceTrackType;
    });

    if (targetTrack === undefined) continue;

    let referenceOffset = 0;
    const referenceValueSize = referenceTrack.getValueSize();

    if ((referenceTrack.createInterpolant as any).isInterpolantFactoryMethodGLTFCubicSpline) {
      referenceOffset = referenceValueSize / 3;
    }

    let targetOffset = 0;
    const targetValueSize = targetTrack.getValueSize();

    if ((targetTrack.createInterpolant as any).isInterpolantFactoryMethodGLTFCubicSpline) {
      // Cubic spline tracks store an in-tangent, the value and an out-tangent per keyframe.
      // Subtracting a constant does not change the tangents of numeric tracks, but removing
      // a rotation from quaternion tracks has to rotate the tangents as well.
      targetOffset = targetValueSize / 3;
    }

    const lastIndex = referenceTrack.times.length - 1;
    let referenceValue;

    // Find the value to subtract out of the track
    if (referenceTime <= referenceTrack.times[0]) {
      // Reference frame is earlier than the first keyframe, so just use the first keyframe
      const startIndex = referenceOffset;
      const endIndex = referenceValueSize - referenceOffset;
      referenceValue = referenceTrack.values.slice(startIndex, endIndex);
    } else if (referenceTime >= referenceTrack.times[lastIndex]) {
      // Reference frame is after the last keyframe, so just use the last keyframe
      const startIndex = lastIndex * referenceValueSize + referenceOffset;
      const endIndex = startIndex + referenceValueSize - referenceOffset;
      referenceValue = referenceTrack.values.slice(startIndex, endIndex);
    } else {
      // Interpolate to the reference value
      const interpolant = referenceTrack.createInterpolant();
      interpolant.evaluate(referenceTime);
      referenceValue = interpolant.resultBuffer.slice();
    }

    // Conjugate the quaternion
    if (referenceTrackType === "quaternion") {
      normalizeAndConjugateFlat(referenceValue);
    }

    // Subtract the reference value from all of the track values

    const numTimes = targetTrack.times.length;
    for (let j = 0; j < numTimes; ++j) {
      if (referenceTrackType === "quaternion") {
        // Multiply the conjugate for quaternion track types
        for (let k = 0; k < targetValueSize; k += 4) {
          const offset = j * targetValueSize + k;
          Quaternion.multiplyQuaternionsFlat(targetTrack.values, offset, referenceValue, 0, targetTrack.values, offset);
        }
      } else {
        const valueStart = j * targetValueSize + targetOffset;
        const valueEnd = targetValueSize - targetOffset * 2;

        // Subtract each value for all other numeric track types
        for (let k = 0; k < valueEnd; ++k) {
          targetTrack.values[valueStart + k] -= referenceValue[k];
        }
      }
    }
  }

  targetClip.blendMode = AdditiveAnimationBlendMode;

  return targetClip;
}

// three: `new Quaternion().fromArray( v ).normalize().conjugate().toArray( v )`, in three's own arithmetic (this
// package's `Quaternion.normalize` divides by a `Math.hypot`, which need not round as three's does).
function normalizeAndConjugateFlat(v: AnimationBuffer): void {
  let x = v[0],
    y = v[1],
    z = v[2],
    w = v[3];
  let l = Math.sqrt(x * x + y * y + z * z + w * w);

  if (l === 0) {
    x = 0;
    y = 0;
    z = 0;
    w = 1;
  } else {
    l = 1 / l;

    x = x * l;
    y = y * l;
    z = z * l;
    w = w * l;
  }

  x *= -1;
  y *= -1;
  z *= -1;

  v[0] = x;
  v[1] = y;
  v[2] = z;
  v[3] = w;
}

/** Helpers for keyframe arrays and clips. */
export class AnimationUtils {
  static convertArray(array: any, type: any): any {
    return convertArray(array, type);
  }

  static isTypedArray(object: any): boolean {
    return isTypedArray(object);
  }

  static hasTangents(settings: any): boolean {
    return hasTangents(settings);
  }

  static getKeyframeOrder(times: ArrayLike<number>): number[] {
    return getKeyframeOrder(times);
  }

  static sortedArray(values: any, stride: number, order: ArrayLike<number>): any {
    return sortedArray(values, stride, order);
  }

  static flattenJSON(jsonKeys: any[], times: any[], values: any[], valuePropertyName: string): void {
    flattenJSON(jsonKeys, times, values, valuePropertyName);
  }

  static subclip(sourceClip: AnimationClip, name: string, startFrame: number, endFrame: number, fps = 30): AnimationClip {
    return subclip(sourceClip, name, startFrame, endFrame, fps);
  }

  static makeClipAdditive(targetClip: AnimationClip, referenceFrame = 0, referenceClip: AnimationClip = targetClip, fps = 30): AnimationClip {
    return makeClipAdditive(targetClip, referenceFrame, referenceClip, fps);
  }
}

/** A timed sequence of keyframes of one property (`name` is the path `PropertyBinding` binds). */
export class KeyframeTrack {
  declare name: string;
  declare times: AnimationBuffer;
  declare values: AnimationBuffer;
  /** Set by `setInterpolation` to one of the factory methods below. */
  declare createInterpolant: (result?: AnimationBuffer | null) => Interpolant;
  declare settings: KeyframeTrackSettings | undefined;
  declare ValueTypeName: string;
  declare TimeBufferType: any;
  declare ValueBufferType: any;
  declare DefaultInterpolation: InterpolationModes;

  constructor(name: string, times: ArrayLike<number>, values: ArrayLike<any>, interpolation?: InterpolationModes) {
    if (name === undefined) throw new Error("THREE.KeyframeTrack: track name is undefined");
    if (times === undefined || times.length === 0) throw new Error("THREE.KeyframeTrack: no keyframes in track named " + name);

    this.name = name;

    this.times = convertArray(times, this.TimeBufferType);
    this.values = convertArray(values, this.ValueBufferType);

    this.setInterpolation(interpolation || this.DefaultInterpolation);
  }

  static toJSON(track: KeyframeTrack): any {
    const trackType = track.constructor as any;

    let json;

    // derived classes can define a static toJSON method
    if (trackType.toJSON !== this.toJSON) {
      json = trackType.toJSON(track);
    } else {
      // by default, we assume the data can be serialized as-is
      json = {
        name: track.name,
        times: convertArray(track.times, Array),
        values: convertArray(track.values, Array),
      } as any;

      const interpolation = track.getInterpolation();

      if (interpolation !== track.DefaultInterpolation) {
        json.interpolation = interpolation;
      }

      if (hasTangents(track.settings)) {
        json.settings = {
          inTangents: convertArray(track.settings!.inTangents, Array),
          outTangents: convertArray(track.settings!.outTangents, Array),
        };
      }
    }

    json.type = track.ValueTypeName; // mandatory

    return json;
  }

  InterpolantFactoryMethodDiscrete(result?: AnimationBuffer | null): Interpolant {
    return new DiscreteInterpolant(this.times, this.values, this.getValueSize(), result);
  }

  InterpolantFactoryMethodLinear(result?: AnimationBuffer | null): Interpolant {
    return new LinearInterpolant(this.times, this.values, this.getValueSize(), result);
  }

  InterpolantFactoryMethodSmooth(result?: AnimationBuffer | null): Interpolant {
    return new CubicInterpolant(this.times, this.values, this.getValueSize(), result);
  }

  InterpolantFactoryMethodBezier(result?: AnimationBuffer | null): Interpolant {
    const interpolant = new BezierInterpolant(this.times, this.values, this.getValueSize(), result);

    if (this.settings) {
      interpolant.inTangents = this.settings.inTangents;
      interpolant.outTangents = this.settings.outTangents;
    }

    return interpolant;
  }

  setInterpolation(interpolation: InterpolationModes): this {
    let factoryMethod;

    switch (interpolation) {
      case InterpolateDiscrete:
        factoryMethod = this.InterpolantFactoryMethodDiscrete;
        break;

      case InterpolateLinear:
        factoryMethod = this.InterpolantFactoryMethodLinear;
        break;

      case InterpolateSmooth:
        factoryMethod = this.InterpolantFactoryMethodSmooth;
        break;

      case InterpolateBezier:
        factoryMethod = this.InterpolantFactoryMethodBezier;
        break;
    }

    if (factoryMethod === undefined) {
      const message = "unsupported interpolation for " + this.ValueTypeName + " keyframe track named " + this.name;

      if (this.createInterpolant === undefined) {
        // fall back to default, unless the default itself is messed up
        if (interpolation !== this.DefaultInterpolation) {
          this.setInterpolation(this.DefaultInterpolation);
        } else {
          throw new Error(message); // fatal, in this case
        }
      }

      warn("KeyframeTrack:", message);
      return this;
    }

    this.createInterpolant = factoryMethod;

    return this;
  }

  getInterpolation(): InterpolationModes | undefined {
    switch (this.createInterpolant) {
      case this.InterpolantFactoryMethodDiscrete:
        return InterpolateDiscrete;

      case this.InterpolantFactoryMethodLinear:
        return InterpolateLinear;

      case this.InterpolantFactoryMethodSmooth:
        return InterpolateSmooth;

      case this.InterpolantFactoryMethodBezier:
        return InterpolateBezier;
    }
  }

  getValueSize(): number {
    return this.values.length / this.times.length;
  }

  shift(timeOffset: number): this {
    if (timeOffset !== 0.0) {
      const times = this.times;

      for (let i = 0, n = times.length; i !== n; ++i) {
        times[i] += timeOffset;
      }

      if (hasTangents(this.settings)) {
        shiftTangentTimes(this.settings!.inTangents!, timeOffset);
        shiftTangentTimes(this.settings!.outTangents!, timeOffset);
      }
    }

    return this;
  }

  scale(timeScale: number): this {
    if (timeScale !== 1.0) {
      const times = this.times;

      for (let i = 0, n = times.length; i !== n; ++i) {
        times[i] *= timeScale;
      }

      if (hasTangents(this.settings)) {
        scaleTangentTimes(this.settings!.inTangents!, timeScale);
        scaleTangentTimes(this.settings!.outTangents!, timeScale);
      }
    }

    return this;
  }

  trim(startTime: number, endTime: number): this {
    const times = this.times,
      nKeys = times.length;

    let from = 0,
      to = nKeys - 1;

    while (from !== nKeys && times[from] < startTime) {
      ++from;
    }

    while (to !== -1 && times[to] > endTime) {
      --to;
    }

    ++to; // inclusive -> exclusive bound

    if (from !== 0 || to !== nKeys) {
      // empty tracks are forbidden, so keep at least one keyframe
      if (from >= to) {
        to = Math.max(to, 1);
        from = to - 1;
      }

      const stride = this.getValueSize();
      this.times = times.slice(from, to);
      this.values = this.values.slice(from * stride, to * stride);
    }

    return this;
  }

  validate(): boolean {
    let valid = true;

    const valueSize = this.getValueSize();
    if (valueSize - Math.floor(valueSize) !== 0) {
      error("KeyframeTrack: Invalid value size in track.", this);
      valid = false;
    }

    const times = this.times,
      values = this.values,
      nKeys = times.length;

    if (nKeys === 0) {
      error("KeyframeTrack: Track is empty.", this);
      valid = false;
    }

    let prevTime = null;

    for (let i = 0; i !== nKeys; i++) {
      const currTime = times[i];

      if (typeof currTime === "number" && isNaN(currTime)) {
        error("KeyframeTrack: Time is not a valid number.", this, i, currTime);
        valid = false;
        break;
      }

      if (prevTime !== null && prevTime > currTime) {
        error("KeyframeTrack: Out of order keys.", this, i, currTime, prevTime);
        valid = false;
        break;
      }

      prevTime = currTime;
    }

    if (values !== undefined) {
      if (isTypedArray(values)) {
        for (let i = 0, n = values.length; i !== n; ++i) {
          const value = values[i];

          if (isNaN(value)) {
            error("KeyframeTrack: Value is not a valid number.", this, i, value);
            valid = false;
            break;
          }
        }
      }
    }

    return valid;
  }

  // removes equivalent sequential keys as common in morph target sequences
  // (0,0,0,0,1,1,1,0,0,0,0,0,0,0) --> (0,0,1,1,0,0)
  optimize(): this {
    // times or values may be shared with other tracks, so overwriting is unsafe
    const times = this.times.slice(),
      values = this.values.slice(),
      stride = this.getValueSize(),
      smoothInterpolation = this.getInterpolation() === InterpolateSmooth,
      lastIndex = times.length - 1;

    let writeIndex = 1;

    for (let i = 1; i < lastIndex; ++i) {
      let keep = false;

      const time = times[i];
      const timeNext = times[i + 1];

      // remove adjacent keyframes scheduled at the same time

      if (time !== timeNext && (i !== 1 || time !== times[0])) {
        if (!smoothInterpolation) {
          // remove unnecessary keyframes same as their neighbors

          const offset = i * stride,
            offsetP = offset - stride,
            offsetN = offset + stride;

          for (let j = 0; j !== stride; ++j) {
            const value = values[offset + j];

            if (value !== values[offsetP + j] || value !== values[offsetN + j]) {
              keep = true;
              break;
            }
          }
        } else {
          keep = true;
        }
      }

      // in-place compaction

      if (keep) {
        if (i !== writeIndex) {
          times[writeIndex] = times[i];

          const readOffset = i * stride,
            writeOffset = writeIndex * stride;

          for (let j = 0; j !== stride; ++j) {
            values[writeOffset + j] = values[readOffset + j];
          }
        }

        ++writeIndex;
      }
    }

    // flush last keyframe (compaction looks ahead)

    if (lastIndex > 0) {
      times[writeIndex] = times[lastIndex];

      for (let readOffset = lastIndex * stride, writeOffset = writeIndex * stride, j = 0; j !== stride; ++j) {
        values[writeOffset + j] = values[readOffset + j];
      }

      ++writeIndex;
    }

    if (writeIndex !== times.length) {
      this.times = times.slice(0, writeIndex);
      this.values = values.slice(0, writeIndex * stride);
    } else {
      this.times = times;
      this.values = values;
    }

    return this;
  }

  clone(): this {
    const times = this.times.slice();
    const values = this.values.slice();

    const TypedKeyframeTrack = this.constructor as any;
    const track = new TypedKeyframeTrack(this.name, times, values);

    // Interpolant argument to constructor is not saved, so copy the factory method directly.
    track.createInterpolant = this.createInterpolant;

    if (hasTangents(this.settings)) {
      track.settings = {
        inTangents: this.settings!.inTangents!.slice(),
        outTangents: this.settings!.outTangents!.slice(),
      };
    }

    return track;
  }
}

function shiftTangentTimes(tangents: AnimationBuffer, timeOffset: number): void {
  // tangents are [ time, value ] pairs, so only every second entry is a time
  for (let i = 0, n = tangents.length; i !== n; i += 2) {
    tangents[i] += timeOffset;
  }
}

function scaleTangentTimes(tangents: AnimationBuffer, timeScale: number): void {
  // tangents are [ time, value ] pairs, so only every second entry is a time
  for (let i = 0, n = tangents.length; i !== n; i += 2) {
    tangents[i] *= timeScale;
  }
}

KeyframeTrack.prototype.ValueTypeName = "";
KeyframeTrack.prototype.TimeBufferType = Float32Array;
KeyframeTrack.prototype.ValueBufferType = Float32Array;
KeyframeTrack.prototype.DefaultInterpolation = InterpolateLinear;

/** A track of boolean keyframes (discrete only). */
export class BooleanKeyframeTrack extends KeyframeTrack {
  constructor(name: string, times: ArrayLike<number>, values: ArrayLike<any>) {
    super(name, times, values);
  }
}

BooleanKeyframeTrack.prototype.ValueTypeName = "bool";
BooleanKeyframeTrack.prototype.ValueBufferType = Array;
BooleanKeyframeTrack.prototype.DefaultInterpolation = InterpolateDiscrete;
(BooleanKeyframeTrack.prototype as any).InterpolantFactoryMethodLinear = undefined;
(BooleanKeyframeTrack.prototype as any).InterpolantFactoryMethodSmooth = undefined;

/** A track of color keyframes (r, g, b). */
export class ColorKeyframeTrack extends KeyframeTrack {
  constructor(name: string, times: ArrayLike<number>, values: ArrayLike<number>, interpolation?: InterpolationModes) {
    super(name, times, values, interpolation);
  }
}

ColorKeyframeTrack.prototype.ValueTypeName = "color";

/** A track of numeric keyframes. */
export class NumberKeyframeTrack extends KeyframeTrack {
  constructor(name: string, times: ArrayLike<number>, values: ArrayLike<number>, interpolation?: InterpolationModes) {
    super(name, times, values, interpolation);
  }
}

NumberKeyframeTrack.prototype.ValueTypeName = "number";

/** A track of quaternion keyframes (linear is spherical; no smooth interpolation). */
export class QuaternionKeyframeTrack extends KeyframeTrack {
  constructor(name: string, times: ArrayLike<number>, values: ArrayLike<number>, interpolation?: InterpolationModes) {
    super(name, times, values, interpolation);
  }

  override InterpolantFactoryMethodLinear(result?: AnimationBuffer | null): Interpolant {
    return new QuaternionLinearInterpolant(this.times, this.values, this.getValueSize(), result);
  }
}

QuaternionKeyframeTrack.prototype.ValueTypeName = "quaternion";
(QuaternionKeyframeTrack.prototype as any).InterpolantFactoryMethodSmooth = undefined;

/** A track of string keyframes (discrete only). */
export class StringKeyframeTrack extends KeyframeTrack {
  constructor(name: string, times: ArrayLike<number>, values: ArrayLike<any>) {
    super(name, times, values);
  }
}

StringKeyframeTrack.prototype.ValueTypeName = "string";
StringKeyframeTrack.prototype.ValueBufferType = Array;
StringKeyframeTrack.prototype.DefaultInterpolation = InterpolateDiscrete;
(StringKeyframeTrack.prototype as any).InterpolantFactoryMethodLinear = undefined;
(StringKeyframeTrack.prototype as any).InterpolantFactoryMethodSmooth = undefined;

/** A track of vector keyframes. */
export class VectorKeyframeTrack extends KeyframeTrack {
  constructor(name: string, times: ArrayLike<number>, values: ArrayLike<number>, interpolation?: InterpolationModes) {
    super(name, times, values, interpolation);
  }
}

VectorKeyframeTrack.prototype.ValueTypeName = "vector";

/** A reusable set of keyframe tracks: an animation. */
export class AnimationClip {
  declare name: string;
  declare tracks: KeyframeTrack[];
  declare duration: number;
  declare blendMode: AnimationBlendMode;
  declare uuid: string;
  declare userData: Record<string, any>;

  constructor(name = "", duration = -1, tracks: KeyframeTrack[] = [], blendMode: AnimationBlendMode = NormalAnimationBlendMode) {
    this.name = name;
    this.tracks = tracks;
    this.duration = duration;
    this.blendMode = blendMode;
    this.uuid = MathUtils.generateUUID();
    this.userData = {};

    // this means it should figure out its duration by scanning the tracks
    if (this.duration < 0) {
      this.resetDuration();
    }
  }

  static parse(json: any): AnimationClip {
    const tracks: KeyframeTrack[] = [],
      jsonTracks = json.tracks,
      frameTime = 1.0 / (json.fps || 1.0);

    for (let i = 0, n = jsonTracks.length; i !== n; ++i) {
      tracks.push(parseKeyframeTrack(jsonTracks[i]).scale(frameTime));
    }

    const clip = new this(json.name, json.duration, tracks, json.blendMode);
    clip.uuid = json.uuid;

    clip.userData = JSON.parse(json.userData || "{}");

    return clip;
  }

  static toJSON(clip: AnimationClip): any {
    const tracks: any[] = [],
      clipTracks = clip.tracks;

    const json = {
      name: clip.name,
      duration: clip.duration,
      tracks: tracks,
      uuid: clip.uuid,
      blendMode: clip.blendMode,
      userData: JSON.stringify(clip.userData),
    };

    for (let i = 0, n = clipTracks.length; i !== n; ++i) {
      tracks.push(KeyframeTrack.toJSON(clipTracks[i]));
    }

    return json;
  }

  static CreateFromMorphTargetSequence(name: string, morphTargetSequence: Array<{ name: string }>, fps: number, noLoop?: boolean): AnimationClip {
    const numMorphTargets = morphTargetSequence.length;
    const tracks: KeyframeTrack[] = [];

    for (let i = 0; i < numMorphTargets; i++) {
      let times: number[] = [];
      let values: number[] = [];

      times.push((i + numMorphTargets - 1) % numMorphTargets, i, (i + 1) % numMorphTargets);

      values.push(0, 1, 0);

      const order = getKeyframeOrder(times);
      times = sortedArray(times, 1, order);
      values = sortedArray(values, 1, order);

      // if there is a key at the first frame, duplicate it as the
      // last frame as well for perfect loop.
      if (!noLoop && times[0] === 0) {
        times.push(numMorphTargets);
        values.push(values[0]);
      }

      tracks.push(new NumberKeyframeTrack(".morphTargetInfluences[" + morphTargetSequence[i].name + "]", times, values).scale(1.0 / fps));
    }

    return new this(name, -1, tracks);
  }

  static findByName(objectOrClipArray: any, name: string): AnimationClip | null {
    let clipArray = objectOrClipArray;

    if (!Array.isArray(objectOrClipArray)) {
      const o = objectOrClipArray;
      clipArray = (o.geometry && o.geometry.animations) || o.animations;
    }

    for (let i = 0; i < clipArray.length; i++) {
      if (clipArray[i].name === name) {
        return clipArray[i];
      }
    }

    return null;
  }

  static CreateClipsFromMorphTargetSequences(morphTargets: Array<{ name: string }>, fps: number, noLoop?: boolean): AnimationClip[] {
    const animationToMorphTargets: Record<string, Array<{ name: string }>> = {};

    // tested with https://regex101.com/ on trick sequences
    // such flamingo_flyA_003, flamingo_run1_003, crdeath0059
    const pattern = /^([\w-]*?)([\d]+)$/;

    // sort morph target names into animation groups based
    // patterns like Walk_001, Walk_002, Run_001, Run_002
    for (let i = 0, il = morphTargets.length; i < il; i++) {
      const morphTarget = morphTargets[i];
      const parts = morphTarget.name.match(pattern);

      if (parts && parts.length > 1) {
        const name = parts[1];

        let animationMorphTargets = animationToMorphTargets[name];

        if (!animationMorphTargets) {
          animationToMorphTargets[name] = animationMorphTargets = [];
        }

        animationMorphTargets.push(morphTarget);
      }
    }

    const clips: AnimationClip[] = [];

    for (const name in animationToMorphTargets) {
      clips.push(this.CreateFromMorphTargetSequence(name, animationToMorphTargets[name], fps, noLoop));
    }

    return clips;
  }

  resetDuration(): this {
    const tracks = this.tracks;
    let duration = 0;

    for (let i = 0, n = tracks.length; i !== n; ++i) {
      const track = this.tracks[i];

      duration = Math.max(duration, track.times[track.times.length - 1]);
    }

    this.duration = duration;

    return this;
  }

  trim(): this {
    for (let i = 0; i < this.tracks.length; i++) {
      this.tracks[i].trim(0, this.duration);
    }

    return this;
  }

  validate(): boolean {
    let valid = true;

    for (let i = 0; i < this.tracks.length; i++) {
      valid = valid && this.tracks[i].validate();
    }

    return valid;
  }

  optimize(): this {
    for (let i = 0; i < this.tracks.length; i++) {
      this.tracks[i].optimize();
    }

    return this;
  }

  clone(): this {
    const tracks: KeyframeTrack[] = [];

    for (let i = 0; i < this.tracks.length; i++) {
      tracks.push(this.tracks[i].clone());
    }

    const clip = new (this.constructor as any)(this.name, this.duration, tracks, this.blendMode);

    clip.userData = JSON.parse(JSON.stringify(this.userData));

    return clip;
  }

  toJSON(): any {
    return (this.constructor as any).toJSON(this);
  }
}

function getTrackTypeForValueTypeName(typeName: string): any {
  switch (typeName.toLowerCase()) {
    case "scalar":
    case "double":
    case "float":
    case "number":
    case "integer":
      return NumberKeyframeTrack;

    case "vector":
    case "vector2":
    case "vector3":
    case "vector4":
      return VectorKeyframeTrack;

    case "color":
      return ColorKeyframeTrack;

    case "quaternion":
      return QuaternionKeyframeTrack;

    case "bool":
    case "boolean":
      return BooleanKeyframeTrack;

    case "string":
      return StringKeyframeTrack;
  }

  throw new Error("THREE.KeyframeTrack: Unsupported typeName: " + typeName);
}

function parseKeyframeTrack(json: any): KeyframeTrack {
  if (json.type === undefined) {
    throw new Error("THREE.KeyframeTrack: track type undefined, can not parse");
  }

  const trackType = getTrackTypeForValueTypeName(json.type);

  if (json.times === undefined) {
    const times: any[] = [],
      values: any[] = [];

    flattenJSON(json.keys, times, values, "value");

    json.times = times;
    json.values = values;
  }

  let track;

  // derived classes can define a static parse method
  if (trackType.parse !== undefined) {
    track = trackType.parse(json);
  } else {
    // by default, we assume a constructor compatible with the base
    track = new trackType(json.name, json.times, json.values, json.interpolation);
  }

  if (hasTangents(json.settings)) {
    track.settings = {
      inTangents: convertArray(json.settings.inTangents, Float32Array),
      outTangents: convertArray(json.settings.outTangents, Float32Array),
    };
  }

  return track;
}

// Characters [].:/ are reserved for track binding syntax.
const _RESERVED_CHARS_RE = "\\[\\]\\.:\\/";

// Keys that would resolve into the prototype chain instead of the scene graph.
const _unsafeKeys: unknown[] = ["__proto__", "constructor", "prototype"];

const _reservedRe = new RegExp("[" + _RESERVED_CHARS_RE + "]", "g");

// Attempts to allow node names from any language. ES5's `\w` regexp matches
// only latin characters, and the unicode \p{L} is not yet supported. So
// instead, we exclude reserved characters and match everything else.
const _wordChar = "[^" + _RESERVED_CHARS_RE + "]";
const _wordCharOrDot = "[^" + _RESERVED_CHARS_RE.replace("\\.", "") + "]";

// Parent directories, delimited by '/' or ':'. Currently unused, but must
// be matched to parse the rest of the track name.
const _directoryRe = /((?:WC+[\/:])*)/.source.replace("WC", _wordChar);

// Target node. May contain word characters (a-zA-Z0-9_) and '.' or '-'.
const _nodeRe = /(WCOD+)?/.source.replace("WCOD", _wordCharOrDot);

// Object on target node, and accessor. May not contain reserved
// characters. Accessor may contain any character except closing bracket.
const _objectRe = /(?:\.(WC+)(?:\[(.+)\])?)?/.source.replace("WC", _wordChar);

// Property and accessor. May not contain reserved characters. Accessor may
// contain any non-bracket characters.
const _propertyRe = /\.(WC+)(?:\[(.+)\])?/.source.replace("WC", _wordChar);

const _trackRe = new RegExp("" + "^" + _directoryRe + _nodeRe + _objectRe + _propertyRe + "$");

const _supportedObjectNames = ["material", "materials", "bones", "map"];

/** The bindings of one path on the objects of an AnimationObjectGroup (`PropertyBinding.Composite`). */
class Composite {
  declare _targetGroup: AnimationObjectGroup;
  declare _bindings: PropertyBinding[];

  constructor(targetGroup: AnimationObjectGroup, path: string, optionalParsedPath?: ParsedPath) {
    const parsedPath = optionalParsedPath || PropertyBinding.parseTrackName(path);

    this._targetGroup = targetGroup;
    this._bindings = targetGroup.subscribe_(path, parsedPath);
  }

  getValue(array: AnimationBuffer, offset: number): void {
    this.bind(); // bind all binding

    const firstValidIndex = this._targetGroup.nCachedObjects_,
      binding = this._bindings[firstValidIndex];

    // and only call .getValue on the first
    if (binding !== undefined) binding.getValue(array, offset);
  }

  setValue(array: AnimationBuffer, offset: number): void {
    const bindings = this._bindings;

    for (let i = this._targetGroup.nCachedObjects_, n = bindings.length; i !== n; ++i) {
      bindings[i].setValue(array, offset);
    }
  }

  bind(): void {
    const bindings = this._bindings;

    for (let i = this._targetGroup.nCachedObjects_, n = bindings.length; i !== n; ++i) {
      bindings[i].bind();
    }
  }

  unbind(): void {
    const bindings = this._bindings;

    for (let i = this._targetGroup.nCachedObjects_, n = bindings.length; i !== n; ++i) {
      bindings[i].unbind();
    }
  }
}

// Note: This class uses a State pattern on a per-method basis:
// 'bind' sets 'this.getValue' / 'setValue' and shadows the
// prototype version of these methods with one that represents
// the bound state. When the property is not found, the methods
// become no-ops.
/** A reference to a property of the scene graph by path; reads it into and writes it from a buffer. */
export class PropertyBinding {
  static Composite: typeof Composite;

  declare path: string;
  declare parsedPath: ParsedPath;
  declare node: any;
  declare rootNode: any;
  declare getValue: (buffer: AnimationBuffer, offset: number) => void;
  declare setValue: (buffer: AnimationBuffer, offset: number) => void;
  declare targetObject: any;
  declare resolvedProperty: any;
  declare propertyName: string;
  declare propertyIndex: string | number;
  declare BindingType: { Direct: 0; EntireArray: 1; ArrayElement: 2; HasFromToArray: 3 };
  declare Versioning: { None: 0; NeedsUpdate: 1; MatrixWorldNeedsUpdate: 2 };
  declare GetterByBindingType: Array<(buffer: AnimationBuffer, offset: number) => void>;
  declare SetterByBindingTypeAndVersioning: Array<Array<(buffer: AnimationBuffer, offset: number) => void>>;

  constructor(rootNode: any, path: string, parsedPath?: ParsedPath) {
    this.path = path;
    this.parsedPath = parsedPath || PropertyBinding.parseTrackName(path);

    this.node = PropertyBinding.findNode(rootNode, this.parsedPath.nodeName);

    this.rootNode = rootNode;

    // initial state of these methods that calls 'bind'
    this.getValue = this._getValue_unbound;
    this.setValue = this._setValue_unbound;
  }

  static create(root: any, path: string, parsedPath?: ParsedPath): PropertyBinding | Composite {
    if (!(root && root.isAnimationObjectGroup)) {
      return new PropertyBinding(root, path, parsedPath);
    } else {
      return new PropertyBinding.Composite(root, path, parsedPath);
    }
  }

  static sanitizeNodeName(name: string): string {
    return name.replace(/\s/g, "_").replace(_reservedRe, "");
  }

  static parseTrackName(trackName: string): ParsedPath {
    const matches = _trackRe.exec(trackName);

    if (matches === null) {
      throw new Error("THREE.PropertyBinding: Cannot parse trackName: " + trackName);
    }

    const results: ParsedPath = {
      // directoryName: matches[ 1 ], // (tschw) currently unused
      nodeName: matches[2],
      objectName: matches[3],
      objectIndex: matches[4],
      propertyName: matches[5], // required
      propertyIndex: matches[6],
    };

    const lastDot = results.nodeName && results.nodeName.lastIndexOf(".");

    if (lastDot !== undefined && lastDot !== -1) {
      const objectName = results.nodeName!.substring((lastDot as number) + 1);

      // Object names must be checked against an allowlist. Otherwise, there
      // is no way to parse 'foo.bar.baz': 'baz' must be a property, but
      // 'bar' could be the objectName, or part of a nodeName (which can
      // include '.' characters).
      if (_supportedObjectNames.indexOf(objectName) !== -1) {
        results.nodeName = results.nodeName!.substring(0, lastDot as number);
        results.objectName = objectName;
      }
    }

    if (results.propertyName === null || results.propertyName.length === 0) {
      throw new Error("THREE.PropertyBinding: can not parse propertyName from trackName: " + trackName);
    }

    return results;
  }

  static findNode(root: any, nodeName: string | number | undefined): any {
    if (nodeName === undefined || nodeName === "" || nodeName === "." || nodeName === -1 || nodeName === root.name || nodeName === root.uuid) {
      return root;
    }

    // search into skeleton bones.
    if (root.skeleton) {
      const bone = root.skeleton.getBoneByName(nodeName);

      if (bone !== undefined) {
        return bone;
      }
    }

    // (A root that keeps nodes of its own: a model's, which is posed by its mixers' own sampling from then on.)
    if (typeof root.findAnimationNode === "function") {
      const node = root.findAnimationNode(nodeName);

      if (node) {
        return node;
      }
    }

    // search into node subtree.
    if (root.children) {
      const searchNodeSubtree = function (children: any): any {
        for (let i = 0; i < children.length; i++) {
          const childNode = children[i];

          if (childNode.name === nodeName || childNode.uuid === nodeName) {
            return childNode;
          }

          const result = searchNodeSubtree(childNode.children);

          if (result) return result;
        }

        return null;
      };

      const subTreeNode = searchNodeSubtree(root.children);

      if (subTreeNode) {
        return subTreeNode;
      }
    }

    return null;
  }

  // these are used to "bind" a nonexistent property
  _getValue_unavailable(): void {}
  _setValue_unavailable(): void {}

  // Getters

  _getValue_direct(buffer: AnimationBuffer, offset: number): void {
    buffer[offset] = this.targetObject[this.propertyName];
  }

  _getValue_array(buffer: AnimationBuffer, offset: number): void {
    const source = this.resolvedProperty;

    for (let i = 0, n = source.length; i !== n; ++i) {
      buffer[offset++] = source[i];
    }
  }

  _getValue_arrayElement(buffer: AnimationBuffer, offset: number): void {
    buffer[offset] = this.resolvedProperty[this.propertyIndex];
  }

  _getValue_toArray(buffer: AnimationBuffer, offset: number): void {
    this.resolvedProperty.toArray(buffer, offset);
  }

  // Direct

  _setValue_direct(buffer: AnimationBuffer, offset: number): void {
    this.targetObject[this.propertyName] = buffer[offset];
  }

  _setValue_direct_setNeedsUpdate(buffer: AnimationBuffer, offset: number): void {
    this.targetObject[this.propertyName] = buffer[offset];
    this.targetObject.needsUpdate = true;
  }

  _setValue_direct_setMatrixWorldNeedsUpdate(buffer: AnimationBuffer, offset: number): void {
    this.targetObject[this.propertyName] = buffer[offset];
    this.targetObject.matrixWorldNeedsUpdate = true;
  }

  // EntireArray

  _setValue_array(buffer: AnimationBuffer, offset: number): void {
    const dest = this.resolvedProperty;

    for (let i = 0, n = dest.length; i !== n; ++i) {
      dest[i] = buffer[offset++];
    }
  }

  _setValue_array_setNeedsUpdate(buffer: AnimationBuffer, offset: number): void {
    const dest = this.resolvedProperty;

    for (let i = 0, n = dest.length; i !== n; ++i) {
      dest[i] = buffer[offset++];
    }

    this.targetObject.needsUpdate = true;
  }

  _setValue_array_setMatrixWorldNeedsUpdate(buffer: AnimationBuffer, offset: number): void {
    const dest = this.resolvedProperty;

    for (let i = 0, n = dest.length; i !== n; ++i) {
      dest[i] = buffer[offset++];
    }

    this.targetObject.matrixWorldNeedsUpdate = true;
  }

  // ArrayElement

  _setValue_arrayElement(buffer: AnimationBuffer, offset: number): void {
    this.resolvedProperty[this.propertyIndex] = buffer[offset];
  }

  _setValue_arrayElement_setNeedsUpdate(buffer: AnimationBuffer, offset: number): void {
    this.resolvedProperty[this.propertyIndex] = buffer[offset];
    this.targetObject.needsUpdate = true;
  }

  _setValue_arrayElement_setMatrixWorldNeedsUpdate(buffer: AnimationBuffer, offset: number): void {
    this.resolvedProperty[this.propertyIndex] = buffer[offset];
    this.targetObject.matrixWorldNeedsUpdate = true;
  }

  // HasToFromArray

  _setValue_fromArray(buffer: AnimationBuffer, offset: number): void {
    this.resolvedProperty.fromArray(buffer, offset);
  }

  _setValue_fromArray_setNeedsUpdate(buffer: AnimationBuffer, offset: number): void {
    this.resolvedProperty.fromArray(buffer, offset);
    this.targetObject.needsUpdate = true;
  }

  _setValue_fromArray_setMatrixWorldNeedsUpdate(buffer: AnimationBuffer, offset: number): void {
    this.resolvedProperty.fromArray(buffer, offset);
    this.targetObject.matrixWorldNeedsUpdate = true;
  }

  _getValue_unbound(targetArray: AnimationBuffer, offset: number): void {
    this.bind();
    this.getValue(targetArray, offset);
  }

  _setValue_unbound(sourceArray: AnimationBuffer, offset: number): void {
    this.bind();
    this.setValue(sourceArray, offset);
  }

  // create getter / setter pair for a property in the scene graph
  bind(): void {
    let targetObject = this.node;
    const parsedPath = this.parsedPath;

    const objectName = parsedPath.objectName;
    const propertyName = parsedPath.propertyName;
    let propertyIndex = parsedPath.propertyIndex;

    if (!targetObject) {
      targetObject = PropertyBinding.findNode(this.rootNode, parsedPath.nodeName);

      this.node = targetObject;
    }

    // set fail state so we can just 'return' on error
    this.getValue = this._getValue_unavailable;
    this.setValue = this._setValue_unavailable;

    // ensure there is a value node
    if (!targetObject) {
      warn("PropertyBinding: No target node found for track: " + this.path + ".");
      return;
    }

    if (_unsafeKeys.includes(objectName) || _unsafeKeys.includes(parsedPath.objectIndex) || _unsafeKeys.includes(propertyName) || _unsafeKeys.includes(propertyIndex)) {
      error("PropertyBinding: Can not bind to unsafe property for track: " + this.path + ".");
      return;
    }

    if (objectName) {
      let objectIndex = parsedPath.objectIndex;

      // special cases were we need to reach deeper into the hierarchy to get the face materials....
      switch (objectName) {
        case "materials":
          if (!targetObject.material) {
            error("PropertyBinding: Can not bind to material as node does not have a material.", this);
            return;
          }

          if (!targetObject.material.materials) {
            error("PropertyBinding: Can not bind to material.materials as node.material does not have a materials array.", this);
            return;
          }

          targetObject = targetObject.material.materials;

          break;

        case "bones":
          if (!targetObject.skeleton) {
            error("PropertyBinding: Can not bind to bones as node does not have a skeleton.", this);
            return;
          }

          // potential future optimization: skip this if propertyIndex is already an integer
          // and convert the integer string to a true integer.

          targetObject = targetObject.skeleton.bones;

          // support resolving morphTarget names into indices.
          for (let i = 0; i < targetObject.length; i++) {
            if (targetObject[i].name === objectIndex) {
              objectIndex = i;
              break;
            }
          }

          break;

        case "map":
          if ("map" in targetObject) {
            targetObject = targetObject.map;
            break;
          }

          if (!targetObject.material) {
            error("PropertyBinding: Can not bind to material as node does not have a material.", this);
            return;
          }

          if (!targetObject.material.map) {
            error("PropertyBinding: Can not bind to material.map as node.material does not have a map.", this);
            return;
          }

          targetObject = targetObject.material.map;
          break;

        default:
          if (targetObject[objectName] === undefined) {
            error("PropertyBinding: Can not bind to objectName of node undefined.", this);
            return;
          }

          targetObject = targetObject[objectName];
      }

      if (objectIndex !== undefined) {
        if (targetObject[objectIndex] === undefined) {
          error("PropertyBinding: Trying to bind to objectIndex of objectName, but is undefined.", this, targetObject);
          return;
        }

        targetObject = targetObject[objectIndex];
      }
    }

    // resolve property
    const nodeProperty = targetObject[propertyName];

    if (nodeProperty === undefined) {
      const nodeName = parsedPath.nodeName;

      error("PropertyBinding: Trying to update property for track: " + nodeName + "." + propertyName + " but it wasn't found.", targetObject);
      return;
    }

    // determine versioning scheme
    let versioning: number = this.Versioning.None;

    this.targetObject = targetObject;

    if (targetObject.isMaterial === true) {
      versioning = this.Versioning.NeedsUpdate;
    } else if (targetObject.isObject3D === true) {
      versioning = this.Versioning.MatrixWorldNeedsUpdate;
    }

    // determine how the property gets bound
    let bindingType: number = this.BindingType.Direct;

    if (propertyIndex !== undefined) {
      // access a sub element of the property array (only primitives are supported right now)

      if (propertyName === "morphTargetInfluences") {
        // potential optimization, skip this if propertyIndex is already an integer, and convert the integer string to a true integer.

        // support resolving morphTarget names into indices.
        if (!targetObject.geometry) {
          error("PropertyBinding: Can not bind to morphTargetInfluences because node does not have a geometry.", this);
          return;
        }

        if (!targetObject.geometry.morphAttributes) {
          error("PropertyBinding: Can not bind to morphTargetInfluences because node does not have a geometry.morphAttributes.", this);
          return;
        }

        if (targetObject.morphTargetDictionary[propertyIndex] !== undefined) {
          propertyIndex = targetObject.morphTargetDictionary[propertyIndex];
        }
      }

      if (nodeProperty[propertyIndex as string | number] === undefined) {
        error("PropertyBinding: Trying to update property index for track: " + this.path + " but it wasn't found.", targetObject);
        return;
      }

      bindingType = this.BindingType.ArrayElement;

      this.resolvedProperty = nodeProperty;
      this.propertyIndex = propertyIndex as string | number;
    } else if (nodeProperty.fromArray !== undefined && nodeProperty.toArray !== undefined) {
      // must use copy for Object3D.Euler/Quaternion

      bindingType = this.BindingType.HasFromToArray;

      this.resolvedProperty = nodeProperty;
    } else if (Array.isArray(nodeProperty)) {
      bindingType = this.BindingType.EntireArray;

      this.resolvedProperty = nodeProperty;
    } else {
      this.propertyName = propertyName;
    }

    // select getter / setter
    this.getValue = this.GetterByBindingType[bindingType];
    this.setValue = this.SetterByBindingTypeAndVersioning[bindingType][versioning];
  }

  unbind(): void {
    this.node = null;

    // back to the prototype version of getValue / setValue
    // note: avoiding to mutate the shape of 'this' via 'delete'
    this.getValue = this._getValue_unbound;
    this.setValue = this._setValue_unbound;
  }
}

PropertyBinding.Composite = Composite;

PropertyBinding.prototype.BindingType = {
  Direct: 0,
  EntireArray: 1,
  ArrayElement: 2,
  HasFromToArray: 3,
};

PropertyBinding.prototype.Versioning = {
  None: 0,
  NeedsUpdate: 1,
  MatrixWorldNeedsUpdate: 2,
};

PropertyBinding.prototype.GetterByBindingType = [
  PropertyBinding.prototype._getValue_direct,
  PropertyBinding.prototype._getValue_array,
  PropertyBinding.prototype._getValue_arrayElement,
  PropertyBinding.prototype._getValue_toArray,
];

PropertyBinding.prototype.SetterByBindingTypeAndVersioning = [
  [
    // Direct
    PropertyBinding.prototype._setValue_direct,
    PropertyBinding.prototype._setValue_direct_setNeedsUpdate,
    PropertyBinding.prototype._setValue_direct_setMatrixWorldNeedsUpdate,
  ],
  [
    // EntireArray
    PropertyBinding.prototype._setValue_array,
    PropertyBinding.prototype._setValue_array_setNeedsUpdate,
    PropertyBinding.prototype._setValue_array_setMatrixWorldNeedsUpdate,
  ],
  [
    // ArrayElement
    PropertyBinding.prototype._setValue_arrayElement,
    PropertyBinding.prototype._setValue_arrayElement_setNeedsUpdate,
    PropertyBinding.prototype._setValue_arrayElement_setMatrixWorldNeedsUpdate,
  ],
  [
    // HasToFromArray
    PropertyBinding.prototype._setValue_fromArray,
    PropertyBinding.prototype._setValue_fromArray_setNeedsUpdate,
    PropertyBinding.prototype._setValue_fromArray_setMatrixWorldNeedsUpdate,
  ],
];

/** Blends the values the active actions give one property, weighted, and applies the result when it changed. */
export class PropertyMixer {
  declare binding: PropertyBinding | Composite;
  declare valueSize: number;
  declare buffer: AnimationBuffer;
  declare _workIndex: number;
  declare _mixBufferRegion: (buffer: AnimationBuffer, dstOffset: number, srcOffset: number, t: number, stride: number) => void;
  declare _mixBufferRegionAdditive: (buffer: AnimationBuffer, dstOffset: number, srcOffset: number, t: number, stride: number) => void;
  declare _setIdentity: () => void;
  declare _origIndex: number;
  declare _addIndex: number;
  declare cumulativeWeight: number;
  declare cumulativeWeightAdditive: number;
  declare useCount: number;
  declare referenceCount: number;
  /** Set by the mixer's memory manager. */
  declare _cacheIndex: number | null | undefined;

  constructor(binding: PropertyBinding | Composite, typeName: string, valueSize: number) {
    this.binding = binding;
    this.valueSize = valueSize;

    let mixFunction, mixFunctionAdditive, setIdentity;

    // buffer layout: [ incoming | accu0 | accu1 | orig | addAccu | (optional work) ]
    //
    // interpolators can use .buffer as their .result
    // the data then goes to 'incoming'
    //
    // 'accu0' and 'accu1' are used frame-interleaved for
    // the cumulative result and are compared to detect
    // changes
    //
    // 'orig' stores the original state of the property
    //
    // 'add' is used for additive cumulative results
    //
    // 'work' is optional and is only present for quaternion types. It is used
    // to store intermediate quaternion multiplication results

    switch (typeName) {
      case "quaternion":
        mixFunction = this._slerp;
        mixFunctionAdditive = this._slerpAdditive;
        setIdentity = this._setAdditiveIdentityQuaternion;

        this.buffer = new Float64Array(valueSize * 6);
        this._workIndex = 5;
        break;

      case "string":
      case "bool":
        mixFunction = this._select;

        // Use the regular mix function and for additive on these types,
        // additive is not relevant for non-numeric types

        mixFunctionAdditive = this._select;

        setIdentity = this._setAdditiveIdentityOther;

        this.buffer = new Array(valueSize * 5);
        break;

      default:
        mixFunction = this._lerp;
        mixFunctionAdditive = this._lerpAdditive;
        setIdentity = this._setAdditiveIdentityNumeric;

        this.buffer = new Float64Array(valueSize * 5);
    }

    this._mixBufferRegion = mixFunction;
    this._mixBufferRegionAdditive = mixFunctionAdditive;
    this._setIdentity = setIdentity;
    this._origIndex = 3;
    this._addIndex = 4;

    this.cumulativeWeight = 0;
    this.cumulativeWeightAdditive = 0;

    this.useCount = 0;
    this.referenceCount = 0;
  }

  // accumulate data in the 'incoming' region into 'accu<i>'
  accumulate(accuIndex: number, weight: number): void {
    // note: happily accumulating nothing when weight = 0, the caller knows
    // the weight and shouldn't have made the call in the first place

    const buffer = this.buffer,
      stride = this.valueSize,
      offset = accuIndex * stride + stride;

    let currentWeight = this.cumulativeWeight;

    if (currentWeight === 0) {
      // accuN := incoming * weight

      for (let i = 0; i !== stride; ++i) {
        buffer[offset + i] = buffer[i];
      }

      currentWeight = weight;
    } else {
      // accuN := accuN + incoming * weight

      currentWeight += weight;
      const mix = weight / currentWeight;
      this._mixBufferRegion(buffer, offset, 0, mix, stride);
    }

    this.cumulativeWeight = currentWeight;
  }

  // accumulate data in the 'incoming' region into 'add'
  accumulateAdditive(weight: number): void {
    const buffer = this.buffer,
      stride = this.valueSize,
      offset = stride * this._addIndex;

    if (this.cumulativeWeightAdditive === 0) {
      // add = identity

      this._setIdentity();
    }

    // add := add + incoming * weight

    this._mixBufferRegionAdditive(buffer, offset, 0, weight, stride);
    this.cumulativeWeightAdditive += weight;
  }

  // apply the state of 'accu<i>' to the binding when accus differ
  apply(accuIndex: number): void {
    const stride = this.valueSize,
      buffer = this.buffer,
      offset = accuIndex * stride + stride,
      weight = this.cumulativeWeight,
      weightAdditive = this.cumulativeWeightAdditive,
      binding = this.binding;

    this.cumulativeWeight = 0;
    this.cumulativeWeightAdditive = 0;

    if (weight < 1) {
      // accuN := accuN + original * ( 1 - cumulativeWeight )

      const originalValueOffset = stride * this._origIndex;

      this._mixBufferRegion(buffer, offset, originalValueOffset, 1 - weight, stride);
    }

    if (weightAdditive > 0) {
      // accuN := accuN + additive accuN

      this._mixBufferRegionAdditive(buffer, offset, this._addIndex * stride, 1, stride);
    }

    for (let i = stride, e = stride + stride; i !== e; ++i) {
      if (buffer[i] !== buffer[i + stride]) {
        // value has changed -> update scene graph

        binding.setValue(buffer, offset);
        break;
      }
    }
  }

  // remember the state of the bound property and copy it to both accus
  saveOriginalState(): void {
    const binding = this.binding;

    const buffer = this.buffer,
      stride = this.valueSize,
      originalValueOffset = stride * this._origIndex;

    binding.getValue(buffer, originalValueOffset);

    // accu[0..1] := orig -- initially detect changes against the original
    for (let i = stride, e = originalValueOffset; i !== e; ++i) {
      buffer[i] = buffer[originalValueOffset + (i % stride)];
    }

    // Add to identity for additive
    this._setIdentity();

    this.cumulativeWeight = 0;
    this.cumulativeWeightAdditive = 0;
  }

  // apply the state previously taken via 'saveOriginalState' to the binding
  restoreOriginalState(): void {
    const originalValueOffset = this.valueSize * 3;
    this.binding.setValue(this.buffer, originalValueOffset);
  }

  // internals

  _setAdditiveIdentityNumeric(): void {
    const startIndex = this._addIndex * this.valueSize;
    const endIndex = startIndex + this.valueSize;

    for (let i = startIndex; i < endIndex; i++) {
      this.buffer[i] = 0;
    }
  }

  _setAdditiveIdentityQuaternion(): void {
    this._setAdditiveIdentityNumeric();
    this.buffer[this._addIndex * this.valueSize + 3] = 1;
  }

  _setAdditiveIdentityOther(): void {
    const startIndex = this._origIndex * this.valueSize;
    const targetIndex = this._addIndex * this.valueSize;

    for (let i = 0; i < this.valueSize; i++) {
      this.buffer[targetIndex + i] = this.buffer[startIndex + i];
    }
  }

  // mix functions

  _select(buffer: AnimationBuffer, dstOffset: number, srcOffset: number, t: number, stride: number): void {
    if (t >= 0.5) {
      for (let i = 0; i !== stride; ++i) {
        buffer[dstOffset + i] = buffer[srcOffset + i];
      }
    }
  }

  _slerp(buffer: AnimationBuffer, dstOffset: number, srcOffset: number, t: number): void {
    Quaternion.slerpFlat(buffer, dstOffset, buffer, dstOffset, buffer, srcOffset, t);
  }

  _slerpAdditive(buffer: AnimationBuffer, dstOffset: number, srcOffset: number, t: number, stride: number): void {
    const workOffset = this._workIndex * stride;

    // Store result in intermediate buffer offset
    Quaternion.multiplyQuaternionsFlat(buffer, workOffset, buffer, dstOffset, buffer, srcOffset);

    // Slerp to the intermediate result
    Quaternion.slerpFlat(buffer, dstOffset, buffer, dstOffset, buffer, workOffset, t);
  }

  _lerp(buffer: AnimationBuffer, dstOffset: number, srcOffset: number, t: number, stride: number): void {
    const s = 1 - t;

    for (let i = 0; i !== stride; ++i) {
      const j = dstOffset + i;

      buffer[j] = buffer[j] * s + buffer[srcOffset + i] * t;
    }
  }

  _lerpAdditive(buffer: AnimationBuffer, dstOffset: number, srcOffset: number, t: number, stride: number): void {
    for (let i = 0; i !== stride; ++i) {
      const j = dstOffset + i;

      buffer[j] = buffer[j] + buffer[srcOffset + i] * t;
    }
  }
}

/** A group of objects that receive a shared animation state: pass it as a root to `clipAction`. */
export class AnimationObjectGroup {
  declare isAnimationObjectGroup: boolean;
  declare uuid: string;
  declare _objects: any[];
  declare nCachedObjects_: number;
  declare _indicesByUUID: Record<string, number>;
  declare _paths: string[];
  declare _parsedPaths: ParsedPath[];
  declare _bindings: PropertyBinding[][];
  declare _bindingsIndicesByPath: Record<string, number>;
  declare stats: { objects: { readonly total: number; readonly inUse: number }; readonly bindingsPerObject: number };

  constructor(..._objects: any[]) {
    this.isAnimationObjectGroup = true;

    this.uuid = MathUtils.generateUUID();

    // cached objects followed by the active ones
    this._objects = Array.prototype.slice.call(arguments);

    this.nCachedObjects_ = 0; // threshold
    // note: read by PropertyBinding.Composite

    const indices: Record<string, number> = {};
    this._indicesByUUID = indices; // for bookkeeping

    for (let i = 0, n = arguments.length; i !== n; ++i) {
      indices[uuidOf(arguments[i])] = i;
    }

    this._paths = []; // inside: string
    this._parsedPaths = []; // inside: { we don't care, here }
    this._bindings = []; // inside: Array< PropertyBinding >
    this._bindingsIndicesByPath = {}; // inside: indices in these arrays

    const scope = this;

    this.stats = {
      objects: {
        get total() {
          return scope._objects.length;
        },
        get inUse() {
          return this.total - scope.nCachedObjects_;
        },
      },
      get bindingsPerObject() {
        return scope._bindings.length;
      },
    };
  }

  add(..._objects: any[]): void {
    const objects = this._objects,
      indicesByUUID = this._indicesByUUID,
      paths = this._paths,
      parsedPaths = this._parsedPaths,
      bindings = this._bindings,
      nBindings = bindings.length;

    let knownObject = undefined,
      nObjects = objects.length,
      nCachedObjects = this.nCachedObjects_;

    for (let i = 0, n = arguments.length; i !== n; ++i) {
      const object = arguments[i],
        uuid = uuidOf(object);
      let index = indicesByUUID[uuid];

      if (index === undefined) {
        // unknown object -> add it to the ACTIVE region

        index = nObjects++;
        indicesByUUID[uuid] = index;
        objects.push(object);

        // accounting is done, now do the same for all bindings

        for (let j = 0, m = nBindings; j !== m; ++j) {
          bindings[j].push(new PropertyBinding(object, paths[j], parsedPaths[j]));
        }
      } else if (index < nCachedObjects) {
        knownObject = objects[index];

        // move existing object to the ACTIVE region

        const firstActiveIndex = --nCachedObjects,
          lastCachedObject = objects[firstActiveIndex];

        indicesByUUID[uuidOf(lastCachedObject)] = index;
        objects[index] = lastCachedObject;

        indicesByUUID[uuid] = firstActiveIndex;
        objects[firstActiveIndex] = object;

        // accounting is done, now do the same for all bindings

        for (let j = 0, m = nBindings; j !== m; ++j) {
          const bindingsForPath = bindings[j],
            lastCached = bindingsForPath[firstActiveIndex];

          let binding = bindingsForPath[index];

          bindingsForPath[index] = lastCached;

          if (binding === undefined) {
            // since we do not bother to create new bindings
            // for objects that are cached, the binding may
            // or may not exist

            binding = new PropertyBinding(object, paths[j], parsedPaths[j]);
          }

          bindingsForPath[firstActiveIndex] = binding;
        }
      } else if (objects[index] !== knownObject) {
        error("AnimationObjectGroup: Different objects with the same UUID " + "detected. Clean the caches or recreate your infrastructure when reloading scenes.");
      } // else the object is already where we want it to be
    } // for arguments

    this.nCachedObjects_ = nCachedObjects;
  }

  remove(..._objects: any[]): void {
    const objects = this._objects,
      indicesByUUID = this._indicesByUUID,
      bindings = this._bindings,
      nBindings = bindings.length;

    let nCachedObjects = this.nCachedObjects_;

    for (let i = 0, n = arguments.length; i !== n; ++i) {
      const object = arguments[i],
        uuid = uuidOf(object),
        index = indicesByUUID[uuid];

      if (index !== undefined && index >= nCachedObjects) {
        // move existing object into the CACHED region

        const lastCachedIndex = nCachedObjects++,
          firstActiveObject = objects[lastCachedIndex];

        indicesByUUID[uuidOf(firstActiveObject)] = index;
        objects[index] = firstActiveObject;

        indicesByUUID[uuid] = lastCachedIndex;
        objects[lastCachedIndex] = object;

        // accounting is done, now do the same for all bindings

        for (let j = 0, m = nBindings; j !== m; ++j) {
          const bindingsForPath = bindings[j],
            firstActive = bindingsForPath[lastCachedIndex],
            binding = bindingsForPath[index];

          bindingsForPath[index] = firstActive;
          bindingsForPath[lastCachedIndex] = binding;
        }
      }
    } // for arguments

    this.nCachedObjects_ = nCachedObjects;
  }

  // remove & forget
  uncache(..._objects: any[]): void {
    const objects = this._objects,
      indicesByUUID = this._indicesByUUID,
      bindings = this._bindings,
      nBindings = bindings.length;

    let nCachedObjects = this.nCachedObjects_,
      nObjects = objects.length;

    for (let i = 0, n = arguments.length; i !== n; ++i) {
      const object = arguments[i],
        uuid = uuidOf(object),
        index = indicesByUUID[uuid];

      if (index !== undefined) {
        delete indicesByUUID[uuid];

        if (index < nCachedObjects) {
          // object is cached, shrink the CACHED region

          const firstActiveIndex = --nCachedObjects,
            lastCachedObject = objects[firstActiveIndex],
            lastIndex = --nObjects,
            lastObject = objects[lastIndex];

          if (index !== firstActiveIndex) {
            // last cached object takes this object's place
            indicesByUUID[uuidOf(lastCachedObject)] = index;
          }

          objects[index] = lastCachedObject;

          if (firstActiveIndex !== lastIndex) {
            // last object goes to the activated slot and pop
            indicesByUUID[uuidOf(lastObject)] = firstActiveIndex;
          }

          objects[firstActiveIndex] = lastObject;
          objects.pop();

          // accounting is done, now do the same for all bindings

          for (let j = 0, m = nBindings; j !== m; ++j) {
            const bindingsForPath = bindings[j],
              lastCached = bindingsForPath[firstActiveIndex],
              last = bindingsForPath[lastIndex];

            bindingsForPath[index] = lastCached;
            bindingsForPath[firstActiveIndex] = last;
            bindingsForPath.pop();
          }
        } else {
          // object is active, just swap with the last and pop

          const lastIndex = --nObjects,
            lastObject = objects[lastIndex];

          if (index !== lastIndex) {
            indicesByUUID[uuidOf(lastObject)] = index;
          }

          objects[index] = lastObject;
          objects.pop();

          // accounting is done, now do the same for all bindings

          for (let j = 0, m = nBindings; j !== m; ++j) {
            const bindingsForPath = bindings[j];

            bindingsForPath[index] = bindingsForPath[lastIndex];
            bindingsForPath.pop();
          }
        } // cached or active
      } // if object is known
    } // for arguments

    this.nCachedObjects_ = nCachedObjects;
  }

  // Internal interface used by befriended PropertyBinding.Composite:

  subscribe_(path: string, parsedPath: ParsedPath): PropertyBinding[] {
    // returns an array of bindings for the given path that is changed
    // according to the contained objects in the group

    const indicesByPath = this._bindingsIndicesByPath;
    let index = indicesByPath[path];
    const bindings = this._bindings;

    if (index !== undefined) return bindings[index];

    const paths = this._paths,
      parsedPaths = this._parsedPaths,
      objects = this._objects,
      nObjects = objects.length,
      nCachedObjects = this.nCachedObjects_,
      bindingsForPath = new Array(nObjects);

    index = bindings.length;

    indicesByPath[path] = index;

    paths.push(path);
    parsedPaths.push(parsedPath);
    bindings.push(bindingsForPath);

    for (let i = nCachedObjects, n = objects.length; i !== n; ++i) {
      const object = objects[i];
      bindingsForPath[i] = new PropertyBinding(object, path, parsedPath);
    }

    return bindingsForPath;
  }

  unsubscribe_(path: string): void {
    // tells the group to forget about a property path and no longer
    // update the array previously obtained with 'subscribe_'

    const indicesByPath = this._bindingsIndicesByPath,
      index = indicesByPath[path];

    if (index !== undefined) {
      const paths = this._paths,
        parsedPaths = this._parsedPaths,
        bindings = this._bindings,
        lastBindingsIndex = bindings.length - 1,
        lastBindings = bindings[lastBindingsIndex],
        lastBindingsPath = paths[lastBindingsIndex];

      indicesByPath[lastBindingsPath] = index;

      bindings[index] = lastBindings;
      bindings.pop();

      parsedPaths[index] = parsedPaths[lastBindingsIndex];
      parsedPaths.pop();

      paths[index] = paths[lastBindingsIndex];
      paths.pop();
    }
  }
}

/** The playback of one clip on one root: scheduling, looping, weight and time scale (made by `clipAction`). */
export class AnimationAction {
  declare _mixer: AnimationMixer;
  declare _clip: AnimationClip;
  declare _localRoot: any;
  declare blendMode: AnimationBlendMode;
  declare _interpolantSettings: { endingStart: InterpolationEndingModes; endingEnd: InterpolationEndingModes };
  declare _interpolants: Interpolant[];
  declare _propertyBindings: PropertyMixer[];
  /** The root that samples the clip in the mixer's place (null: the mixer samples `_tracks`), and the clip's time at the last update. */
  declare _host: ClipHost | null;
  declare _tracks: KeyframeTrack[];
  declare _clipTime: number;
  /** The weight the last update counted the action by. */
  declare _layerWeight: number;
  declare _cacheIndex: number | null;
  declare _byClipCacheIndex: number | null;
  declare _timeScaleInterpolant: Interpolant | null;
  declare _restoreTimeScale: number | null;
  declare _weightInterpolant: Interpolant | null;
  declare loop: AnimationActionLoopStyles;
  declare _loopCount: number;
  declare _startTime: number | null;
  declare time: number;
  declare timeScale: number;
  declare _effectiveTimeScale: number;
  declare weight: number;
  declare _effectiveWeight: number;
  declare repetitions: number;
  declare paused: boolean;
  declare enabled: boolean;
  declare clampWhenFinished: boolean;
  declare zeroSlopeAtStart: boolean;
  declare zeroSlopeAtEnd: boolean;

  constructor(mixer: AnimationMixer, clip: AnimationClip, localRoot: any = null, blendMode: AnimationBlendMode = clip.blendMode) {
    this._mixer = mixer;
    this._clip = clip;
    this._localRoot = localRoot;

    this.blendMode = blendMode;

    const host = hostOf(localRoot || mixer._root);
    this._host = host !== null && host.hostsAction(this) ? host : null;
    this._clipTime = 0;
    this._layerWeight = 0;

    const tracks = this._host !== null ? [] : tracksOf(clip),
      nTracks = tracks.length,
      interpolants = new Array(nTracks);

    this._tracks = tracks;

    const interpolantSettings = {
      endingStart: ZeroCurvatureEnding as InterpolationEndingModes,
      endingEnd: ZeroCurvatureEnding as InterpolationEndingModes,
    };

    for (let i = 0; i !== nTracks; ++i) {
      const interpolant = tracks[i].createInterpolant(null);
      interpolants[i] = interpolant;
      interpolant.settings = interpolantSettings;
    }

    this._interpolantSettings = interpolantSettings;

    this._interpolants = interpolants; // bound by the mixer

    // inside: PropertyMixer (managed by the mixer)
    this._propertyBindings = new Array(nTracks);

    this._cacheIndex = null; // for the memory manager
    this._byClipCacheIndex = null; // for the memory manager

    this._timeScaleInterpolant = null;
    this._restoreTimeScale = null;
    this._weightInterpolant = null;

    this.loop = LoopRepeat;
    this._loopCount = -1;

    // global mixer time when the action is to be started
    // it's set back to 'null' upon start of the action
    this._startTime = null;

    // scaled local time of the action
    // gets clamped or wrapped to 0..clip.duration according to loop
    this.time = 0;

    this.timeScale = 1;
    this._effectiveTimeScale = 1;

    this.weight = 1;
    this._effectiveWeight = 1;

    this.repetitions = Infinity; // no. of repetitions when looping

    this.paused = false; // true -> zero effective time scale
    this.enabled = true; // false -> zero effective weight

    this.clampWhenFinished = false; // keep feeding the last frame?

    this.zeroSlopeAtStart = true; // for smooth interpolation w/o separate
    this.zeroSlopeAtEnd = true; // clips for start, loop and end
  }

  play(): this {
    this._mixer._activateAction(this);

    return this;
  }

  stop(): this {
    this._mixer._deactivateAction(this);

    return this.reset();
  }

  reset(): this {
    this.paused = false;
    this.enabled = true;

    this.time = 0; // restart clip
    this._loopCount = -1; // forget previous loops
    this._startTime = null; // forget scheduling

    return this.stopFading().stopWarping();
  }

  isRunning(): boolean {
    return this.enabled && !this.paused && this.timeScale !== 0 && this._startTime === null && this._mixer._isActiveAction(this);
  }

  // return true when play has been called
  isScheduled(): boolean {
    return this._mixer._isActiveAction(this);
  }

  startAt(time: number): this {
    this._startTime = time;

    return this;
  }

  setLoop(mode: AnimationActionLoopStyles, repetitions: number): this {
    this.loop = mode;
    this.repetitions = repetitions;

    return this;
  }

  // Weight

  // set the weight stopping any scheduled fading
  // although .enabled = false yields an effective weight of zero, this
  // method does *not* change .enabled, because it would be confusing
  setEffectiveWeight(weight: number): this {
    this.weight = weight;

    // note: same logic as when updated at runtime
    this._effectiveWeight = this.enabled ? weight : 0;

    return this.stopFading();
  }

  // return the weight considering fading and .enabled
  getEffectiveWeight(): number {
    return this._effectiveWeight;
  }

  fadeIn(duration: number): this {
    return this._scheduleFading(duration, 0, 1);
  }

  fadeOut(duration: number): this {
    return this._scheduleFading(duration, 1, 0);
  }

  crossFadeFrom(fadeOutAction: AnimationAction, duration: number, warp = false): this {
    fadeOutAction.fadeOut(duration);
    this.fadeIn(duration);

    if (warp === true) {
      const fadeInDuration = this._clip.duration,
        fadeOutDuration = fadeOutAction._clip.duration,
        startEndRatio = fadeOutDuration / fadeInDuration,
        endStartRatio = fadeInDuration / fadeOutDuration;

      fadeOutAction._restoreTimeScale = fadeOutAction.timeScale;
      this._restoreTimeScale = this.timeScale;

      fadeOutAction.warp(1.0, startEndRatio, duration);
      this.warp(endStartRatio, 1.0, duration);
    }

    return this;
  }

  crossFadeTo(fadeInAction: AnimationAction, duration: number, warp = false): AnimationAction {
    return fadeInAction.crossFadeFrom(this, duration, warp);
  }

  stopFading(): this {
    const weightInterpolant = this._weightInterpolant;

    if (weightInterpolant !== null) {
      this._weightInterpolant = null;
      this._mixer._takeBackControlInterpolant(weightInterpolant);
    }

    return this;
  }

  // Time Scale Control

  // set the time scale stopping any scheduled warping
  // although .paused = true yields an effective time scale of zero, this
  // method does *not* change .paused, because it would be confusing
  setEffectiveTimeScale(timeScale: number): this {
    this.timeScale = timeScale;
    this._effectiveTimeScale = this.paused ? 0 : timeScale;

    return this.stopWarping();
  }

  // return the time scale considering warping and .paused
  getEffectiveTimeScale(): number {
    return this._effectiveTimeScale;
  }

  setDuration(duration: number): this {
    this.timeScale = this._clip.duration / duration;

    return this.stopWarping();
  }

  syncWith(action: AnimationAction): this {
    this.time = action.time;
    this.timeScale = action.timeScale;

    return this.stopWarping();
  }

  halt(duration: number): this {
    return this.warp(this._effectiveTimeScale, 0, duration);
  }

  warp(startTimeScale: number, endTimeScale: number, duration: number): this {
    const mixer = this._mixer,
      now = mixer.time,
      timeScale = this.timeScale;

    let interpolant = this._timeScaleInterpolant;

    if (interpolant === null) {
      interpolant = mixer._lendControlInterpolant();
      this._timeScaleInterpolant = interpolant;
    }

    const times = interpolant.parameterPositions,
      values = interpolant.sampleValues;

    times[0] = now;
    times[1] = now + duration;

    values[0] = startTimeScale / timeScale;
    values[1] = endTimeScale / timeScale;

    return this;
  }

  stopWarping(): this {
    const timeScaleInterpolant = this._timeScaleInterpolant;

    if (timeScaleInterpolant !== null) {
      this._timeScaleInterpolant = null;
      this._mixer._takeBackControlInterpolant(timeScaleInterpolant);
    }

    this._restoreTimeScale = null;

    return this;
  }

  // Object Accessors

  getMixer(): AnimationMixer {
    return this._mixer;
  }

  getClip(): AnimationClip {
    return this._clip;
  }

  getRoot(): any {
    return this._localRoot || this._mixer._root;
  }

  // Internal

  /** A hosted action becomes one its mixer samples (its root hosts no more): the clip's tracks, an interpolant each, room for the bindings. */
  _unhost(): void {
    const tracks = tracksOf(this._clip),
      settings = this._interpolantSettings;

    this._host = null;
    this._tracks = tracks;
    this._interpolants = tracks.map((track) => {
      const interpolant = track.createInterpolant(null);
      interpolant.settings = settings;
      return interpolant;
    });
    this._propertyBindings = new Array(tracks.length);
  }

  _update(time: number, deltaTime: number, timeDirection: number, accuIndex: number): void {
    // called by the mixer

    if (!this.enabled) {
      // call ._updateWeight() to update ._effectiveWeight

      this._layerWeight = this._updateWeight(time);
      return;
    }

    const startTime = this._startTime;

    if (startTime !== null) {
      // check for scheduled start of action

      const timeRunning = (time - startTime) * timeDirection;
      if (timeRunning < 0 || timeDirection === 0) {
        deltaTime = 0;
      } else {
        this._startTime = null; // unschedule
        deltaTime = timeDirection * timeRunning;
      }
    }

    // apply time scale and advance time

    deltaTime *= this._updateTimeScale(time);
    const clipTime = this._updateTime(deltaTime);

    // note: _updateTime may disable the action resulting in
    // an effective weight of 0

    const weight = this._updateWeight(time);

    this._clipTime = clipTime;
    this._layerWeight = weight;

    if (weight > 0) {
      const interpolants = this._interpolants;
      const propertyMixers = this._propertyBindings;

      switch (this.blendMode) {
        case AdditiveAnimationBlendMode:
          for (let j = 0, m = interpolants.length; j !== m; ++j) {
            interpolants[j].evaluate(clipTime);
            propertyMixers[j].accumulateAdditive(weight);
          }

          break;

        case NormalAnimationBlendMode:
        default:
          for (let j = 0, m = interpolants.length; j !== m; ++j) {
            interpolants[j].evaluate(clipTime);
            propertyMixers[j].accumulate(accuIndex, weight);
          }
      }
    }
  }

  _updateWeight(time: number): number {
    let weight = 0;

    if (this.enabled) {
      weight = this.weight;
      const interpolant = this._weightInterpolant;

      if (interpolant !== null) {
        const interpolantValue = interpolant.evaluate(time)[0];

        weight *= interpolantValue;

        if (time > interpolant.parameterPositions[1]) {
          this.stopFading();

          if (interpolantValue === 0) {
            // faded out, disable
            this.enabled = false;
          }
        }
      }
    }

    this._effectiveWeight = weight;
    return weight;
  }

  _updateTimeScale(time: number): number {
    let timeScale = 0;

    if (!this.paused) {
      timeScale = this.timeScale;

      const interpolant = this._timeScaleInterpolant;

      if (interpolant !== null) {
        const interpolantValue = interpolant.evaluate(time)[0];

        timeScale *= interpolantValue;

        if (time > interpolant.parameterPositions[1]) {
          if (timeScale === 0) {
            // motion has halted, pause
            this.paused = true;
          } else {
            if (this._restoreTimeScale !== null) {
              timeScale = this._restoreTimeScale;
            }

            // warp done - apply final time scale
            this.timeScale = timeScale;
          }

          this.stopWarping();
        }
      }
    }

    this._effectiveTimeScale = timeScale;
    return timeScale;
  }

  _updateTime(deltaTime: number): number {
    const duration = this._clip.duration;
    const loop = this.loop;

    let time = this.time + deltaTime;
    let loopCount = this._loopCount;

    const pingPong = loop === LoopPingPong;

    if (deltaTime === 0) {
      if (loopCount === -1) return time;

      return pingPong && (loopCount & 1) === 1 ? duration - time : time;
    }

    if (loop === LoopOnce) {
      if (loopCount === -1) {
        // just started

        this._loopCount = 0;
        this._setEndings(true, true, false);
      }

      handle_stop: {
        if (time >= duration) {
          time = duration;
        } else if (time < 0) {
          time = 0;
        } else {
          this.time = time;

          break handle_stop;
        }

        if (this.clampWhenFinished) this.paused = true;
        else this.enabled = false;

        this.time = time;

        this._mixer.dispatchEvent({
          type: "finished",
          action: this,
          direction: deltaTime < 0 ? -1 : 1,
        });
      }
    } else {
      // repetitive Repeat or PingPong

      if (loopCount === -1) {
        // just started

        if (deltaTime >= 0) {
          loopCount = 0;

          this._setEndings(true, this.repetitions === 0, pingPong);
        } else {
          // when looping in reverse direction, the initial
          // transition through zero counts as a repetition,
          // so leave loopCount at -1

          this._setEndings(this.repetitions === 0, true, pingPong);
        }
      }

      if (time >= duration || time < 0) {
        // wrap around

        const loopDelta = Math.floor(time / duration); // signed
        time -= duration * loopDelta;

        loopCount += Math.abs(loopDelta);

        const pending = this.repetitions - loopCount;

        if (pending <= 0) {
          // have to stop (switch state, clamp time, fire event)

          if (this.clampWhenFinished) this.paused = true;
          else this.enabled = false;

          time = deltaTime > 0 ? duration : 0;

          this.time = time;

          this._mixer.dispatchEvent({
            type: "finished",
            action: this,
            direction: deltaTime > 0 ? 1 : -1,
          });
        } else {
          // keep running

          if (pending === 1) {
            // entering the last round

            const atStart = deltaTime < 0;
            this._setEndings(atStart, !atStart, pingPong);
          } else {
            this._setEndings(false, false, pingPong);
          }

          this._loopCount = loopCount;

          this.time = time;

          this._mixer.dispatchEvent({
            type: "loop",
            action: this,
            loopDelta: loopDelta,
          });
        }
      } else {
        this._loopCount = loopCount;
        this.time = time;
      }

      if (pingPong && (loopCount & 1) === 1) {
        // invert time for the "pong round"

        return duration - time;
      }
    }

    return time;
  }

  _setEndings(atStart: boolean, atEnd: boolean, pingPong: boolean): void {
    const settings = this._interpolantSettings;
    const endingStart = settings.endingStart;
    const endingEnd = settings.endingEnd;

    if (pingPong) {
      settings.endingStart = ZeroSlopeEnding;
      settings.endingEnd = ZeroSlopeEnding;
    } else {
      // assuming for LoopOnce atStart == atEnd == true

      if (atStart) {
        settings.endingStart = this.zeroSlopeAtStart ? ZeroSlopeEnding : ZeroCurvatureEnding;
      } else {
        settings.endingStart = WrapAroundEnding;
      }

      if (atEnd) {
        settings.endingEnd = this.zeroSlopeAtEnd ? ZeroSlopeEnding : ZeroCurvatureEnding;
      } else {
        settings.endingEnd = WrapAroundEnding;
      }
    }

    // invalidate cache when endings change
    if (settings.endingStart !== endingStart || settings.endingEnd !== endingEnd) {
      const interpolants = this._interpolants;
      for (let i = 0, n = interpolants.length; i !== n; ++i) interpolants[i]._cachedIndex = 0;
    }
  }

  _scheduleFading(duration: number, weightNow: number, weightThen: number): this {
    const mixer = this._mixer,
      now = mixer.time;
    let interpolant = this._weightInterpolant;

    if (interpolant === null) {
      interpolant = mixer._lendControlInterpolant();
      this._weightInterpolant = interpolant;
    }

    const times = interpolant.parameterPositions,
      values = interpolant.sampleValues;

    times[0] = now;
    values[0] = weightNow;
    times[1] = now + duration;
    values[1] = weightThen;

    return this;
  }
}

const _controlInterpolantsResultBuffer = new Float32Array(1);

/** The player of the animations of one object (or of several roots): owns the actions and blends what they give. */
export class AnimationMixer extends EventDispatcher {
  /** The roots that sample clips for this mixer (`ClipHost`), once it has an action on one. */
  declare _hosts: Set<ClipHost> | undefined;
  declare _root: any;
  declare _accuIndex: number;
  declare time: number;
  declare timeScale: number;
  declare _actions: AnimationAction[];
  declare _nActiveActions: number;
  declare _actionsByClip: Map<string, { knownActions: AnimationAction[]; actionByRoot: Map<string, AnimationAction> }>;
  declare _bindings: PropertyMixer[];
  declare _nActiveBindings: number;
  declare _bindingsByRootAndName: Map<string, Map<string, PropertyMixer>>;
  declare _controlInterpolants: Interpolant[];
  declare _nActiveControlInterpolants: number;
  declare stats: {
    actions: { readonly total: number; readonly inUse: number };
    bindings: { readonly total: number; readonly inUse: number };
    controlInterpolants: { readonly total: number; readonly inUse: number };
  };

  constructor(root: any) {
    super();

    this._root = root;
    this._initMemoryManager();
    this._accuIndex = 0;

    this.time = 0;

    this.timeScale = 1.0;
  }

  _bindAction(action: AnimationAction, prototypeAction: AnimationAction | null | undefined): void {
    const root = action._localRoot || this._root,
      tracks = action._tracks,
      nTracks = tracks.length,
      bindings = action._propertyBindings,
      interpolants = action._interpolants,
      rootUuid = uuidOf(root),
      bindingsByRoot = this._bindingsByRootAndName;

    let bindingsByName = bindingsByRoot.get(rootUuid);

    if (bindingsByName === undefined) {
      bindingsByName = new Map();
      bindingsByRoot.set(rootUuid, bindingsByName);
    }

    for (let i = 0; i !== nTracks; ++i) {
      const track = tracks[i],
        trackName = track.name;

      let binding = bindingsByName.get(trackName);

      if (binding !== undefined) {
        ++binding.referenceCount;
        bindings[i] = binding;
      } else {
        binding = bindings[i];

        if (binding !== undefined) {
          // existing binding, make sure the cache knows

          if (binding._cacheIndex === null) {
            ++binding.referenceCount;
            this._addInactiveBinding(binding, rootUuid, trackName);
          }

          continue;
        }

        const path = prototypeAction && prototypeAction._propertyBindings[i] && (prototypeAction._propertyBindings[i].binding as any).parsedPath;

        binding = new PropertyMixer(PropertyBinding.create(root, trackName, path), track.ValueTypeName, track.getValueSize());

        ++binding.referenceCount;
        this._addInactiveBinding(binding, rootUuid, trackName);

        bindings[i] = binding;
      }

      interpolants[i].resultBuffer = binding.buffer;
    }
  }

  _activateAction(action: AnimationAction): void {
    if (!this._isActiveAction(action)) {
      if (action._cacheIndex === null) {
        // this action has been forgotten by the cache, but the user
        // appears to be still using it -> rebind

        const rootUuid = uuidOf(action._localRoot || this._root),
          clipUuid = action._clip.uuid,
          actionsForClip = this._actionsByClip.get(clipUuid);

        this._bindAction(action, actionsForClip && actionsForClip.knownActions[0]);

        this._addInactiveAction(action, clipUuid, rootUuid);
      }

      const bindings = action._propertyBindings;

      // increment reference counts / sort out state
      for (let i = 0, n = bindings.length; i !== n; ++i) {
        const binding = bindings[i];

        if (binding.useCount++ === 0) {
          this._lendBinding(binding);
          binding.saveOriginalState();
        }
      }

      this._lendAction(action);
    }
  }

  _deactivateAction(action: AnimationAction): void {
    if (this._isActiveAction(action)) {
      const bindings = action._propertyBindings;

      // decrement reference counts / sort out state
      for (let i = 0, n = bindings.length; i !== n; ++i) {
        const binding = bindings[i];

        if (--binding.useCount === 0) {
          binding.restoreOriginalState();
          this._takeBackBinding(binding);
        }
      }

      this._takeBackAction(action);

      // (An action its root samples: the root is told, as a binding is when its action goes.)
      if (action._host !== null) {
        const host = action._host;
        host.dropLayer(this, action, this._actions.slice(0, this._nActiveActions).filter((other) => other._host === host));
      }
    }
  }

  /**
   * The roots that sample clips for this mixer are told its active actions on them: each one's time in its clip and
   * its weight, in the mixer's order (what `accumulate` would have been given, had the tracks been sampled here).
   */
  _giveLayers(): void {
    const hosts = this._hosts;
    if (hosts === undefined) return;

    const actions = this._actions,
      nActions = this._nActiveActions;
    let layers: Map<ClipHost, HostedLayer[]> | null = null;

    for (let i = 0; i !== nActions; ++i) {
      const action = actions[i],
        host = action._host;
      if (host === null) continue;
      layers ??= new Map();
      let list = layers.get(host);
      if (list === undefined) layers.set(host, (list = []));
      list.push({ action, time: action._clipTime, weight: action._layerWeight });
    }

    for (const host of hosts) host.setLayers(this, layers?.get(host) ?? []);
  }

  /**
   * A root that hosts no more (an action sampled here binds one of its nodes; a clip of its own was changed, or an
   * action's blend mode): its actions are sampled here from now on, each where it is among the active ones.
   */
  _unhostScripted(): void {
    for (const host of this._hosts!) {
      const actions = this._actions.filter((action) => action._host === host);
      if (!host.scripted && actions.every((action) => host.hostsAction(action))) continue;

      for (const action of actions) {
        action._unhost();
        this._bindAction(action, null);

        if (this._isActiveAction(action)) {
          // (As `_activateAction` does for an action's bindings; the action keeps its place.)
          const bindings = action._propertyBindings;
          for (let i = 0, n = bindings.length; i !== n; ++i) {
            const binding = bindings[i];
            if (binding.useCount++ === 0) {
              this._lendBinding(binding);
              binding.saveOriginalState();
            }
          }
        }
      }

      this._hosts!.delete(host);
      host.setLayers(this, []);
    }
  }

  // Memory manager

  _initMemoryManager(): void {
    this._actions = []; // 'nActiveActions' followed by inactive ones
    this._nActiveActions = 0;

    this._actionsByClip = new Map();
    // inside:
    // {
    // 	knownActions: Array< AnimationAction > - used as prototypes
    // 	actionByRoot: AnimationAction - lookup
    // }

    this._bindings = []; // 'nActiveBindings' followed by inactive ones
    this._nActiveBindings = 0;

    this._bindingsByRootAndName = new Map(); // inside: Map< name, PropertyMixer >

    this._controlInterpolants = []; // same game as above
    this._nActiveControlInterpolants = 0;

    const scope = this;

    this.stats = {
      actions: {
        get total() {
          return scope._actions.length;
        },
        get inUse() {
          return scope._nActiveActions;
        },
      },
      bindings: {
        get total() {
          return scope._bindings.length;
        },
        get inUse() {
          return scope._nActiveBindings;
        },
      },
      controlInterpolants: {
        get total() {
          return scope._controlInterpolants.length;
        },
        get inUse() {
          return scope._nActiveControlInterpolants;
        },
      },
    };
  }

  // Memory management for AnimationAction objects

  _isActiveAction(action: AnimationAction): boolean {
    const index = action._cacheIndex;
    return index !== null && index < this._nActiveActions;
  }

  _addInactiveAction(action: AnimationAction, clipUuid: string, rootUuid: string): void {
    const actions = this._actions,
      actionsByClip = this._actionsByClip;

    let actionsForClip = actionsByClip.get(clipUuid);

    if (actionsForClip === undefined) {
      actionsForClip = {
        knownActions: [action],
        actionByRoot: new Map(),
      };

      action._byClipCacheIndex = 0;

      actionsByClip.set(clipUuid, actionsForClip);
    } else {
      const knownActions = actionsForClip.knownActions;

      action._byClipCacheIndex = knownActions.length;
      knownActions.push(action);
    }

    action._cacheIndex = actions.length;
    actions.push(action);

    actionsForClip.actionByRoot.set(rootUuid, action);
  }

  _removeInactiveAction(action: AnimationAction): void {
    const actions = this._actions,
      lastInactiveAction = actions[actions.length - 1],
      cacheIndex = action._cacheIndex as number;

    lastInactiveAction._cacheIndex = cacheIndex;
    actions[cacheIndex] = lastInactiveAction;
    actions.pop();

    action._cacheIndex = null;

    const clipUuid = action._clip.uuid,
      actionsByClip = this._actionsByClip,
      actionsForClip = actionsByClip.get(clipUuid)!,
      knownActionsForClip = actionsForClip.knownActions,
      lastKnownAction = knownActionsForClip[knownActionsForClip.length - 1],
      byClipCacheIndex = action._byClipCacheIndex as number;

    lastKnownAction._byClipCacheIndex = byClipCacheIndex;
    knownActionsForClip[byClipCacheIndex] = lastKnownAction;
    knownActionsForClip.pop();

    action._byClipCacheIndex = null;

    const actionByRoot = actionsForClip.actionByRoot,
      rootUuid = uuidOf(action._localRoot || this._root);

    actionByRoot.delete(rootUuid);

    if (knownActionsForClip.length === 0) {
      actionsByClip.delete(clipUuid);
    }

    this._removeInactiveBindingsForAction(action);
  }

  _removeInactiveBindingsForAction(action: AnimationAction): void {
    const bindings = action._propertyBindings;

    for (let i = 0, n = bindings.length; i !== n; ++i) {
      const binding = bindings[i];

      if (--binding.referenceCount === 0) {
        this._removeInactiveBinding(binding);
      }
    }
  }

  _lendAction(action: AnimationAction): void {
    // [ active actions |  inactive actions  ]
    // [  active actions >| inactive actions ]
    //                 s        a
    //                  <-swap->
    //                 a        s

    const actions = this._actions,
      prevIndex = action._cacheIndex as number,
      lastActiveIndex = this._nActiveActions++,
      firstInactiveAction = actions[lastActiveIndex];

    action._cacheIndex = lastActiveIndex;
    actions[lastActiveIndex] = action;

    firstInactiveAction._cacheIndex = prevIndex;
    actions[prevIndex] = firstInactiveAction;
  }

  _takeBackAction(action: AnimationAction): void {
    // [  active actions  | inactive actions ]
    // [ active actions |< inactive actions  ]
    //        a        s
    //         <-swap->
    //        s        a

    const actions = this._actions,
      prevIndex = action._cacheIndex as number,
      firstInactiveIndex = --this._nActiveActions,
      lastActiveAction = actions[firstInactiveIndex];

    action._cacheIndex = firstInactiveIndex;
    actions[firstInactiveIndex] = action;

    lastActiveAction._cacheIndex = prevIndex;
    actions[prevIndex] = lastActiveAction;
  }

  // Memory management for PropertyMixer objects

  _addInactiveBinding(binding: PropertyMixer, rootUuid: string, trackName: string): void {
    const bindingsByRoot = this._bindingsByRootAndName,
      bindings = this._bindings;

    let bindingByName = bindingsByRoot.get(rootUuid);

    if (bindingByName === undefined) {
      bindingByName = new Map();
      bindingsByRoot.set(rootUuid, bindingByName);
    }

    bindingByName.set(trackName, binding);

    binding._cacheIndex = bindings.length;
    bindings.push(binding);
  }

  _removeInactiveBinding(binding: PropertyMixer): void {
    const bindings = this._bindings,
      propBinding = binding.binding as PropertyBinding,
      rootUuid = uuidOf(propBinding.rootNode),
      trackName = propBinding.path,
      bindingsByRoot = this._bindingsByRootAndName,
      bindingByName = bindingsByRoot.get(rootUuid)!,
      lastInactiveBinding = bindings[bindings.length - 1],
      cacheIndex = binding._cacheIndex as number;

    lastInactiveBinding._cacheIndex = cacheIndex;
    bindings[cacheIndex] = lastInactiveBinding;
    bindings.pop();

    bindingByName.delete(trackName);

    if (bindingByName.size === 0) {
      bindingsByRoot.delete(rootUuid);
    }
  }

  _lendBinding(binding: PropertyMixer): void {
    const bindings = this._bindings,
      prevIndex = binding._cacheIndex as number,
      lastActiveIndex = this._nActiveBindings++,
      firstInactiveBinding = bindings[lastActiveIndex];

    binding._cacheIndex = lastActiveIndex;
    bindings[lastActiveIndex] = binding;

    firstInactiveBinding._cacheIndex = prevIndex;
    bindings[prevIndex] = firstInactiveBinding;
  }

  _takeBackBinding(binding: PropertyMixer): void {
    const bindings = this._bindings,
      prevIndex = binding._cacheIndex as number,
      firstInactiveIndex = --this._nActiveBindings,
      lastActiveBinding = bindings[firstInactiveIndex];

    binding._cacheIndex = firstInactiveIndex;
    bindings[firstInactiveIndex] = binding;

    lastActiveBinding._cacheIndex = prevIndex;
    bindings[prevIndex] = lastActiveBinding;
  }

  // Memory management of Interpolants for weight and time scale

  _lendControlInterpolant(): Interpolant {
    const interpolants = this._controlInterpolants,
      lastActiveIndex = this._nActiveControlInterpolants++;

    let interpolant = interpolants[lastActiveIndex];

    if (interpolant === undefined) {
      interpolant = new LinearInterpolant(new Float32Array(2), new Float32Array(2), 1, _controlInterpolantsResultBuffer);

      (interpolant as any).__cacheIndex = lastActiveIndex;
      interpolants[lastActiveIndex] = interpolant;
    }

    return interpolant;
  }

  _takeBackControlInterpolant(interpolant: Interpolant): void {
    const interpolants = this._controlInterpolants,
      prevIndex = (interpolant as any).__cacheIndex,
      firstInactiveIndex = --this._nActiveControlInterpolants,
      lastActiveInterpolant = interpolants[firstInactiveIndex];

    (interpolant as any).__cacheIndex = firstInactiveIndex;
    interpolants[firstInactiveIndex] = interpolant;

    (lastActiveInterpolant as any).__cacheIndex = prevIndex;
    interpolants[prevIndex] = lastActiveInterpolant;
  }

  // return an action for a clip optionally using a custom root target
  // object (this method allocates a lot of dynamic memory in case a
  // previously unknown clip/root combination is specified)
  clipAction(clip: AnimationClip | string, optionalRoot?: any, blendMode?: AnimationBlendMode): AnimationAction | null {
    const root = optionalRoot || this._root,
      rootUuid = uuidOf(root);

    let clipObject = typeof clip === "string" ? AnimationClip.findByName(root, clip) : clip;

    const clipUuid = clipObject !== null ? clipObject.uuid : (clip as string);

    const actionsForClip = this._actionsByClip.get(clipUuid);
    let prototypeAction: AnimationAction | null = null;

    if (blendMode === undefined) {
      if (clipObject !== null) {
        blendMode = clipObject.blendMode;
      } else {
        blendMode = NormalAnimationBlendMode;
      }
    }

    if (actionsForClip !== undefined) {
      const existingAction = actionsForClip.actionByRoot.get(rootUuid);

      if (existingAction !== undefined && existingAction.blendMode === blendMode) {
        return existingAction;
      }

      // we know the clip, so we don't have to parse all
      // the bindings again but can just copy
      prototypeAction = actionsForClip.knownActions[0];

      // also, take the clip from the prototype action
      if (clipObject === null) clipObject = prototypeAction._clip;
    }

    // clip must be known when specified via string
    if (clipObject === null) return null;

    // allocate all resources required to run it
    const newAction = new AnimationAction(this, clipObject, optionalRoot, blendMode);

    if (newAction._host !== null) (this._hosts ??= new Set()).add(newAction._host);

    this._bindAction(newAction, prototypeAction);

    // and make the action known to the memory manager
    this._addInactiveAction(newAction, clipUuid, rootUuid);

    return newAction;
  }

  // get an existing action
  existingAction(clip: AnimationClip | string, optionalRoot?: any): AnimationAction | null {
    const root = optionalRoot || this._root,
      rootUuid = uuidOf(root),
      clipObject = typeof clip === "string" ? AnimationClip.findByName(root, clip) : clip,
      clipUuid = clipObject ? clipObject.uuid : (clip as string),
      actionsForClip = this._actionsByClip.get(clipUuid);

    if (actionsForClip !== undefined) {
      return actionsForClip.actionByRoot.get(rootUuid) || null;
    }

    return null;
  }

  // deactivates all previously scheduled actions
  stopAllAction(): this {
    const actions = this._actions,
      nActions = this._nActiveActions;

    for (let i = nActions - 1; i >= 0; --i) {
      actions[i].stop();
    }

    return this;
  }

  // advance the time and update apply the animation
  update(deltaTime: number): this {
    deltaTime *= this.timeScale;

    if (this._hosts !== undefined) this._unhostScripted();

    const actions = this._actions,
      nActions = this._nActiveActions,
      time = (this.time += deltaTime),
      timeDirection = Math.sign(deltaTime),
      accuIndex = (this._accuIndex ^= 1);

    // run active actions

    for (let i = 0; i !== nActions; ++i) {
      const action = actions[i];

      action._update(time, deltaTime, timeDirection, accuIndex);
    }

    // update scene graph

    const bindings = this._bindings,
      nBindings = this._nActiveBindings;

    for (let i = 0; i !== nBindings; ++i) {
      bindings[i].apply(accuIndex);
    }

    this._giveLayers();

    return this;
  }

  // Allows you to seek to a specific time in an animation.
  setTime(time: number): this {
    this.time = 0; // Zero out time attribute for AnimationMixer object;
    for (let i = 0; i < this._actions.length; i++) {
      this._actions[i].time = 0; // Zero out time attribute for all associated AnimationAction objects.
      this._actions[i]._loopCount = -1; // Reset previous loops so the given time is counted from the start.
    }

    return this.update(time); // Update used to set exact time. Returns "this" AnimationMixer object.
  }

  // return this mixer's root target object
  getRoot(): any {
    return this._root;
  }

  // free all resources specific to a particular clip
  uncacheClip(clip: AnimationClip): void {
    const actions = this._actions,
      clipUuid = clip.uuid,
      actionsByClip = this._actionsByClip,
      actionsForClip = actionsByClip.get(clipUuid);

    if (actionsForClip !== undefined) {
      // note: just calling _removeInactiveAction would mess up the
      // iteration state and also require updating the state we can
      // just throw away

      const actionsToRemove = actionsForClip.knownActions;

      for (let i = 0, n = actionsToRemove.length; i !== n; ++i) {
        const action = actionsToRemove[i];

        this._deactivateAction(action);

        const cacheIndex = action._cacheIndex as number,
          lastInactiveAction = actions[actions.length - 1];

        action._cacheIndex = null;
        action._byClipCacheIndex = null;

        lastInactiveAction._cacheIndex = cacheIndex;
        actions[cacheIndex] = lastInactiveAction;
        actions.pop();

        this._removeInactiveBindingsForAction(action);
      }

      actionsByClip.delete(clipUuid);
    }
  }

  // free all resources specific to a particular root target object
  uncacheRoot(root: any): void {
    const rootUuid = uuidOf(root),
      actionsByClip = this._actionsByClip;

    for (const actionsForClip of actionsByClip.values()) {
      const action = actionsForClip.actionByRoot.get(rootUuid);

      if (action !== undefined) {
        this._deactivateAction(action);
        this._removeInactiveAction(action);
      }
    }

    const bindingsByRoot = this._bindingsByRootAndName,
      bindingByName = bindingsByRoot.get(rootUuid);

    if (bindingByName !== undefined) {
      for (const binding of bindingByName.values()) {
        binding.restoreOriginalState();
        this._removeInactiveBinding(binding);
      }
    }
  }

  // remove a targeted clip from the cache
  uncacheAction(clip: AnimationClip | string, optionalRoot?: any): void {
    const action = this.existingAction(clip, optionalRoot);

    if (action !== null) {
      this._deactivateAction(action);
      this._removeInactiveAction(action);
    }
  }
}

/** three's Clock (deprecated there since r183 for Timer; it says so when made). */
export class Clock {
  declare autoStart: boolean;
  declare startTime: number;
  declare oldTime: number;
  declare elapsedTime: number;
  declare running: boolean;

  constructor(autoStart = true) {
    this.autoStart = autoStart;

    this.startTime = 0;

    this.oldTime = 0;

    this.elapsedTime = 0;

    this.running = false;

    warn("Clock: This module has been deprecated. Please use THREE.Timer instead."); // @deprecated, r183
  }

  start(): void {
    this.startTime = performance.now();

    this.oldTime = this.startTime;
    this.elapsedTime = 0;
    this.running = true;
  }

  stop(): void {
    this.getElapsedTime();
    this.running = false;
    this.autoStart = false;
  }

  getElapsedTime(): number {
    this.getDelta();
    return this.elapsedTime;
  }

  getDelta(): number {
    let diff = 0;

    if (this.autoStart && !this.running) {
      this.start();
      return 0;
    }

    if (this.running) {
      const newTime = performance.now();

      diff = (newTime - this.oldTime) / 1000;
      this.oldTime = newTime;

      this.elapsedTime += diff;
    }

    return diff;
  }
}

/** The time of a frame loop: call `update()` once a frame, then read `getDelta()` / `getElapsed()` (seconds). */
export class Timer {
  declare _previousTime: number;
  declare _currentTime: number;
  declare _startTime: number;
  declare _delta: number;
  declare _elapsed: number;
  declare _timescale: number;
  declare _document: any;
  declare _pageVisibilityHandler: (() => void) | null;

  constructor() {
    this._previousTime = 0;
    this._currentTime = 0;
    this._startTime = performance.now();

    this._delta = 0;
    this._elapsed = 0;

    this._timescale = 1;

    this._document = null;
    this._pageVisibilityHandler = null;
  }

  connect(document: any): void {
    this._document = document;

    // use Page Visibility API to avoid large time delta values

    if (document.hidden !== undefined) {
      this._pageVisibilityHandler = handleVisibilityChange.bind(this);

      document.addEventListener("visibilitychange", this._pageVisibilityHandler, false);
    }
  }

  disconnect(): void {
    if (this._pageVisibilityHandler !== null) {
      this._document.removeEventListener("visibilitychange", this._pageVisibilityHandler);
      this._pageVisibilityHandler = null;
    }

    this._document = null;
  }

  getDelta(): number {
    return this._delta / 1000;
  }

  getElapsed(): number {
    return this._elapsed / 1000;
  }

  getTimescale(): number {
    return this._timescale;
  }

  setTimescale(timescale: number): this {
    this._timescale = timescale;

    return this;
  }

  reset(): this {
    this._currentTime = performance.now() - this._startTime;

    return this;
  }

  dispose(): void {
    this.disconnect();
  }

  update(timestamp?: number): this {
    if (this._pageVisibilityHandler !== null && this._document.hidden === true) {
      this._delta = 0;
    } else {
      this._previousTime = this._currentTime;
      this._currentTime = (timestamp !== undefined ? timestamp : performance.now()) - this._startTime;

      this._delta = (this._currentTime - this._previousTime) * this._timescale;
      this._elapsed += this._delta; // _elapsed is the accumulation of all previous deltas
    }

    return this;
  }
}

function handleVisibilityChange(this: Timer): void {
  if (this._document.hidden === false) this.reset();
}
