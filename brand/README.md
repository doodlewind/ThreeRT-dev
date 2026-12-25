# The mark

<img src="../site/brand/mark.svg" width="120" alt="ThreeRT's mark"> <img src="../site/brand/mark-moving.svg" width="120" alt="The mark in the middle of its turn">

"Three bounces": three.js's triangle, and inside it the closed path of light that bounces off its three edges. The path
is light, so it is a line at every size and never a filled triangle. When the mark moves, the bounces slide along the
edges and the path leaves afterimages.

[`mark.ts`](mark.ts) is the only place that says what the mark looks like: the triangle, the widths, the colours, the
turn. Everything else is written from it:

```sh
npm run brand                   # write every file that holds the mark (brand/build.ts lists them)
node brand/build.ts --check     # say which are not up to date; npm test does it too
```

| You need it | Take |
|---|---|
| on a page or in a document | a file of [`site/brand/`](../site/brand): `mark.svg` from about 40 px, `mark-small.svg` below, `mark-light.svg` on a light page, `mark-mono.svg` in the text's colour, `lockup.svg` with the name, `mark-moving.svg` for the turn in a still picture |
| turning on a page | [`live.ts`](live.ts), as `site/js/mark.js` (a module) or `site/brand/mark.js` (a classic script) |
| in TypeScript | `import { MARK, SMALL, COLOR, turning } from "brand/mark.ts"` |
| in Java, Swift, C# or Objective-C | `MarkShape`, written into each client by [`native.ts`](native.ts) |
| in a new place | a line in `FILES` of [`build.ts`](build.ts) |

Do not copy the path into another file: `npm test` looks for its numbers in the whole repository and fails.

## Other repositories

A repository that shows the mark lists its copies in a `brand.json` at its root: on the left its own file, on the right
one of `site/brand/`, or the path of a `MarkShape`:

```json
{ "files": { "public/favicon.svg": "favicon.svg", "app/MarkShape.swift": "macos/ThreeRT/MarkShape.swift" } }
```

```sh
node <ThreeRT>/brand/sync.ts .            # write them
node <ThreeRT>/brand/sync.ts . --check    # fail if one differs, or if the mark is drawn anywhere else
```

The tool needs only Node, so a workflow can run the check from a sparse checkout:

```yaml
- uses: actions/checkout@v7
- uses: actions/checkout@v7
  with: { repository: meshy-dev/ThreeRT, path: .threert, sparse-checkout: "brand\nsite/brand" }
- run: node .threert/brand/sync.ts . --check
```

## Pictures with the mark in them

The share card, the README's picture and GitHub's social preview are screenshots of the landing page, whose bar has the
lockup: `bun site/tools/card.ts` takes them again when the mark changes.
