//! Host-only test of the packed head, hand and umbrella. At a fixed amount
//! of rain, every point of a head triangle during the gait is in the convex
//! hull of its vertices at the fourteen keys, relative to the moving wrist.
//! Check whole ranges of rain by bounding that hull in the umbrella frame.
use super::Canopy;
use crate::city::Vec3;
use crate::data::{asset, Reader};
use crate::lighting::ramp;

fn dot(a: Vec3, b: Vec3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn unit(a: Vec3) -> Vec3 {
    let r = dot(a, a).sqrt();
    a.map(|x| x / r)
}
fn unpack(b: &[u8]) -> Vec3 {
    [0, 2, 4].map(|i| i16::from_le_bytes([b[i], b[i + 1]]) as f32 / 8192.)
}

type Triangle = [(Vec3, Vec3); 3];

fn umbrella() -> Vec<Triangle> {
    let blob = asset("cars").unwrap();
    let mut r = Reader(&blob);
    r.version(b"ERG3").unwrap();
    for part in 0..5 {
        let [n, a, b, c] = [(); 4].map(|_| r.word().unwrap() as usize);
        let vertices = r.take(n * 24).unwrap();
        if part < 4 {
            r.take((a + b + c) * 2).unwrap();
            continue;
        }
        return (0..(a + b + c) / 3)
            .map(|_| {
                [(); 3].map(|_| {
                    let start = r.u16().unwrap() as usize * 24;
                    (unpack(&vertices[start..]), unpack(&vertices[start + 12..]))
                })
            })
            .collect();
    }
    panic!("missing umbrella")
}

fn head(role: usize) -> Vec<(Vec3, Vec3)> {
    let blob = asset(&format!("rig{role}")).unwrap();
    let mut r = Reader(&blob);
    let [n, close, idle, dry, rain, mid, far, mirror, shade] =
        [(); 9].map(|_| r.word().unwrap() as usize);
    assert_eq!([idle, dry, rain], [0, 14, 14]);
    let faces = (0..(close + mid) / 3)
        .map(|_| [(); 3].map(|_| r.u16().unwrap() as usize))
        .collect::<Vec<_>>();
    r.take((far + mirror + shade) * 2).unwrap();
    let uv = r.take(n * 8).unwrap();
    let mut mask = vec![false; n];
    for tri in faces {
        if tri.iter().any(|&j| uv[8 * j + 7] >= 179) {
            for j in tri {
                mask[j] = true;
            }
        }
    }
    let mut keys = Vec::new();
    for _ in 0..dry + rain {
        let frame = r.take(n * 12).unwrap();
        let mut grip = r.vec3().unwrap();
        grip[2] -= 0.055;
        r.take(24).unwrap();
        for (i, &included) in mask.iter().enumerate() {
            if !included {
                continue;
            }
            let p = unpack(&frame[12 * i..]);
            keys.push([0, 1, 2].map(|k| p[k] - grip[k]));
        }
    }
    r.finish().unwrap();
    assert!(keys.len() > 28_000);
    let (a, b) = keys.split_at(keys.len() / 2);
    a.iter().copied().zip(b.iter().copied()).collect()
}

// Candidate separating directions. Failure to separate calls for inspection.
// No fitting, collision tests or mesh reads are needed on the handheld.
const AXES: [Vec3; 11] = [
    [0., 0., 1.],
    [0., 0., -1.],
    [1., 0., 0.],
    [0., 1., 0.],
    [0.5, 0.866, 0.],
    [0.766, 0.643, 0.],
    [0.36, 0., 0.93],
    [0.72, 0.59, 0.38],
    [0.64, 0.53, 0.56],
    [0.43, 0.36, 0.83],
    [0.24, 0.19, 0.95],
];

fn separate(
    vertices: &[(Vec3, Vec3)],
    mesh: &[Triangle],
    t: [f32; 2],
    poses: [Canopy; 2],
) -> Option<usize> {
    let [a, b] = poses;
    let (s, c) = ((a.pitch + b.pitch) * 0.5).sin_cos();
    let (u, v) = ((a.roll + b.roll) * 0.5).sin_cos();
    let axes = AXES.map(unit);
    let mut limit = [f32::NEG_INFINITY; AXES.len()];
    let mut radius2 = 0.0f32;
    for wet in t.map(|x| ramp(x + 0.018, 0., 0.55)) {
        for &(dry, rain) in vertices {
            let [x, y, z] = [0, 1, 2].map(|i| dry[i] + wet * (rain[i] - dry[i]));
            let l = s * x + c * z;
            let q = [c * x - s * z, v * y + u * l, v * l - u * y];
            radius2 = radius2.max(dot(q, q));
            for (h, axis) in limit.iter_mut().zip(axes) {
                *h = h.max(dot(q, axis));
            }
        }
    }
    // Each component and blend factor is monotone. The rotation can move
    // a point from the midpoint frame by at most radius times angle.
    let margin = 0.001;
    let radius = radius2.sqrt();
    let arc = 0.5 * radius * ((a.pitch - b.pitch).abs() + (a.roll - b.roll).abs());
    mesh.iter().position(|face| {
        let ends =
            [a.spread, b.spread].map(|w| face.map(|(p, d)| [0, 1, 2].map(|i| p[i] + w * d[i])));
        // After the dome unfolds, its rim can surround the head. A plane
        // tangent to the enclosing sphere can separate each panel locally.
        let outward = unit([0, 1, 2].map(|k| ends[0].iter().map(|x| x[k]).sum()));
        let clear = |axis, edge| ends.iter().flatten().all(|&p| dot(p, axis) > edge);
        !clear(outward, radius + margin)
            && !axes
                .iter()
                .zip(limit)
                .any(|(&n, h)| clear(n, h + arc + margin))
    })
}

#[test]
fn opening_and_closing_clear_the_entire_head() {
    let mesh = umbrella();
    let cast = asset("actors").unwrap();
    let mut r = Reader(&cast);
    r.version(b"EAC5").unwrap();
    let mut covered = [false; 5];
    for _ in 0..16 {
        let rig = r.word().unwrap() as usize;
        covered[rig] |= r.word().unwrap() != 0;
    }
    assert_eq!(covered, [false, true, true, false, true]);
    for role in (1..=4).filter(|&i| covered[i]) {
        let vertices = head(role);
        for i in 0..160 {
            let t = [i, i + 1].map(|j| j as f32 / 160.);
            let bad = separate(&vertices, &mesh, t, t.map(Canopy::at));
            assert_eq!(bad, None, "rig {role}, opening interval {t:?}");
        }
        // The original motion tipped the shaft over the face while the
        // cloth was still wrapped around it. This must fail the check.
        let t = 0.6;
        let old = Canopy {
            pitch: -0.31,
            roll: 0.24,
            spread: ramp(ramp(t, 0., 1.), 0.49, 1.),
        };
        assert!(separate(&vertices, &mesh, [t; 2], [old; 2]).is_some());
    }
}
