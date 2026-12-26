// The capability registry: every id ThreeRT defines (docs/HOSTS.md).
//
// An id names one behaviour a page can observe through a public API. It does
// not name hardware, a permission or a device model. An id is registered once
// a host in hosts/ implements it. Two hosts whose pages see the same thing
// share the id; a different guarantee gets another id.
//
// A host contract may list ids this registry does not know. They are that
// host's own (a player's "song.clock"): a project may ask for them, resolution
// against that host checks them, and ThreeRT gives them no other meaning.
//
// Follows PocketJS (pocket-nexus/pocketjs, contracts/spec/capabilities.ts).
// Ids that mean the same there and here are spelled the same.

export const CAPABILITIES = {
  // ---- What the player can do. A title lists the ways it can be played with them (`input`, android/INPUT.md).
  "input.buttons": "a D-pad, face buttons, shoulders and Start",
  "input.analog.left": "a left stick",
  "input.analog.right": "a right stick",
  "input.touch": "contacts on the screen that shows the page",
  "input.touch.auxiliary": "contacts on the second screen; needs display.auxiliary",
  "input.pointer": "a real mouse or trackpad: hover, press, drag, wheel",
  "input.text": "a hardware keyboard",
  "display.auxiliary": "a second screen beside the page",

  // ---- The page's surface
  "display.viewport.live": "the page's size can change while it runs (a resize event)",
  "display.clear": "where the page's canvas is clear, what lies behind shows",
  "frame.demand": "no work between frames: the host runs the page when it asked for a frame, when a timer is due and when something happened",
  "ui.html": "HTML elements above the canvas are drawn and take input",
  "ui.components": "a tree of components that a script makes is laid out, drawn in the scene's own frame and takes input, without a document",

  // ---- What outlives a frame
  "audio.output": "Web Audio reaches a loudspeaker",
  "storage.persistent": "localStorage is there on the next visit",

  // ---- What the page can know of its own weight, and of the room it has (ThreeRT.memory)
  "memory.footprint": "ThreeRT.memory.footprint() says how much memory the page's process takes, as the system counts it",
  "memory.footprint.gpu": "that number has in it what the GPU holds for the page",
  "memory.available": "ThreeRT.memory.available() says how much more main memory the page can take before the system runs short",
  "memory.available.gpu": "ThreeRT.memory.availableGpu() says how much more the GPU can hold before it has to move something out",
  "memory.budget": "ThreeRT.memory.budget() says how much memory the page may plan with in all, where the system tells no limit: an estimate",
  "memory.held": "ThreeRT.memory.held() says how much the page's textures and buffers take, as the runtime counted them",

  // ---- A thing on the desktop (docs/WIDGETS.md, ThreeRT.widget)
  "widget.shape": "the page says where its thing is; the rest of its rectangle belongs to what lies behind",
  "widget.move": "the thing can be picked up and put down; its place is kept",
  "widget.scale": "the person chooses how large the thing is; the page keeps its own pixels",
  "widget.level": "the thing can stay above other windows",
  "widget.menu": "items of the page's own in the thing's context menu",
  "widget.near": "the pointer's place anywhere on the screen, relative to the thing",
  "widget.drop": "files dropped on the thing reach the page",
} as const;

export type KnownCapability = keyof typeof CAPABILITIES;
/** A registered id, or one a host defines for itself. */
export type CapabilityId = KnownCapability | (string & {});

export const CAPABILITY_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;

/** An id that makes no sense without another one. */
export const IMPLIES: Partial<Record<KnownCapability, KnownCapability>> = {
  "input.touch.auxiliary": "display.auxiliary",
  "memory.footprint.gpu": "memory.footprint",
};

/** The ids of a list that nobody can mean: misspelt, or ThreeRT's own prefix with a name it does not define. */
export function unknownCapabilities(ids: readonly string[], hostDefines: readonly string[] = []): string[] {
  return ids.filter(id => !(id in CAPABILITIES) && !hostDefines.includes(id));
}
