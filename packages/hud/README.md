# @threert/hud

A game's HUD, written once: two sticks, buttons and a title, as data. `@threert/hud/html` draws it on a page and
`@threert/hud/components` as a tree of PocketJS components, on hosts without a document. Places, fingers and colours are
the same in both. [docs/HUD.md](../../docs/HUD.md) has the mechanism, the field `hud` of `threert.json` and examples.

```sh
node --test packages/hud/test/*.test.ts
npx tsc -p packages/hud
```

`components.tsx` is outside that check: PocketJS's compiler checks it with the app it is built into.
