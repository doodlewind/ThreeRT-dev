// ThreeRT.widget: a page that is a thing on the desktop, without a window around it (docs/WIDGETS.md).
//
// Events from the host (macos/Widget/Kit): {type:"widget", event, …}
//   state   scale, pinned, screen    after a change, the page's or the person's, and after a move
//   hover   value                    the pointer came onto the thing or left it
//   near    x, y                     the pointer's place in the page's pixels, inside or out ("near" is listened to)
//   ask     x, y                     what the thing is there; answered before the call returns ({op:"answer"})
//   drag    value                    picked up, put down
//   over    value                    files are held over the thing
//   drop    files                    [{id, name, size}]
//   file    id, error?  (+ bytes)    a dropped file that was asked for
//   menu    id
// Messages to the host: {type:"widget", op, …}, sent below. It does what its contract says and leaves the rest.
import type { HostInfo } from '../../runtime/js/core/capabilities.ts';

/** What a press does there: nothing (it is the desktop's), move the thing, reach the page, or also need the keyboard. */
export type Touch = 'none' | 'move' | 'press' | 'type';
const TOUCH: Touch[] = ['none', 'move', 'press', 'type'];
export interface Grid { columns: number; rows: number; cells: ArrayLike<number> | string }
export interface Region { x: number; y: number; width: number; height: number; radius?: number; touch?: Touch }
export interface MenuItem { id: string; title: string; checked?: boolean; enabled?: boolean; items?: (MenuItem | '-')[] }
type Event = 'hover' | 'near' | 'change' | 'drag' | 'over' | 'drop' | 'menu';

/** Regions as a grid of cells of about `step` pixels; a later region lies over an earlier one. */
export function rasterize(regions: readonly Region[], width: number, height: number, step = 6): { columns: number; rows: number; cells: string } {
  const columns = Math.max(1, Math.min(320, Math.ceil(width / step))), rows = Math.max(1, Math.min(320, Math.ceil(height / step)));
  const cells = new Uint8Array(columns * rows), w = width / columns, h = height / rows;
  for (const r of regions) {
    const value = TOUCH.indexOf(r.touch ?? 'move'), radius = Math.min(r.radius ?? 0, r.width / 2, r.height / 2);
    if (value < 0) throw TypeError(`widget.shape: no touch ${r.touch}`);
    const x0 = Math.max(0, Math.floor(r.x / w)), x1 = Math.min(columns, Math.ceil((r.x + r.width) / w));
    const y0 = Math.max(0, Math.floor(r.y / h)), y1 = Math.min(rows, Math.ceil((r.y + r.height) / h));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      // The middle of the cell, measured to the rectangle the corners' circles stand on.
      const px = (x + 0.5) * w, py = (y + 0.5) * h;
      if (px < r.x || px > r.x + r.width || py < r.y || py > r.y + r.height) continue;
      const dx = Math.max(r.x + radius - px, 0, px - (r.x + r.width - radius)), dy = Math.max(r.y + radius - py, 0, py - (r.y + r.height - radius));
      if (dx * dx + dy * dy <= radius * radius || !radius) cells[y * columns + x] = value;
    }
  }
  return { columns, rows, cells: cells.join('') };
}

