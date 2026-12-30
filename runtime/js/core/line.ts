// What a page and a worker of its say to each other, or two workers of which one has started the other. Nothing is shared
// between their engines: a message goes over as text and buffers (clone.ts), and what is said arrives in the same order.
//
// A port that is sent over leaves a `Way` in its place. It passes on what is sent to the port, and what the port sends from
// there arrives where it did before. If that place is a way itself, to a third thread, everything goes on through here.
import { deserialize, serialize } from "./clone.ts";
import { type Arrived, broadcast, End, join, lines, MessagePort, type Place } from "./messages.ts";

/** What stands here for a place in another thread. */
class Way implements Place {
  private here: Place | null = null;
  constructor(private readonly line: Line, readonly id: number) {}
  get far() { return this.here; }
  set far(place: Place | null) {
    this.here = place;
    if (!place) this.line.leave(this.id);
  }
  accept(message: unknown, transfer: unknown[]) { this.line.say(this.id, message, transfer); }
  arrives({ data, ports }: Arrived) { this.accept(data, ports); }
}

export class Line {
  /** By numbers that both sides have for them. */
  private readonly ways = new Map<number, Way>();

  /**
   * @param post takes over the text, and the bytes of the buffers as they are now
   * @param next the numbers of one side are even, those of the other odd
   * @param hears what is done with what is said here, by whom it is said to
   */
  constructor(private readonly post: (text: string, buffers: ArrayBuffer[]) => void, private next: number,
    private readonly hears: Record<string, (message: Arrived) => void>) {
    lines.add(this);
  }

  /** `to`: one of those who hear on the other side, or a way. */
  say(to: string | number, message: unknown, transfer: unknown[] = []) {
    const { value, list, buffers, held } = serialize(message, transfer, true);
    const ways = held.map(() => this.way(this.next += 2));
    this.post(JSON.stringify([to, value, list, ways.map(way => way.id)]), buffers);
    // (Once the other side knows of the way: something may wait to go there.)
    ways.forEach((way, i) => (held[i] as End).leave(way));
  }

  /** What the other side has said. */
  hear(text: string, buffers: ArrayBuffer[]) {
    const [to, value, list, ids] = JSON.parse(text);
    const ports = (ids as number[]).map(id => {
      const end = new End();
      join(end, this.way(id));
      return new MessagePort(end);
    });
    const message = { data: deserialize({ value, list, buffers, held: [] }, ports), ports };
    if (typeof to === "number") this.ways.get(to)?.far?.arrives(message);
    else if (to === "leave") this.left(message.data as number);
    else if (to === "broadcast") broadcast(...message.data as [string, unknown], this);
    else this.hears[to](message);
  }

  private way(id: number) {
    const way = new Way(this, id);
    this.ways.set(id, way);
    return way;
  }

  /** Nobody is left here at the end of a way. */
  leave(id: number) {
    if (this.ways.delete(id)) this.say("leave", id);
  }

  /** Nobody is left there. */
  private left(id: number) {
    const here = this.ways.get(id)?.far;
    this.ways.delete(id);
    if (here) here.far = null;
  }

  /** The other thread is gone. */
  end() {
    lines.delete(this);
    for (const id of [...this.ways.keys()]) this.left(id);
  }
}
