@group(0) @binding(0) var<uniform> cars: array<vec4f, 4>;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
    let triangle = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
    return vec4f(triangle[i], 0, 1);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let p = vec2u(pos.xy);
    let car = cars[p.y / 32u];
    let dx = pos.x - car.x;
    let dy = abs(f32(p.y % 32u) - 15.5);
    var rgb = vec3f(0.09, 0.12, 0.18);
    if dy > 15.0 && p.x % 12u < 7u {
        rgb = vec3f(0.55);
    }
    if p.x >= 236u && p.x < 248u && (p.x / 4u + p.y / 4u) % 2u == 0u {
        rgb = vec3f(0.95);
    }
    if abs(abs(dx) - 7.0) < 3.0 && dy <= 8.0 {
        rgb = vec3f(0.02);
    }
    if abs(dx) <= 11.0 && dy <= 6.0 {
        rgb = car.yzw;
        if abs(dx) <= 5.0 && dy <= 4.0 {
            rgb = vec3f(0.03, 0.06, 0.09);
        }
        if dx > 9.0 && dy > 3.0 {
            rgb = vec3f(1, 0.95, 0.75);
        }
        if dy < 1.0 {
            rgb = vec3f(1);
        }
    }
    return vec4f(rgb, 1);
}
