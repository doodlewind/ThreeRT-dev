// The view's side of animations.ts: it draws what the page plays, and says what becomes of the animations of its styles.
import { CSS_EVENTS, written, type Found, type Play, type Played } from "./animations.ts";

interface View {
  node(id: number): Element | undefined;
  id(el: Element): number;
  send(message: object): void;
  /** What the page says of its files, as the view finds them. */
  files(said: string): string;
}
const LASTS = /^(?:forwards|both)$/, STARTS = /^(?:backwards|both)$/;

export function installPlays({ node, id, send, files }: View) {
  // --- those of the page
  // The page says when one is over. Until then it stays as it was at its end, or the element would be seen as it is
  // without the animation before the page has done what it does then.
  const made = new Map<number, { el: Element; play: Animation; said: Play }>();
  const kept = ({ timing, rate = 1 }: any) => timing.endDelay > 0 ? timing.fill : rate < 0 || STARTS.test(timing.fill) ? "both" : "forwards";
  function stand(play: Animation, { at = 0, rate = 1, paused }: Play) {
    play.playbackRate = rate;
    if (paused) play.pause();
    else if (/^(?:paused|idle)$/.test(play.playState)) play.play();
    play.currentTime = at;
  }
  /** One that is there already gets other keyframes. (It keeps its place among those that say the same of an element.) */
  function make(said: Play) {
    const el = node(said.node!), { frames, timing, pseudo, composite } = said as any, before = made.get(said.key)?.play;
    made.delete(said.key);
    if (!el) return before?.cancel();
    try {
      const effect = new KeyframeEffect(el, JSON.parse(files(JSON.stringify(frames))), { ...timing, iterations: Number(timing.iterations), duration: timing.duration === "auto" ? "auto" : Number(timing.duration), fill: kept(said), pseudoElement: pseudo, composite });
      const play = before ?? new Animation();
      play.effect = effect;
      play.persist?.();
      stand(play, said);
      made.set(said.key, { el, play, said });
    } catch { before?.cancel(); /* Keyframes that say nothing to this browser. */ }
  }

  // --- those of the styles
  const theirs = new Map<number, WeakRef<Animation>>(), numbers = new WeakMap<Animation, number>();
  let last = 0;
  const wanted = new Set<string>();
  // One that ends is kept as it was too, if the page wants to know of it. What its styles say of that is in here.
  const primed = new WeakMap<Element, Map<string, { effect: AnimationEffect; fill: FillMode }>>();
  const named = (name: string, pseudo?: string | null) => `${name} ${pseudo ?? ""}`;
  let turn = 0, held: { turn: number; effect: AnimationEffect; fill: FillMode }[] = [];
  function prime(play: Animation) {
    const effect = play.effect as KeyframeEffect | null;
    if (!(play instanceof CSSAnimation) || !effect?.target) return;
    const { fill = "none", iterations } = effect.getTiming();
    if (LASTS.test(fill) || iterations === Infinity) return;
    let own = primed.get(effect.target);
    if (!own) primed.set(effect.target, own = new Map());
    own.set(named(play.animationName, effect.pseudoElement), { effect, fill });
    effect.updateTiming({ fill: fill === "backwards" ? "both" : "forwards" });
  }
  function hear(e: Event) {
    if (!wanted.has(e.type)) return;
    const { animationName, propertyName, elapsedTime: elapsed, pseudoElement: pseudo } = e as AnimationEvent & TransitionEvent, el = e.target as Element, name = animationName ?? propertyName;
    if (e.type === "animationend") {
      const own = primed.get(el), one = own?.get(named(name, pseudo));
      if (one) held.push({ turn: turn + 1, ...one });
      own?.delete(named(name, pseudo));
    }
    send({ type: "animation", event: e.type, node: id(el), name, elapsed, pseudo, turn: ++turn });
  }
  const start = (e: Event) => {
    if (wanted.has("animationend")) for (const play of (e.target as Element).getAnimations({ subtree: !!(e as AnimationEvent).pseudoElement })) prime(play);
  };
  /** Shadow trees keep these events to themselves. */
  function watch(root: Document | ShadowRoot) {
    root.addEventListener("animationstart", start, true);
    for (const type of CSS_EVENTS) root.addEventListener(type, hear, true);
  }
  watch(document);

  return {
    watch,
    /** Does what a message of the page says beside its changes. `anew`: some elements may be others now. */
    heed({ plays = [], listen, heard }: Played, anew: boolean) {
      for (const one of plays) {
        const before = made.get(one.key), other = theirs.get(one.key)?.deref();
        if (!one.node) {
          (before?.play ?? other)?.cancel();
          made.delete(one.key);
        } else if (other) stand(other, one);
        else if (one.frames) make(one);
        else if (before) {
          Object.assign(before.said, one);
          if (one.at === undefined) continue;
          before.play.effect!.updateTiming({ fill: kept(before.said) });
          stand(before.play, one);
        }
      }
      if (anew) for (const [key, { el, play, said }] of made) {
        const now = node(said.node!);
        if (now === el) continue;
        if (now) make({ ...said, at: Number(play.currentTime) });
        else {
          play.cancel();
          made.delete(key);
        }
      }
      if (listen) {
        for (const type of listen) wanted.add(type);
        if (wanted.has("animationend")) document.getAnimations().forEach(prime);
      }
      if (heard === undefined) return;
      for (const { effect, fill } of held.filter((one) => one.turn <= heard)) effect.updateTiming({ fill });
      held = held.filter((one) => one.turn > heard);
    },
    /** Which ones there are of the styles. */
    found(el: Element, deep: boolean): Found[] {
      for (const [key, ref] of theirs) if (!ref.deref()) theirs.delete(key);
      return el.getAnimations({ subtree: deep }).flatMap((play) => {
        const effect = play.effect as KeyframeEffect | null, css = play instanceof CSSAnimation ? play.animationName : undefined;
        if (!effect?.target || css === undefined && !(play instanceof CSSTransition)) return [];
        let key = numbers.get(play);
        if (!key) {
          numbers.set(play, key = --last);
          theirs.set(key, new WeakRef(play));
        }
        const timing: any = effect.getTiming(), pseudo = effect.pseudoElement ?? undefined, own = css !== undefined && primed.get(effect.target)?.get(named(css, pseudo));
        return [{
          key, node: id(effect.target), pseudo, css, transition: play instanceof CSSTransition ? play.transitionProperty : undefined, frames: effect.getKeyframes() as any,
          timing: { ...written(timing), ...(own && own.effect === effect ? { fill: own.fill } : {}) },
          at: play.currentTime as number | null, rate: play.playbackRate, paused: play.playState === "paused",
        }];
      });
    },
  };
}
