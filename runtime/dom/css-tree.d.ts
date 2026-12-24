// The parts of css-tree that the runtime takes. (It brings no types.)
declare module "css-tree/tokenizer" {
  export function tokenize(source: string, token: (type: number, from: number, to: number) => void): void;
  export const tokenTypes: Record<"Ident" | "Function" | "AtKeyword" | "String" | "BadString" | "Url" | "BadUrl" | "Delim" | "Number" | "Percentage" | "Dimension" | "WhiteSpace"
    | "CDO" | "CDC" | "Colon" | "Semicolon" | "Comma" | "LeftSquareBracket" | "RightSquareBracket" | "LeftParenthesis" | "RightParenthesis"
    | "LeftCurlyBracket" | "RightCurlyBracket" | "Comment", number>;
}
declare module "css-tree" {
  interface CssNode { type: string; children?: Iterable<CssNode> | null; [key: string]: any }
  export function parse(source: string, options: { context: string; onParseError?(error: Error): void }): CssNode;
  export function walk(node: CssNode, enter: (node: CssNode) => void): void;
  export const lexer: {
    getProperty(name: string): object | null;
    matchProperty(name: string, value: CssNode): { error: Error | null };
  };
}
declare module "css-tree/utils" {
  export const ident: { encode(name: string): string };
}
