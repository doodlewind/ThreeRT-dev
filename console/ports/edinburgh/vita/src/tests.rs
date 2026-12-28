use super::{city::*, data::asset, walk::*};
/// The lists as the console has them.
fn around(c: &City) -> Around {
    let mut corners = c.still.corners();
    for n in 0..c.still.parts.len() {
        let data = asset(&format!("still{n}")).unwrap();
        assert!(c.still.verify(n, &data));
        assert!(!c.still.verify(n, &[]));
        c.still.take_corners(n, &data, &mut corners);
    }
    let slots = (0..SLOTS).map(|_| &mut *vec![0u16; c.still.longest()].leak()).collect();
    Around::new(c, corners, slots).unwrap()
}
#[test]
fn the_street_and_all_twelve_cameras() {
    let mut w = Walk::load().unwrap();
    let c = City::load().unwrap();
    assert!(c.still.triangles() > 2_000_000);
    println!("the longest list: {} triangles", c.still.longest() / 3);
    let mut around = around(&c);
    let (mut draws, mut reflected) = (Draws::default(), Draws::default());
    for i in 0..12 {
        w.jump(i);
        let cam = Camera::new(w.pose);
        let mirror = cam.mirror(w.plane());
        let walker = c.still.row(cam.eye).is_some() && i < SPAWNS.len();
        let start = std::time::Instant::now();
        loop {
            around.go(&c, cam.eye, true, true, 1. / 30.).unwrap();
            c.select(&cam, &mut around, &mut draws, WALK_BUDGET, ERROR, true);
            c.reflections(&mirror, &around, &mut reflected);
            if !walker || draws.slot.is_some() && reflected.slot.is_some() {
                break;
            }
            assert!(start.elapsed().as_secs() < 5, "no list came");
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        let material = |d: &threert_still::Draw| c.still.blocks[d.block as usize].material as usize;
        assert!(reflected.choice.draws.iter().all(|d| !c.ground[material(d)]));
        if let Some(&[x, y, yaw, pitch]) = SPAWNS.get(i) {
            assert!(w.walkable(x, y));
            assert_eq!(
                [w.pose.eye[0], w.pose.eye[1], w.pose.yaw, w.pose.pitch],
                [x, y, yaw, pitch]
            );
            assert_eq!(w.pose.fov, 66.);
        }
        for d in &draws.choice.draws {
            let b = &c.still.blocks[d.block as usize];
            assert_eq!(d.count % 3, 0);
            assert!(cam.matrix(b.origin, b.unit).iter().all(|x| x.is_finite()));
        }
        println!(
            "view {:2} listed {} after {:?} eye {:?} triangles {} draws {}, mirror {} draws {}",
            i + 1,
            draws.slot.is_some(),
            start.elapsed(),
            w.pose.eye,
            draws.choice.triangles,
            draws.choice.draws.len(),
            reflected.choice.triangles,
            reflected.choice.draws.len(),
        );
        assert!((1..=WALK_BUDGET).contains(&draws.choice.triangles));
        assert!(reflected.choice.triangles <= 33_000);
    }
}
#[test]
fn sprint_obstacles_flight_and_reset() {
    let mut w = Walk::load().unwrap();
    for collision in [false, true] {
        w.jump(4);
        let start = w.pose.eye;
        w.collision = collision;
        for _ in 0..15 {
            w.step(
                Pad {
                    axes: [0., 1., 0., 0.],
                    buttons: R,
                },
                1. / 30.,
            );
        }
        let d = (w.pose.eye[0] - start[0]).hypot(w.pose.eye[1] - start[1]);
        if collision {
            assert!(d < 1.2);
        } else {
            assert!((d - 3.1).abs() < 0.0001);
        }
    }
    w.jump(0);
    let start = w.pose.eye[2];
    w.step(
        Pad {
            buttons: TRIANGLE,
            ..Pad::default()
        },
        1. / 30.,
    );
    for _ in 0..10 {
        w.step(
            Pad {
                buttons: CROSS,
                ..Pad::default()
            },
            1. / 30.,
        );
    }
    assert!(w.flying && w.pose.eye[2] > start + 1.9);
    w.step(
        Pad {
            buttons: START,
            ..Pad::default()
        },
        1. / 30.,
    );
    assert!(!w.flying && w.pose.eye[2] == start);
}

#[test]
fn pad_filter_and_view_buttons_are_edge_triggered() {
    let idle = Pad::read(0, [130, 112, 123, 141]);
    assert_eq!(idle.axes, [0.; 4]);
    assert_eq!(Pad::read(R, [0, 255, 255, 0]).axes, [-1., 1., 1., -1.]);
    let mut w = Walk::load().unwrap();
    let mut press = |button| {
        w.step(idle, 1. / 30.);
        let pad = Pad {
            buttons: button,
            ..idle
        };
        w.step(pad, 1. / 30.);
        w.step(pad, 1. / 30.);
        (w.view, w.flying, w.help)
    };
    assert_eq!(press(LEFT), (6, false, false));
    assert_eq!(press(RIGHT), (0, false, false));
    assert_eq!(press(UP), (7, true, false));
    assert_eq!(press(DOWN), (11, true, false));
    assert_eq!(press(SELECT), (11, true, true));
    assert_eq!(press(SELECT), (11, true, false));
    assert_eq!(press(RIGHT), (0, false, false));
}

#[test]
fn street_plane_keeps_reflected_pixels_aligned() {
    let pose = Pose {
        eye: [-32., 312., 89.],
        yaw: 0.74,
        pitch: -0.21,
        fov: 66.,
    };
    let main = Camera::new(pose);
    let mirror = main.mirror([0.023, -0.014, 87.3]);
    for [x, y] in [[-30., 316.], [-12., 320.], [-22., 352.]] {
        let origin = [x, y, 87.3 + (x + 32.) * 0.023 - (y - 312.) * 0.014];
        let a = main.matrix(origin, 1.);
        let b = mirror.matrix(origin, 1.);
        for i in [3, 7, 11, 15] {
            assert!((a[i] - b[i]).abs() < 0.0001);
        }
    }
}

#[test]
fn flight_stays_within_budget() {
    let city = City::load().unwrap();
    let (mut draws, mut around) = (Draws::default(), around(&city));
    for eye in [[0., 328., 116.], [175., 328., 90.]] {
        for heading in 0..16 {
            let camera = Camera::new(Pose {
                eye,
                yaw: heading as f32 * std::f32::consts::FRAC_PI_8,
                pitch: -0.28,
                fov: 66.,
            });
            around.go(&city, eye, true, false, 1. / 30.).unwrap();
            city.select(&camera, &mut around, &mut draws, AIR_BUDGET, ERROR, true);
            assert!(draws.slot.is_none());
            assert!(draws.choice.triangles <= AIR_BUDGET);
            let drawn: u32 = draws.choice.draws.iter().map(|d| d.count / 3).sum();
            assert_eq!(drawn, draws.choice.triangles);
        }
    }
}

#[test]
fn rejects_bad_binary_values() {
    use crate::data::Reader;
    assert!(Reader(&[0, 0]).word().is_err());
    assert!(Reader(&f32::INFINITY.to_le_bytes()).scalar().is_err());
    assert!(Reader(b"ECT3").version(b"ECT2").is_err());
    assert!(Reader(b"pad").finish().is_err());
}

/// Light of an afternoon and of a rainy night, as aot/light.ts makes it.
const DAY: [f32; 19] = [
    0.289048, 0.448611, 0.769267, 1.35844, 1.26536, 1.24582, 7.30446, 4.05056, 2.70053, 11.0825,
    6.14563, 4.09733, 0.365274, 0.432094, 0.593166, 0.00240509, 0.526307, 0.863044, 1.69573,
];
const NIGHT: [f32; 19] = [
    0.009555, 0.019338, 0.044363, 0.022497, 0.033067, 0.069015, 0., 0., 0., 0., 0., 0., 0.008491,
    0.015191, 0.033755, 0.00997, 0.016318, 0.036051, 0.097613,
];
fn at_hour(walk: &mut Walk, hour: f32, light: &[f32; 19]) {
    walk.classic = false;
    walk.state[16] = hour;
    walk.state[LIGHT..].copy_from_slice(light);
}

#[test]
fn walking_sun_probes_and_switches_are_independent() {
    use crate::lighting::{Air, Field};
    let field = Field::load().unwrap();
    let mut walk = Walk::load().unwrap();
    at_hour(&mut walk, 11., &DAY);
    let day = Air::new(&walk, 1.);
    at_hour(&mut walk, 23., &NIGHT);
    let dark = Air::new(&walk, 3.);
    // The picture adapts to the night by less than it is darker.
    assert!(dark.sky[1] < day.sky[1] * 0.25);
    assert!(day.sun[0] > 0.5 && dark.sun == [0.; 3]);
    assert_eq!((day.hours, dark.hours), ([1., 0.], [0., 1.]));
    assert_eq!(dark.lamps, [0., 0.]);
    walk.state[21] = 1.;
    let solo = Air::new(&walk, 3.);
    assert_eq!(solo.lamps, [1., 0.]);
    walk.state[20] = 1.;
    let lit = Air::new(&walk, 3.);
    assert_eq!(lit.lamps, [1., 1.]);
    let mut local = 0;
    let mut street = 0;
    for lamp in &field.lamps {
        let p = lamp.at;
        let [base, a, b] = [&dark, &solo, &lit].map(|air| field.on(p, 1.2, air));
        local += usize::from(a.sky[0] > base.sky[0] * 1.05);
        street += usize::from(b.sky[0] > a.sky[0] * 1.05);
        for value in b.sky.into_iter().chain(b.ground).chain(b.key) {
            assert!(value.is_finite() && value >= 0.);
        }
        assert!((0.0..=1.0).contains(&b.shade));
    }
    assert!(
        local >= 1 && street >= 10,
        "active lamp pools {local}, {street}"
    );
    for pos in [
        [-1000., -1000., 0.],
        [2000., 470., 90.],
        [-45.26, 352.3, 83.18],
    ] {
        let shares = field.at(pos);
        assert!([0, 1, 2, 5, 6, 7, 8, 9].iter().all(|&k| (0.0..=1.0).contains(&shares[k])));
        assert!(shares.iter().all(|v| v.is_finite() && *v >= 0.));
        assert!(field.ground(pos[0], pos[1]).0.is_finite());
    }
}

/// The light behind a grey is what the materials show as that grey.
#[test]
fn the_picture_is_measured_through_the_curve_of_the_materials() {
    use crate::lighting::{meter, FILM};
    let display = |x: f32| (x * (x * (x + 0.3178) + 0.0217).sqrt().recip() * 255.).round() as u8;
    for (light, want) in [(0.103f32, 1.), (0.06, 0.103 / 0.06)] {
        let mut exposure = meter();
        let mut shown = [exposure.gain(); 2];
        for _ in 0..240 {
            exposure.meter(1. / 60., std::iter::repeat_n(display(light * FILM * shown[0]), 576));
            shown = [shown[1], exposure.gain()];
        }
        assert!((exposure.gain() / want).log2().abs() < 0.06, "{light} is shown at {}, not {want}", exposure.gain());
    }
}

#[test]
fn a_hidden_lamp_can_light_a_wall_without_creating_a_new_key() {
    use crate::lighting::{Air, Field};
    let field = Field::load().unwrap();
    let mut walk = Walk::load().unwrap();
    at_hour(&mut walk, 21., &NIGHT);
    let off = Air::new(&walk, 3.);
    walk.state[21] = 1.;
    let on = Air::new(&walk, 3.);
    let mut indirect_only = 0;
    for x in -180..-80 {
        for y in 1160..1260 {
            let pos = [x as f32 * 0.25, y as f32 * 0.25, 85.];
            let samples = field.at(pos);
            if samples[4] < 0.005 && samples[9] > 0.005 {
                let dark = field.on(pos, 1.2, &off);
                let warm = field.on(pos, 1.2, &on);
                let more = [0, 1, 2].map(|k| warm.sky[k] - dark.sky[k]);
                assert_eq!(warm.key, dark.key);
                assert!(more[0] > more[2] && more[2] > 0.);
                indirect_only += 1;
            }
        }
    }
    assert!(indirect_only > 0);
}

/// Everything the street's materials read is there, whichever variant draws it.
#[test]
fn the_materials_fit_the_street() {
    use crate::bundle::{Bundle, Mix, Number, Write};
    use crate::data::Reader;
    let mut b = Bundle::read(&asset("materials").unwrap(), &["unit", "offset", "clip"]).unwrap();
    let mut maps = Vec::new();
    for part in 0.. {
        let Ok(bytes) = asset(&format!("maps{part}")) else {
            break;
        };
        let mut r = Reader(&bytes);
        r.version(b"EMP2").unwrap();
        let (parts, count) = (r.word().unwrap(), r.word().unwrap());
        assert!(part < parts);
        for _ in 0..count {
            let name = r.take(16).unwrap();
            let end = name.iter().position(|&c| c == 0).unwrap();
            maps.push(String::from_utf8(name[..end].to_vec()).unwrap());
            r.take(16).unwrap();
            let size = r.word().unwrap() as usize;
            r.take(size).unwrap();
        }
        r.finish().unwrap();
    }
    // The console makes these itself, and has another HUD.
    maps.extend(["mirror", "moving", "cloth", "hud"].map(String::from));
    let values = vec![1.; b.names.len()];
    for m in &mut b.materials {
        for s in &m.samplers {
            assert!(maps.contains(&b.names[s.map]), "{}: {}", m.name, b.names[s.map]);
        }
        for a in &m.attributes {
            let size = match a.format {
                Number::F32 => 4,
                Number::F16 | Number::I16 | Number::I16N => 2,
                Number::U8 | Number::U8N => 1,
            } * a.size as u16;
            assert!(a.offset + size <= m.strides[a.stream as usize], "{}", m.name);
        }
        m.vertex.compute(&values, Write::All);
        m.fragment.compute(&values, Write::All);
        assert!(m.vertex.numbers.iter().flatten().all(|v| v.is_finite()));
        assert_eq!(&m.vertex.gxp[..4], b"GXP\0");
    }
    for name in ["plain", "road", "road.near", "road.dry", "bed", "car", "hero.4", "body.2"] {
        let m = &b.materials[b.material(name).unwrap()];
        assert!(m.depth && m.mix == Mix::Opaque);
        let stride = m.strides[0] as usize;
        assert!(!["plain", "road", "bed"].contains(&name) || stride == STRIDE);
        // A run of the street's batches shares the pixels' numbers.
        assert!(!m.fragment.moves(), "{name}");
    }
}

#[test]
fn baked_faces_keep_their_uv_islands_through_both_walk_cycles() {
    use crate::data::Reader;
    let bytes = asset("actors").unwrap();
    let mut r = Reader(&bytes);
    r.version(b"EAC5").unwrap();
    let mut seen = [0; 4];
    for _ in 0..16 {
        let role = r.word().unwrap();
        seen[role as usize - 1] += 1;
        r.word().unwrap();
    }
    assert!(seen.iter().all(|n| *n > 0));
    let primary = r.0;
    for role in 0..5 {
        let bytes;
        let mut r = Reader(if role == 0 {
            primary
        } else {
            bytes = asset(&format!("rig{role}")).unwrap();
            &bytes
        });
        let n = r.word().unwrap() as usize;
        let near = r.word().unwrap();
        let clips = [(); 3].map(|_| r.word().unwrap());
        assert_eq!(clips, if role == 0 { [16, 24, 24] } else { [0, 14, 14] });
        assert!((10000..=65535).contains(&n) && near >= 14000 * 3);
        let mut counts = [near; 5];
        for len in &mut counts[1..] {
            *len = r.word().unwrap();
        }
        assert!(counts.windows(2).all(|c| c[0] > c[1] && c[1] % 3 == 0));
        let mut face = Vec::new();
        for (level, count) in counts.into_iter().enumerate() {
            for _ in 0..count / 3 {
                let tri = [(); 3].map(|_| r.u16().unwrap() as usize);
                assert!(tri.iter().all(|idx| *idx < n));
                if level < 2 {
                    face.push(tri);
                }
            }
        }
        let uv = r.take(n * 8).unwrap();
        let coord =
            |data: &[u8], i: usize| i16::from_le_bytes([data[i], data[i + 1]]) as f32 / 8192.;
        // Include the full border of every head in the closest view.
        // The camera can approach from any direction. Its near corners,
        // even at a 64 degree vertical FOV, are within 202 mm of the eye.
        let mut border = vec![false; n];
        for t in &face[..near as usize / 3] {
            if t.iter().any(|&i| uv[8 * i + 7] >= 179) {
                for &i in t {
                    border[i] = true;
                }
            }
        }
        let mut tested = 0;
        for _ in 0..clips.iter().sum::<u32>() {
            let frame = r.take(n * 12).unwrap();
            let _hand = r.vec3().unwrap();
            let _feet = [(); 2].map(|_| r.vec3().unwrap());
            if role == 0 {
                continue;
            }
            for (i, &head) in border.iter().enumerate() {
                if head {
                    let [x, y, z] = [0, 2, 4].map(|j| coord(frame, 12 * i + j) * 1.036);
                    assert!(x.hypot(y) + 0.202 + 0.002 < 0.53);
                    assert!(z + 0.202 + 0.002 < 2.07);
                }
            }
            for &[a, b, c] in &face {
                if coord(frame, 12 * a + 4) < 1.42 {
                    continue;
                }
                tested += 1;
                for (i, j) in [(a, b), (b, c), (c, a)] {
                    let du = (coord(uv, i * 8) - coord(uv, j * 8))
                        .hypot(coord(uv, i * 8 + 2) - coord(uv, j * 8 + 2));
                    if du < 0.07 {
                        continue;
                    }
                    let d = [0, 2, 4]
                        .map(|off| coord(frame, i * 12 + off) - coord(frame, j * 12 + off));
                    let length = d[0].hypot(d[1]).hypot(d[2]);
                    assert!(
                        du <= 4. * (length + 0.002),
                        "role {role} skin edge {length} m spans {du} UV"
                    );
                }
            }
        }
        if role != 0 {
            assert!(tested > 1000 && border.iter().filter(|&&v| v).count() > 1000);
        }
        r.finish().unwrap();
    }
}

#[test]
fn switching_views_consumes_both_buttons_until_release() {
    for last in [SELECT, TRIANGLE, 0] {
        let mut w = Walk::load().unwrap();
        w.classic = false;
        let apply = |w: &mut Walk, raw| {
            if let Some(buttons) = w.route_buttons(raw) {
                if w.classic {
                    w.step(
                        Pad {
                            buttons,
                            ..Pad::default()
                        },
                        1. / 40.,
                    );
                } else {
                    assert_eq!(buttons & (SELECT | TRIANGLE), 0);
                }
            }
        };
        for next in [true, false] {
            for b in [SELECT, SELECT | TRIANGLE, SELECT | TRIANGLE, last, 0] {
                apply(&mut w, b);
                assert!(!w.help);
            }
            assert_eq!(w.classic, next);
            assert!(!w.flying && !w.help);
        }
        assert_eq!(w.stop, 1);
        assert_eq!(w.route_buttons(TRIANGLE), Some(TRIANGLE));
    }
}

#[test]
fn only_release_of_a_single_select_toggles_the_map() {
    for classic in [false, true] {
        let mut w = Walk::load().unwrap();
        w.classic = classic;
        for next in [true, false] {
            for raw in [SELECT, SELECT, 0, 0] {
                let buttons = w.route_buttons(raw).unwrap();
                if classic {
                    w.step(
                        Pad {
                            buttons,
                            ..Pad::default()
                        },
                        1. / 40.,
                    );
                }
                assert_eq!(w.help, if raw == 0 { next } else { !next });
            }
        }
    }
}

#[test]
fn shoulder_combinations_do_not_emit_their_single_actions() {
    for last in [L, CIRCLE, 0] {
        let mut w = Walk::load().unwrap();
        w.classic = false;
        let presses = [L, L | CIRCLE, L | CIRCLE, last, 0].map(|b| w.route_buttons(b).unwrap());
        assert_eq!(presses, [0, 131072, 0, 0, 0]);
        assert_eq!(
            [L, L, 0, 0].map(|b| w.route_buttons(b).unwrap()),
            [0, 0, L, 0]
        );
        assert_eq!(
            [R, R | L, L, 0].map(|b| w.route_buttons(b).unwrap()),
            [R, R | L, 0, 0]
        );
        let reset = [R, R | START, START, 0].map(|b| w.route_buttons(b).unwrap());
        assert_eq!(reset, [R, R | 65536, 0, 0]);
        for mode in [true, false] {
            w.classic = mode;
            for b in [R, R | SELECT, SELECT, 0] {
                let buttons = w.route_buttons(b).unwrap();
                assert_eq!(buttons & SELECT, 0);
                if mode {
                    w.step(
                        Pad {
                            buttons,
                            ..Pad::default()
                        },
                        1. / 40.,
                    );
                }
            }
            assert_eq!(w.rate, mode);
            assert!(!w.help);
        }
    }
}