export function installWidget(state: any, host: HostInfo, post: (message: object) => void) {
  const send = (op: string, more: object = {}) => post({ type: 'widget', op, ...more });
  const heard = new Map<Event, Set<(value: any) => void>>();
  const tell = (event: Event, value: unknown) => { for (const f of [...heard.get(event) ?? []]) f(value); };
  /** Who waits for a file's bytes: every read is answered once, in order. */
  const files = new Map<number, { yes(data: ArrayBuffer): void; no(e: Error): void }[]>();
  let scale = +state.scale || 1, pinned = !!state.pinned, screen = state.screen ?? null, hovered = false;
  let ask: ((x: number, y: number) => Touch | boolean | null | undefined) | undefined, last = '';

  const api = Object.freeze({
    /** Points on the person's screen for each of the page's pixels. */
    get scale() { return scale; },
    get pinned() { return pinned; },
    /** The pointer is on the thing. */
    get hovered() { return hovered; },
    /** The part of the screen without menu bar and Dock, in the page's pixels from the page's upper left corner. */
    get screen(): { left: number; top: number; right: number; bottom: number } | null { return screen && { ...screen }; },
    /**
     * Where the thing is. A list of regions, a grid over the page (0 none, 1 move, 2 press, 3 type), or a function that
     * is asked for a place when the pointer is there. Everything is "move" until the page says.
     */
    shape(shape: readonly Region[] | Grid | typeof ask) {
      if (typeof shape === 'function') { ask = shape; last = ''; send('shape', { ask: true }); return; }
      const grid = Array.isArray(shape) ? rasterize(shape, innerWidth, innerHeight) : shape as Grid;
      const cells = typeof grid.cells === 'string' ? grid.cells : Array.from(grid.cells).join('');
      if (cells.length !== grid.columns * grid.rows || !/^[0-3]+$/.test(cells)) throw TypeError('widget.shape: columns × rows cells of 0 to 3');
      ask = undefined;
      const now = grid.columns + ':' + cells;
      if (now !== last) { last = now; send('shape', { columns: grid.columns, rows: grid.rows, cells }); }
    },
    /** Another size for the page, in its own pixels; its lower edge stays where it is. */
    resize(width: number, height: number) { send('resize', { width: Math.round(width), height: Math.round(height) }); },
    setScale(value: number) { send('scale', { value }); },
    pin(value: boolean) { send('pin', { value: !!value }); },
    /** Moves the thing by the page's pixels. */
    moveBy(x: number, y: number) { send('move', { x, y }); },
    /** During a press: the thing goes with the pointer until it is let go, as if it was held by a "move" place. */
    pickUp() { send('pickup'); },
    /** Items above the host's own (size, pin, quit). `on("menu", id => …)`. */
    menu(items: (MenuItem | '-')[]) { send('menu', { items }); },
    /** Frames a second the host aims for while the page asks for frames; 0 the display's. */
    frameRate(value: number) { send('rate', { value }); },
    close() { send('close'); },
    on(event: Event, listener: (value: any) => void) {
      let set = heard.get(event);
      if (!set) heard.set(event, set = new Set());
      set.add(listener);
      if (event === 'near' && set.size === 1) send('near', { value: true });
      return () => { if (set.delete(listener) && event === 'near' && !set.size) send('near', { value: false }); };
    },
  });

  return {
    api,
    event(e: any, data: ArrayBuffer | null) {
      switch (e.event) {
        case 'state': {
          // (Also after a move, for `screen`.)
          const was = scale + ' ' + pinned;
          scale = +e.scale || scale; pinned = !!e.pinned; screen = e.screen ?? screen;
          if (scale + ' ' + pinned !== was) tell('change', { scale, pinned });
          break;
        }
        case 'ask': {
          const answer = ask?.(e.x, e.y), touch = answer === true ? 'press' : answer || 'none';
          send('answer', { value: Math.max(0, TOUCH.indexOf(touch as Touch)) });
          break;
        }
        case 'hover': hovered = !!e.value; tell('hover', hovered); break;
        case 'near': tell('near', { x: e.x, y: e.y }); break;
        case 'drag': tell('drag', !!e.value); break;
        case 'over': tell('over', !!e.value); break;
        case 'menu': tell('menu', e.id); break;
        case 'drop':
          tell('drop', e.files.map((f: { id: number; name: string; size: number }) => ({ name: f.name, size: f.size,
            arrayBuffer: () => new Promise<ArrayBuffer>((yes, no) => { files.set(f.id, [...files.get(f.id) ?? [], { yes, no }]); send('read', { id: f.id }); }) })));
          break;
        case 'file': {
          const waiting = files.get(e.id)?.shift();
          if (!files.get(e.id)?.length) files.delete(e.id);
          if (e.error || !data) waiting?.no(Error(e.error ?? 'The file cannot be read')); else waiting?.yes(data);
          break;
        }
      }
    },
  };
}
