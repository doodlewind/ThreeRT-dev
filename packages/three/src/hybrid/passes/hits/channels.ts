import { hitIn } from "../../tables/materials/layout.ts";

const row = hitIn("row");
// Set once at the start of each standard surface or coverage evaluation.
// Explicit TSL coordinates bypass this lookup, including texture(..., uv(1)).
export const channelsWGSL = /* wgsl */ `
var<private> uvAddress: u32;
var<private> uvTriangle: u32;
var<private> uvBary: vec2f;
fn setChannels(row: MaterialRow, tri: u32, b: vec2f) {
  uvAddress = select(placeOf(${row.attributes}), 0u, isMarked(${row.attributes}));
  uvTriangle = u32(${row.firstTriangle})+tri;
  uvBary = b;
}
fn uvChannel(uv: vec2f, channel: u32) -> vec2f {
  if (channel == 0u || uvAddress == 0u) { return uv; }
  let id = interpolants[uvAddress-1u][channel-1u];
  if (id == 0u) { return uv; }
  return readAttribute(uvAddress,uvTriangle,uvBary,0u,id-1u).xy;
}
fn channelPixel(channel: u32, pixel: mat2x2f) -> mat2x2f {
  if (channel == 0u || uvAddress == 0u) { return pixel; }
  let id = interpolants[uvAddress-1u][channel-1u];
  if (id == 0u) { return pixel; }
  return columnPixel(uvAddress,uvTriangle,id-1u);
}
`;
