# Desk Clock

A clock on the desktop: a three.js page without a window around it. `threert` builds it into an app for the Mac.

```sh
npm install              # editor types only; the runtime brings three.js
threert run macos        # builds it and puts it on the desktop
threert build macos      # build/macos/Desk Clock.app
threert check            # which hosts it fits
```

Hold its brass ring to move it. A click on the dial makes it dark or light. A right click has the
second hand, the dial, the size, and quit.

| | |
| --- | --- |
| `threert.json` | Name, id, version, icon, the page's size, and what it needs of its host |
| `src/main.ts` | The clock: the scene, where it is on the desktop (`region`), its menu, one frame a second |
| `src/threert.d.ts` | Types for `ThreeRT` and `ThreeRT.widget` |
| `icon.png` | The app's icon, square |

## Make it yours

1. Set `name` and `id` in `threert.json`. The id is permanent once somebody has the app: its settings are kept by it.
2. Replace the scene. Keep the canvas clear (`alpha: true`, clear alpha 0) and say where the thing is with
   `ThreeRT.widget.shape`; the rest of the page is the desktop's.
3. Draw when something changed, not all the time: a widget is on somebody's desktop all day.
4. `viewport` in `threert.json` is the page's size in its own pixels. The person chooses how large it is on the screen.

Everything a widget can do: [docs/WIDGETS.md](https://github.com/meshy-dev/ThreeRT/blob/main/docs/WIDGETS.md).
