import * as T from "three/webgpu";

type Lookup = Map<T.Node, unknown>;
type Context = { overrideNodes?: Lookup };
// The current context of a build is missing in the declarations of r188.
type Builder = T.NodeBuilder & { context: Context; setContext(context: Context): void };

/** What stands in for an overridden node, with the overrides still made on demand. Three r188 merges the context of a
 * replacement into a plain Map, which has only the entries asked for so far. A light list resolved that way lost the
 * traced shadows of its lights: their shadow nodes do not exist until the list is built. */
export class KeepLookup extends T.ContextNode<unknown> {
  private lookup?: Lookup;
  private readonly make: (entries: Lookup) => Lookup;

  constructor(node: T.Node, make: (entries: Lookup) => Lookup) {
    super(node as T.Node<unknown>);
    this.make = make;
  }

  private within<R>(builder: T.NodeBuilder, build: () => R): R {
    const b = builder as Builder, outer = b.context;
    // The same callbacks in every stage of a build: Three keeps what each returned.
    this.lookup ??= this.make(outer.overrideNodes ?? new Map());
    b.setContext({ ...outer, overrideNodes: this.lookup });
    try { return build(); } finally { b.setContext(outer); }
  }

  override setup(builder: T.NodeBuilder) { return this.within(builder, () => super.setup(builder)); }
  override analyze(builder: T.NodeBuilder) { this.within(builder, () => super.analyze(builder)); }
  override generate(builder: T.NodeBuilder, output?: string | null) { return this.within(builder, () => super.generate(builder, output)); }
}
