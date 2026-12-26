// A game's HUD, written once (docs/HUD.md). What it has is data (hud.ts). Where things are, for a wide, a square and a
// tall screen, is arithmetic (layout.ts), and so is what a finger does (pad.ts). html.ts and components.tsx draw it.
export { way, type Hud, type HudAction, type HudWay } from "./hud.ts";
export { arrange, shapeOf, standard, type Layout, type Placed, type PlacedButton, type PlacedStick, type Shape, type View } from "./layout.ts";
export { Pad, type Point } from "./pad.ts";
export { iconPixels } from "./icon.ts";
export { theme } from "./theme.ts";
