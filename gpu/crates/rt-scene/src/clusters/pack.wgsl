// The driver spreads what it builds over the room that the largest clusters would need. Here each gets a place right
// after the one before it, and is moved there next.
override ALIGNMENT = 128u;

struct Piece { cluster: u32, count: u32, before: u32, pad: u32, address: vec2u, pad2: vec2u }
@group(0) @binding(0) var<storage, read> pieces: array<Piece>;
@group(0) @binding(1) var<storage, read> sizes: array<u32>;
@group(0) @binding(2) var<storage, read_write> places: array<vec2u>;
// Bytes that each piece takes.
@group(0) @binding(3) var<storage, read_write> taken: array<u32>;
// The same places in the order of the build.
@group(0) @binding(4) var<storage, read_write> targets: array<vec2u>;

@compute @workgroup_size(1) fn pack(@builtin(global_invocation_id) id: vec3u) {
  let piece = pieces[id.x];
  var bytes = 0u;
  for (var i = 0u; i < piece.count; i++) {
    let low = piece.address.x + bytes;
    let place = vec2u(low, piece.address.y + select(0u, 1u, low < bytes));
    places[piece.cluster + i] = place;
    targets[piece.before + i] = place;
    bytes += (sizes[piece.before + i] + ALIGNMENT - 1u) / ALIGNMENT * ALIGNMENT;
  }
  taken[id.x] = bytes;
}
