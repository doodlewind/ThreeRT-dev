// Shared hooks between the DOM (canvas / img elements) and the graphics modules, so the modules stay
// independent: canvases never import a context implementation, they look the factories up here.

/** What a canvas element exposes to the context modules. */
export interface CanvasHost {
  width: number;
  height: number;
  /** Opt-in only for a display-only 2D instrument on a fixed CSS stage. */
  _hudHalfSize?: boolean;
  /** set by a context module when a context is created: tells the UI engine what to draw */
  _setSurface(kind: "2d" | "webgpu", id: number): void;
  /** the current context, if any */
  _context: any;
  /** context modules register a resize callback (canvas.width/height changed) */
  _onResize: ((w: number, h: number) => void) | null;
}

/** What an img element exposes to the image loader. */
export interface ImageHost {
  /** image id in the native image registry (0 = none) */
  readonly _imageId: number;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly complete: boolean;
  /** called by the loader when the image is ready / failed */
  _loaded(id: number, width: number, height: number): void;
  _failed(): void;
}

/** A sheet of the page (runtime/dom/sheets.ts) as the fonts read it. A linked one may still be on its way. */
export interface FontSheet {
  owner: object;
  /** Says when the text is another one. */ key: string;
  /** Where its addresses start from. */ base: string;
  css: string | Promise<string | null>;
}

/** What `document.fonts` (../fonts.ts) has for the DOM. */
export interface PageFonts {
  /** counts the changes to what text is drawn with */
  _version: number;
  /** whether faces are still on their way */
  readonly status: "loading" | "loaded";
  /** set by the DOM: looks at the page's style sheets again */
  _refresh: (() => void) | null;
  /** set by the DOM: the script's own faces have changed */
  _overlay: (() => void) | null;
  /** the page's style sheets in order (runtime/dom/sheets.ts), and how its body reads */
  _sheets(sheets: Iterable<FontSheet>, body: () => string): void;
  /** the script's own faces as `@font-face` rules */
  _rules(): string;
}

export const surfaces = {
  /** "2d" → Canvas 2D factory, "webgpu" → WebGPU canvas context factory */
  contextFactories: new Map<string, (canvas: CanvasHost, attrs: any) => any>(),
  /** False leaves export and callback delivery to the caller. */
  encodeBlob: null as null | ((
    canvas: CanvasHost, callback: (bytes: Uint8Array | undefined, mime: string) => void,
    type: string, quality?: number,
  ) => boolean),
  /** Synchronous export for any supported context or a blank canvas. */
  toDataURL: null as null | ((canvas: CanvasHost, type?: string, quality?: number) => string),
  /** What a 2D canvas shows has another number after every change. */
  version: null as null | ((canvas: CanvasHost) => number | undefined),
  /** start loading `src` into an image element in place of its image `old` (0 = none); with `null` it has none from now on */
  loadImage: null as null | ((img: ImageHost, src: string | null, old: number) => void),
  /** `document.fonts` */
  fonts: null as null | PageFonts,
};
