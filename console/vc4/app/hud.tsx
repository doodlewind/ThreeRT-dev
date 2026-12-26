// The showcase under a HUD of components: main.ts has the scenes, `@threert/hud` the
// places of the buttons and the look. tools/build.ts makes main.js of main.ts.
import { mount } from "@pocketjs/framework";
import { Pad, type Hud } from "@threert/hud";
import { HudView } from "@threert/hud/components";
import { showcase } from "./main.js";

showcase.taps = false;
const hud: Hud = {
  // A finger anywhere turns the view, so there is nothing for sticks to do.
  moveLabel: false,
  lookLabel: false,
  title: showcase.title,
  bottom: [
    { label: "Back", icon: "M15 5l-7 7 7 7", run: () => showcase.step(-1) },
    { label: "Turn", icon: "M20 12a8 8 0 1 1-2.5-5.8M20 3v4.500h-4.500", run: () => { showcase.turning = !showcase.turning; }, pressed: () => showcase.turning },
    { label: "Glow", icon: "M12 3v3M12 18v3M3 12h3M18 12h3M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0", run: () => { showcase.glow = !showcase.glow; }, pressed: () => showcase.glow },
    { label: "Next", icon: "M9 5l7 7-7 7", run: () => showcase.step(1) },
  ],
};
const pad = new Pad();
mount(() => <HudView hud={hud} pad={pad} />);
