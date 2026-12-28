// What the materials use of threert-vc4's `compiler/src/tsl.ts`, so that they
// check without its checkout.
declare module "threert-vc4/tsl" {
  export interface Attribute {
    word: number;
    part?: number;
    format: "f32" | "f16" | "i16" | "i16n" | "u8n" | "u8";
    size: number;
    scale?: string;
    offset?: string;
  }
  /** What an app's nodes compute, as plain data. */
  export interface Own { results: Record<string, number[]>; position?: number[]; instanced: boolean }
  export interface Binding {
    readonly count: number;
    readonly textures: { node: { value: import("three").Texture }; normal: boolean }[];
    readonly updates: Set<import("three/webgpu").Node>;
    values(into: Float32Array): void;
  }
  export function own(material: unknown, object: unknown, layout: Layout): { own: Own; binding: Binding };
  export function digest(own: Own): string;
  export interface Layout { words: number; streams?: number[]; attributes: Record<string, Attribute> }
  export interface Nodes {
    name: string;
    layout: Layout;
    position?: unknown;
    clip?: unknown;
    perspective?: boolean;
    color: unknown;
    own?: Own;
    output?: unknown;
    depth?: boolean;
    blend?: "alpha" | "add" | "premultiplied";
    shape?: "triangles" | "lines" | "points";
    pointSize?: unknown;
  }
}
