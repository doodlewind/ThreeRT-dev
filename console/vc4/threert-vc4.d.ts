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
  export interface Layout { words: number; attributes: Record<string, Attribute> }
  export interface Nodes {
    name: string;
    layout: Layout;
    clip?: unknown;
    perspective?: boolean;
    color: unknown;
    depth?: boolean;
    blend?: "alpha" | "add" | "premultiplied";
    shape?: "triangles" | "lines" | "points";
    pointSize?: unknown;
  }
}
