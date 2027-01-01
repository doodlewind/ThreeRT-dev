declare const __rt: { pendingFrames(): number; frameRun(): number };

/** For a page that asks for each of its frames itself. Called once in every draw, it says whether another one follows: the
 * page has asked for it already, or it is one that asks after it has drawn, as in the last frame. */
export function drawsAgain() {
  let last = 0, before = false;
  return () => {
    const run = __rt.frameRun(), asked = __rt.pendingFrames() > 0;
    const again = run > 1 && (run === last || run === last + 1) && (asked || !before);
    last = run;
    before = asked;
    return again;
  };
}
