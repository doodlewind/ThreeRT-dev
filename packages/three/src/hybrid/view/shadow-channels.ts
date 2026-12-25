// The shadow mask has four channels in each layer. The first layer holds the first three lights and the occlusion of the
// indirect light, and every further one holds four lights.
const FIRST = 3;

/** The layers for so many lights. */
export const maskLayers = (lights: number) => Math.ceil((lights + 1) / 4);

/** Where a light is among the channels of all layers. */
export const maskChannel = (light: number) => light < FIRST ? light : light + 1;
export const maskChannelWGSL = /* wgsl */ `
fn maskChannel(light: u32) -> u32 { return select(light + 1u, light, light < ${FIRST}u); }
`;
