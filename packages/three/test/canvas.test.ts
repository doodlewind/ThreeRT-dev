import assert from "node:assert/strict";
import test from "node:test";
import { PathTracedRenderer } from "../src/index.ts";
import type { PathEngine } from "../src/index.ts";

test("the canvas the renderer makes in a page is a block, as three.js's renderers make theirs; one it is given is left as it is", () => {
  const page = globalThis as { document?: unknown };
  const made: { tag: string; width: number; height: number; style: Record<string, string> }[] = [];
  const before = page.document;
  // A page, as far as the renderer asks one for a canvas.
  page.document = {
    createElement(tag: string) {
      const element = { tag, width: 0, height: 0, style: {} as Record<string, string> };
      made.push(element);
      return element;
    },
  };
  try {
    const renderer = new PathTracedRenderer({ engine: {} as PathEngine });
    assert.equal(made.length, 1);
    assert.equal(made[0]!.tag, "canvas");
    assert.equal(renderer.domElement, made[0] as unknown);
    assert.equal(made[0]!.style.display, "block");
    renderer.setSize(320, 180);
    assert.deepEqual(made[0]!.style, { display: "block", width: "320px", height: "180px" });
    renderer.dispose();

    const given = { width: 0, height: 0, style: { display: "inline-block" } as Record<string, string> };
    const own = new PathTracedRenderer({ engine: {} as PathEngine, canvas: given as unknown as HTMLCanvasElement });
    assert.equal(made.length, 1);
    assert.equal(given.style.display, "inline-block");
    own.dispose();
  } finally {
    page.document = before;
  }
});
