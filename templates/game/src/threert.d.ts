// What the ThreeRT shells give a game besides three.js (android/examples/README.md).
// The logical screen is 960 × 540 on every device: the canvas, the HUD and
// touch positions share it, and the shell scales it to the display.

interface PocketControl {
  remove(): void;
}
interface PocketPanel extends PocketControl {
  setFill(rgb: number, opacity?: number): void;
  /** Moves the top left corner; the size stays. */
  moveTo(x: number, y: number): void;
}
interface PocketText extends PocketControl {
  setText(text: string): void;
}
interface PocketLabel extends PocketText {
  moveTo(x: number, y: number): void;
}

type PocketInput =
  | { type: "axis"; lx: number; ly: number; rx: number; ry: number }
  | { type: "button"; code: string; down: boolean }
  | { type: "touch"; id: number; phase: "down" | "move" | "up" | "cancel"; x: number; y: number }
  | { type: "suspend" };

interface PocketHooks {
  /** A retained rectangle. Colors are 0xRRGGBB. */
  panel(x: number, y: number, width: number, height: number, rgb: number, radius?: number, opacity?: number): PocketPanel;
  /** One line of text. Slots 0–7 are 13, 14, 16, 18, 21, 26, 32 and 12 px. */
  label(x: number, y: number, width: number, height: number, text: string, slot?: number, rgb?: number, center?: boolean): PocketLabel;
  /** 52 px high. Pressed by a tap or by its controller key ("a", "b", "x", "y"…). */
  button(x: number, y: number, width: number, key: string, text: string, activate: () => void, accent?: number): PocketText;
  /** Input no control claimed: sticks, buttons, touches, and "suspend" when the app goes to the background. */
  onInput(handler: (event: PocketInput) => void): void;
}

interface ThreeRTQualityState {
  gpuLevel: number;
  cpuLevel: number;
  maxGpuLevel: number;
  maxCpuLevel: number;
  renderHeight: number;
  targetFps: number;
  qualityMode: "auto" | "quality" | "performance" | "fixed";
  deviceTier: "low" | "mid" | "high";
  tileBandwidthConstrained: boolean;
  reason: string;
}

interface ThreeRTQualitySpec {
  gpuLevels?: number;
  cpuLevels?: number;
  apply?: (state: ThreeRTQualityState) => void;
  warmup?: (state: ThreeRTQualityState) => Promise<void> | void;
}

interface ThreeRTTrialDriver {
  start: (status: any, pad?: any) => any;
  stop?: (reason: string, status?: any, pad?: any) => void;
}

/** What runs the page (docs/HOSTS.md). Capability ids: contracts/capabilities.ts, or the host's own. */
interface ThreeRTHost {
  readonly id: string;
  readonly platform: "macos" | "ios" | "android" | "linux" | "windows" | "web" | "ps3" | "vita" | "3ds" | "unknown";
  readonly form: "takeover" | "window" | "widget" | "embedded";
  readonly capabilities: readonly string[];
  /** Only in a program that has pages of its own inside: messages to it and from it. */
  post?(value: unknown): void;
  onMessage?(listener: (value: any, data: ArrayBuffer | null) => void): () => void;
}

/** "move": the thing is held there; "press": the page gets the press; "type": the same with the keyboard. */
type WidgetTouch = "none" | "move" | "press" | "type";
interface WidgetRegion { x: number; y: number; width: number; height: number; radius?: number; touch?: WidgetTouch }
interface WidgetGrid { columns: number; rows: number; cells: ArrayLike<number> | string }
interface WidgetMenuItem { id: string; title: string; checked?: boolean; enabled?: boolean; items?: (WidgetMenuItem | "-")[] }
interface WidgetFile { readonly name: string; readonly size: number; arrayBuffer(): Promise<ArrayBuffer> }
interface WidgetEvents {
  /** The pointer came onto the thing or left it. */
  hover: boolean;
  /** The pointer's place, wherever on the screen it is, in the page's pixels. */
  near: { x: number; y: number };
  change: { scale: number; pinned: boolean };
  /** Picked up, put down. */
  drag: boolean;
  /** Files are held over it. */
  over: boolean;
  drop: WidgetFile[];
  /** The id of a menu item. */
  menu: string;
}
/** A page that is a thing on the desktop (docs/WIDGETS.md). */
interface ThreeRTWidget {
  readonly scale: number;
  readonly pinned: boolean;
  readonly hovered: boolean;
  /** The screen without menu bar and Dock, in the page's pixels from the page's upper left corner. */
  readonly screen: { left: number; top: number; right: number; bottom: number } | null;
  /** Where the thing is: regions, a grid (0 none, 1 move, 2 press, 3 type), or a function that is asked. */
  shape(shape: readonly WidgetRegion[] | WidgetGrid | ((x: number, y: number) => WidgetTouch | boolean | null | undefined)): void;
  resize(width: number, height: number): void;
  setScale(value: number): void;
  pin(value: boolean): void;
  moveBy(x: number, y: number): void;
  /** During a press: the thing goes with the pointer until it is let go. */
  pickUp(): void;
  menu(items: (WidgetMenuItem | "-")[]): void;
  /** Frames a second while the page asks for frames; 0 the display's. */
  frameRate(value: number): void;
  on<E extends keyof WidgetEvents>(event: E, listener: (value: WidgetEvents[E]) => void): () => void;
  close(): void;
}

declare const ThreeRT: {
  readonly version: 1;
  readonly host: ThreeRTHost;
  /** Whether the host has a capability here and now: `ThreeRT.has("widget.shape")`. */
  has(capability: string): boolean;
  readonly memory: {
    /** Bytes the page's process takes, or null (capability `memory.footprint`; `memory.footprint.gpu`: with the GPU's). */
    footprint(): number | null;
    /** Bytes of main memory the page can still take, or null (capability `memory.available`). */
    available(): number | null;
    /** Bytes of textures and buffers the GPU can still take, or null (capability `memory.available.gpu`). */
    availableGpu(): number | null;
  };
  /** Only on a host of the form "widget". */
  readonly widget?: ThreeRTWidget;
  readonly device: {
    readonly tier: "low" | "mid" | "high";
    readonly tileBandwidthConstrained: boolean;
    readonly capabilities: readonly string[];
    readonly inputScheme: "touch" | "gamepad" | "keyboard";
  };
  createRenderer(
    options: { prefer: ("raster")[]; fallback: "throw" },
    settings?: { antialias?: boolean },
  ): Promise<import("three/webgpu").WebGPURenderer>;
  extensions: { get(name: "pocket"): { hooks: PocketHooks } | undefined };
  quality: {
    getState(): ThreeRTQualityState;
    register(spec: ThreeRTQualitySpec): ThreeRTQualityState;
    onChange(listener: (state: ThreeRTQualityState) => void): () => void;
    onWarmup(handler: (state: ThreeRTQualityState) => Promise<void> | void): void;
    warmup(): Promise<void>;
  };
  trial: {
    register(driver: ThreeRTTrialDriver): void;
  };
};

/** What the shell knows at launch. `input.scheme` is how this device plays the game: "touch" or "gamepad". */
declare const __boot: { input?: { scheme?: "touch" | "gamepad"; mode?: "touch" | "gamepad" } } | undefined;
