// A second game for the tests: the battle of examples/cards, played by a script instead of a hand. The battle is not
// changed for it and does not know about rows of numbers.
import { battle } from "../../../examples/cards/battle.ts";

const names = ["Ember", "Gale", "Bloom", "Titan", "Frost"];
/** What a picture of the battle needs to know, in a shape that stays. */
export const state = { boss: { hp: 0 }, you: { hp: 0, energy: 0 }, hits: 0, held: names.map(() => false), over: false };
export default state;
function show() {
  state.boss.hp = battle.boss.hp;
  state.you.hp = battle.you.hp;
  state.you.energy = battle.you.energy;
  state.hits = battle.hits;
  state.over = !!battle.over;
  names.forEach((name, i) => { state.held[i] = battle.hand.some(c => c.name === name); });
}
show();
/** Plays the dearest card it can pay for, and ends the turn when there is none. False after four battles. */
let turns = 0;
export function step(frame: number) {
  const card = battle.hand.filter(c => battle.can(c)).sort((a, b) => b.cost - a.cost)[0];
  if (card) battle.play(card);
  else { battle.endTurn(); turns++; }
  show();
  return turns < 40 && frame < 1e4;
}
