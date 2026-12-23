// A stream texture's picture, from a texture on the same device to its place in the texture pages (gpu/stream.rs):
// `texpack::patch` on the GPU. Each level is drawn into a scratch texture of the place's padded size.

struct Place {
    // The content's size in the page, the gutter's width, 1 where the texture wraps.
    size: vec2<f32>,
    gutter: f32,
    wrap: f32,
}

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var linear: sampler;
@group(0) @binding(2) var<uniform> place: Place;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
    return vec4<f32>(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0);
}

// Level 0: the content, and the gutters around it folded from it.
@fragment fn picture(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
    var t = floor(p.xy) - place.gutter;
    if place.wrap > 0.5 {
        t = t - floor(t / place.size) * place.size;
    } else {
        t = clamp(t, vec2<f32>(0.0), place.size - 1.0);
    }
    return textureSampleLevel(source, linear, (t + 0.5) / place.size, 0.0);
}

// The levels after it: the box filter of the level above.
@fragment fn halve(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
    let t = 2 * vec2<i32>(p.xy);
    return 0.25 * (textureLoad(source, t, 0) + textureLoad(source, t + vec2<i32>(1, 0), 0)
        + textureLoad(source, t + vec2<i32>(0, 1), 0) + textureLoad(source, t + vec2<i32>(1, 1), 0));
}
