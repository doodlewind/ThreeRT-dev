// `ImageData`: the pixels of a picture. A page gets them from a canvas, and a worker from its page.
import { cloneable } from "./clone.ts";
import { DOMExceptionImpl as DOMException } from "./events.ts";

export class ImageData {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
  readonly colorSpace = "srgb";
  get [Symbol.toStringTag]() { return "ImageData"; }
  constructor(a: number | Uint8ClampedArray, b: number, c?: number | object, _settings?: object) {
    if (a instanceof Uint8ClampedArray) {
      const len = a.length;
      const w = b >>> 0;
      if (!len || len % 4 !== 0) throw new DOMException("The input data length is not a multiple of 4.", "InvalidStateError");
      if (!w) throw new DOMException("The source width is zero or not a number.", "IndexSizeError");
      const h = typeof c === "number" ? c >>> 0 : len / 4 / w;
      if (len / 4 / w !== Math.floor(len / 4 / w) || (typeof c === "number" && w * h * 4 !== len)) throw new DOMException("The input data length is not equal to (4 * width * height).", "IndexSizeError");
      this.width = w; this.height = h; this.data = a;
    } else {
      const w = Number(a), h = Number(b);
      if (!Number.isFinite(w) || !Number.isFinite(h)) throw new TypeError("ImageData dimensions must be finite");
      const wi = Math.trunc(w), hi = Math.trunc(h);
      if (!wi || !hi) throw new DOMException("The source " + (wi ? "height" : "width") + " is zero or not a number.", "IndexSizeError");
      this.width = Math.abs(wi); this.height = Math.abs(hi);
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
    }
  }
}

cloneable("ImageData", ImageData, ({ data, width }) => [data, width] as const, ([data, width]) => new ImageData(data, width));
