use super::*;
use std::sync::Arc;

/// A strip of 16 pieces along x, a metre each, on four levels: two neighbours
/// become one group, whose result has half of their triangles.
fn strip() -> Still {
    let (mut runs, mut groups, mut links) = (Vec::new(), Vec::new(), Vec::new());
    let (mut pieces, mut first): (Vec<(f32, f32, u32)>, u32) = ((0..16).map(|n| (n as f32, n as f32 + 1.0, NONE)).collect(), 0);
    let mut count = 3 * 64;
    let mut size = 0.01;
    while !pieces.is_empty() {
        let mut next = Vec::new();
        for pair in pieces.chunks(2) {
            let into = if pair.len() == 2 { groups.len() as u32 } else { NONE };
            for &(a, b, made) in pair {
                runs.push(Run { made, into, block: 0, material: 0, first, count, center: [(a + b) / 2.0, 0.0, 0.0], half: [(b - a) / 2.0, 0.0, 0.0], shown: count / 3 });
                first += count;
                if made != NONE && into != NONE {
                    links.push([made, into]);
                }
            }
            if let &[(a, _, _), (_, b, _)] = pair {
                groups.push(Group { low: [a, 0.0, 0.0], high: [b, 0.0, 0.0], error: size });
                next.push((a, b, into));
            }
        }
        pieces = next;
        (count, size) = (count / 2 / 3 * 3, size * 2.0);
    }
    let still = Still {
        materials: vec!["stone".into()],
        blocks: vec![Block { origin: [0.0; 3], unit: 1.0, material: 0, stride: 16, part: 0, vertices: 0, indices: 16, count: 1 }],
        parts: vec![16 + first * 2],
        portions: false,
        radians: 0.001,
        seen: vec![u32::MAX, 1],
        runs,
        groups,
        links,
        ground: [[1.0, 0.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0]],
        square: 4.0,
        from: [-8.0, -4.0],
        size: [8, 2],
        table: vec![1, 1, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 1, 0],
        views: Vec::new(),
        entries: Vec::new(),
    };
    assert!(still.check());
    still
}
const ALL: &[[f32; 4]] = &[];
/// The pieces of the strip that a choice covers, each with how often.
fn covered(still: &Still, choice: &Choice) -> [u32; 16] {
    let mut out = [0; 16];
    for d in &choice.draws {
        for r in still.runs.iter().filter(|r| r.first >= d.first && r.first < d.first + d.count) {
            (0..16).filter(|&n| (n as f32 + 0.5 - r.center[0]).abs() < r.half[0]).for_each(|n| out[n] += 1);
        }
    }
    out
}

#[test]
fn covers_everything_once() {
    let still = strip();
    let mut eye = still.eye();
    for x in [-300.0, -20.0, -1.0, 0.0, 3.3, 8.0, 15.99, 40.0, 1e4] {
        still.stand(&mut eye, [x, 1.0, 0.0]);
        for radians in [1e-6, 1e-3, 3e-3, 0.02, 1.0, 1e9] {
            for budget in [0, 100, 300, 500, 10_000] {
                let mut choice = Choice::default();
                still.choose(&eye, &View { planes: ALL, radians, budget, without: &[] }, &mut choice);
                assert_eq!(covered(&still, &choice), [1; 16], "{x} {radians} {budget}");
            }
        }
    }
}
#[test]
fn keeps_to_a_budget_and_no_coarser() {
    let still = strip();
    let mut eye = still.eye();
    still.stand(&mut eye, [2.0, 0.5, 0.0]);
    let mut last = 0;
    for budget in (100..1100).step_by(50) {
        let mut choice = Choice::default();
        still.choose(&eye, &View { planes: ALL, radians: 1e-5, budget, without: &[] }, &mut choice);
        assert!(choice.triangles <= budget, "{} for {budget}", choice.triangles);
        assert!(choice.triangles >= last);
        last = choice.triangles;
    }
    assert_eq!(last, 16 * 64);
}
#[test]
fn finer_where_it_is_near() {
    let still = strip();
    let mut eye = still.eye();
    still.stand(&mut eye, [0.5, 1.0, 0.0]);
    let mut choice = Choice::default();
    still.choose(&eye, &View { planes: ALL, radians: 0.004, budget: u32::MAX, without: &[] }, &mut choice);
    let size = |x: f32| {
        let d = |r: &&Run| (r.center[0] - x).abs() < r.half[0] && choice.draws.iter().any(|d| r.first >= d.first && r.first < d.first + d.count);
        still.runs.iter().find(d).unwrap().half[0]
    };
    assert!(size(0.5) < size(15.5), "{} {}", size(0.5), size(15.5));
}
#[test]
fn leaves_out_what_is_not_in_the_picture() {
    let still = strip();
    let mut eye = still.eye();
    still.stand(&mut eye, [0.0, 1.0, 0.0]);
    let mut choice = Choice::default();
    still.choose(&eye, &View { planes: &[[1.0, 0.0, 0.0, -8.0]], radians: 1e-6, budget: u32::MAX, without: &[] }, &mut choice);
    assert_eq!(covered(&still, &choice)[..7], [0; 7]);
    assert_eq!(covered(&still, &choice)[8..], [1; 8]);
}
#[test]
fn draws_only_what_a_square_sees() {
    let still = strip();
    let mut eye = still.eye();
    // The square of the second row: the first run alone.
    still.stand(&mut eye, [-7.0, 0.0, 1.0]);
    assert!(eye.known());
    let mut choice = Choice::default();
    still.choose(&eye, &View { planes: ALL, radians: 1e-6, budget: u32::MAX, without: &[] }, &mut choice);
    assert_eq!(choice.draws.len(), 1);
    assert_eq!(choice.triangles, 64);
    // Where nobody stood, everything may be seen.
    still.stand(&mut eye, [23.0, 0.0, 1.0]);
    assert!(!eye.known());
    still.choose(&eye, &View { planes: ALL, radians: 1e-6, budget: u32::MAX, without: &[] }, &mut choice);
    assert_eq!(covered(&still, &choice), [1; 16]);
}
#[test]
fn neighbours_are_one_draw() {
    let still = strip();
    let mut eye = still.eye();
    still.stand(&mut eye, [8.0, 0.0, 0.0]);
    let mut choice = Choice::default();
    still.choose(&eye, &View { planes: ALL, radians: 1e-9, budget: u32::MAX, without: &[] }, &mut choice);
    assert_eq!(choice.draws, [Draw { block: 0, first: 0, count: 16 * 192, near: 0.0, behind: false }]);
}
#[test]
fn gets_finer_slowly() {
    let still = strip();
    let mut eye = still.eye();
    still.stand(&mut eye, [2.0, 0.5, 0.0]);
    let mut choice = Choice::default();
    let mut frame = |budget| {
        still.choose(&eye, &View { planes: ALL, radians: 1e-4, budget, without: &[] }, &mut choice);
        choice.radians
    };
    let coarse = frame(200);
    let next = frame(100_000);
    assert!(next < coarse && next > 0.9 * coarse);
    assert!((0..1000).map(|_| frame(100_000)).last().unwrap() < 1.01e-4);
    assert_eq!(frame(200), coarse);
}
#[test]
fn refuses_what_is_cut_off() {
    assert!(Still::read(b"").is_err());
    assert!(Still::read(&MAGIC).is_err());
    assert!(Still::read(&[MAGIC.as_slice(), &[255; 64]].concat()).is_err());
}
#[test]
fn leaves_out_materials_and_counts_what_is_seen() {
    let still = strip();
    let mut eye = still.eye();
    still.stand(&mut eye, [2.0, 0.5, 0.0]);
    let mut choice = Choice::default();
    still.choose(&eye, &View { planes: ALL, radians: 1e-4, budget: 1000, without: &[true] }, &mut choice);
    assert!(choice.draws.is_empty() && choice.triangles == 0);
    let all: u32 = still.runs.iter().map(|r| r.count).sum();
    assert_eq!(still.use_of_parts(), [all as u64 + 192]);
}

/// The strip with lists of two places in two views. Each has the fourth run of the finest level and the first: of those the
/// place's own number of triangles, and one of them.
fn listed() -> (Still, Vec<u8>) {
    let (mut still, mut file) = (strip(), Vec::new());
    still.views = vec!["view".into(), "mirror".into()];
    for n in 0..4u32 {
        let at = file.len() as u32;
        file.extend([3u32, 0].iter().flat_map(|r| r.to_le_bytes()));
        let mask = |some: &dyn Fn(u32) -> bool| (0..64u32).fold(0u64, |m, k| m | (some(k) as u64) << k).to_le_bytes();
        file.extend(mask(&|k| k <= 8 + n));
        file.extend(mask(&|k| k == n));
        still.entries.push(Entry { file: 0, at, runs: 2, bytes: 24, triangles: 10 + n });
    }
    assert!(still.check());
    (still, file)
}
/// Indices that say where they come from.
fn numbered(still: &Still) -> Vec<Vec<u16>> {
    let mut data = vec![0u8; still.parts[0] as usize];
    data[16..].chunks_exact_mut(2).enumerate().for_each(|(n, i)| i.copy_from_slice(&(n as u16).to_le_bytes()));
    let mut corners = still.corners();
    still.take_corners(0, &data, &mut corners);
    corners
}
#[test]
fn a_list_has_the_triangles_that_show() {
    let (still, file) = listed();
    let (corners, mut out) = (numbered(&still), vec![0; still.longest()]);
    assert_eq!(out.len(), 13 * 3);
    let own = |block: u32| corners.get(block as usize).map(Vec::as_slice);
    let list = still.unpack((1, 0), 5, &file[48..72], own, &mut out, 0).unwrap();
    assert_eq!((list.key, list.slot, list.triangles), ((1, 0), 5, 12));
    let mut wanted: Vec<u16> = (3 * 192..3 * 192 + 33).collect();
    wanted.extend([6, 7, 8]);
    assert_eq!(out[..36], wanted);
    // Both runs, the fourth alone, none.
    let mut choice = Choice::default();
    still.pick(&list, ALL, [0.0; 3], &mut choice);
    assert_eq!((choice.triangles, choice.draws.len()), (12, 1));
    still.pick(&list, &[[1.0, 0.0, 0.0, -2.0]], [0.0; 3], &mut choice);
    assert_eq!(choice.draws, [Draw { block: 0, first: 0, count: 33, near: 9.0, behind: false }]);
    still.pick(&list, &[[1.0, 0.0, 0.0, -5.0]], [0.0; 3], &mut choice);
    assert!(choice.draws.is_empty());
    // One triangle of the first run is mostly behind others from there: it comes after all the rest, in a draw of its own.
    let (mut still, mask) = (still, |bits: u64| bits.to_le_bytes());
    let told = [[3, 0, 3 | BEHIND].iter().flat_map(|r: &u32| r.to_le_bytes()).collect(), [0b111_1111_1101, 0b100, 0b10].into_iter().flat_map(mask).collect::<Vec<u8>>()].concat();
    (still.entries[2].runs, still.entries[2].bytes) = (3, told.len() as u32);
    let own = |block: u32| corners.get(block as usize).map(Vec::as_slice);
    let list = still.unpack((1, 0), 5, &told, own, &mut out, 0).unwrap();
    assert_eq!(out[33..36], [579, 580, 581]);
    still.pick(&list, ALL, [0.0; 3], &mut choice);
    assert_eq!(choice.draws, [Draw { block: 0, first: 0, count: 33, near: 0.0, behind: false }, Draw { block: 0, first: 33, count: 3, near: 9.0, behind: true }]);
    let (still, file) = listed();
    // What is cut off or too long says so.
    assert!(still.unpack((1, 0), 0, &file[48..70], own, &mut out, 0).is_err());
    assert!(still.unpack((1, 0), 0, &file[48..72], own, &mut out[..30], 0).is_err());
    assert!(still.unpack((2, 0), 0, &file[48..72], own, &mut out, 0).is_err());
}
#[test]
fn lists_come_in_the_order_they_are_wanted_and_go_when_nobody_has_them() {
    let (still, file) = listed();
    let (corners, still) = (numbered(&still), Arc::new(still));
    let slots = (0..2).map(|_| &mut *vec![0u16; still.longest()].leak()).collect();
    let lists = Lists::new(still.clone(), vec![std::io::Cursor::new(file)], corners, slots).unwrap();
    let wait = |key| {
        for _ in 0..2000 {
            if let Some(list) = lists.get(key) {
                return list;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        panic!("{key:?} did not come");
    };
    lists.want(&[(0, 0), (0, 1)]).unwrap();
    let (first, second) = (wait((0, 0)), wait((0, 1)));
    assert_ne!(first.slot, second.slot);
    // There is no room as long as both are drawn.
    lists.want(&[(1, 0), (0, 0)]).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    assert!(lists.get((1, 0)).is_none());
    let slot = second.slot;
    drop(second);
    lists.want(&[(1, 0), (0, 0)]).unwrap();
    assert_eq!(wait((1, 0)).slot, slot);
    assert!(lists.get((0, 1)).is_none() && lists.get((0, 0)).is_some());
    lists.want(&[(7, 0)]).unwrap();
    drop(first);
    lists.want(&[(7, 0)]).unwrap();
    for _ in 0..2000 {
        if lists.want(&[(7, 0)]).is_err() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    panic!("a place that is not there went unnoticed");
}

/// A row of six blocks, each a portion of its own with three triangles, and a place in the middle of each. A place shows the
/// block it is in and the next one, and in its mirror the block alone.
fn row() -> (Still, Vec<u8>, Vec<u8>) {
    let (mut still, mut file, mut told) = (strip(), Vec::new(), Vec::new());
    (still.runs, still.groups, still.links, still.blocks, still.parts, still.portions) = Default::default();
    still.portions = true;
    for n in 0..6u32 {
        let vertices = 32 + 16 * (n as usize % 3);
        file.resize(n as usize * 4096, 0);
        file.extend(vec![n as u8 + 1; vertices]);
        file.extend((0..9u16).flat_map(|k| (k % (vertices as u16 / 16)).to_le_bytes()));
        still.parts.push(vertices as u32 + 18);
        still.blocks.push(Block { origin: [n as f32 * 4.0, 0.0, 0.0], unit: 1.0, material: 0, stride: 16, part: n, vertices: 0, indices: vertices as u32, count: vertices as u32 / 16 });
        still.runs.push(Run { made: NONE, into: NONE, block: n, material: 0, first: 0, count: 9, center: [n as f32 * 4.0 + 2.0, 0.0, 0.0], half: [2.0; 3], shown: 3 });
    }
    (still.from, still.size, still.table, still.seen) = ([0.0; 2], [6, 1], (1..7).collect(), vec![63; 6]);
    still.views = vec!["view".into(), "mirror".into()];
    for n in 0..6u32 {
        let mut list = |runs: &[u32], masks: &[u8], triangles| {
            still.entries.push(Entry { file: 0, at: told.len() as u32, runs: runs.len() as u32, bytes: runs.len() as u32 * 4 + masks.len() as u32, triangles });
            told.extend(runs.iter().flat_map(|r| r.to_le_bytes()));
            told.extend(masks);
        };
        if n < 5 { list(&[n, n + 1], &[0b111, 0b100], 4) } else { list(&[n], &[0b111], 3) }
        list(&[n], &[0b010], 1);
    }
    assert!(still.check());
    (still, file, told)
}
#[derive(Clone)]
struct Room(Arc<std::sync::Mutex<[Vec<Vec<u8>>; 2]>>);
impl Memory for Room {
    fn vertices(&mut self, slot: usize, bytes: &[u8]) {
        self.0.lock().unwrap()[0][slot] = bytes.to_vec();
    }
    fn indices(&mut self, slot: usize, indices: &[u16]) {
        self.0.lock().unwrap()[1][slot] = indices.iter().map(|&i| i as u8).collect();
    }
}
#[test]
fn a_stream_has_what_shows_from_a_place_and_no_more_than_fits() {
    let (still, file, told) = row();
    assert_eq!((still.portion(), still.place(&[&[0, 1]]), still.place(&[&[1]])), (64, 24, 8));
    assert_eq!((still.nearest([9.0, 0.0, 0.0]), still.nearest([-50.0, 0.0, 9.0]), still.nearest([50.0, 0.0, 0.0])), (2, 0, 5));
    let (still, room) = (Arc::new(still), Room(Arc::new(std::sync::Mutex::new([vec![Vec::new(); 3], vec![Vec::new(); 2]]))));
    let source = std::io::Cursor::new;
    assert!(Stream::new(Arc::new(strip()), source(Vec::new()), vec![], &[&[0]], room.clone(), [1, 1]).is_err());
    let stream = Stream::new(still.clone(), source(file), vec![source(told)], &[&[0, 1]], room.clone(), [3, 2]).unwrap();
    let mut choice = Choice::default();
    for n in [0usize, 1, 3, 5, 4, 0] {
        let place = stream.place(&[(n, 0), ((n + 1) % 6, 0)], |_| None).unwrap();
        assert_eq!(place.key, (n, 0));
        still.pick(&place.lists[0], ALL, [0.0; 3], &mut choice);
        let memory = room.0.lock().unwrap();
        for d in &choice.draws {
            // Its vertices are those of its block, and its indices stay among them.
            let block = &still.blocks[d.block as usize];
            let vertices = &memory[0][place.vertices(block.part).unwrap()];
            assert_eq!(*vertices, vec![d.block as u8 + 1; block.count as usize * 16]);
            assert!(memory[1][place.lists[0].slot][d.first as usize..][..d.count as usize].iter().all(|&i| (i as u32) < block.count));
        }
        assert_eq!(choice.draws.iter().map(|d| (d.block as usize, d.count)).collect::<Vec<_>>(), [(n, 9), (n + 1, 3)][..if n < 5 { 2 } else { 1 }]);
        still.pick(&place.lists[1], ALL, [0.0; 3], &mut choice);
        assert_eq!(choice.draws.iter().map(|d| (d.block as usize, d.count)).collect::<Vec<_>>(), [(n, 3)]);
        // The second view's indices begin behind those of the first.
        assert!(choice.draws[0].first >= place.lists[0].triangles * 3);
    }
    // One that is near will do while the wanted one is on its way.
    let held = stream.place(&[(0, 0)], |_| None).unwrap();
    let other = stream.place(&[(3, 0)], |k| Some(k.0 as f32)).unwrap();
    assert!(other.key.0 == 0 || other.key.0 == 3);
    drop((held, other));
    assert!(stream.report().made >= 5);
    // Two portions for a place that needs two, but somebody has another one that needs one of them.
    let (still, file, told) = row();
    let still = Arc::new(still);
    let stream = Stream::new(still.clone(), source(file), vec![source(told)], &[&[0, 1]], room, [1, 1]).unwrap();
    assert!(stream.place(&[(0, 0)], |_| None).is_err(), "two portions in the room of one");
}

/// A grey picture is measured as what it shows, whatever it was exposed with, and the next ones are as bright as wanted.
#[test]
fn a_picture_adapts_to_its_light() {
    let like = Metering { grey: 0.1, least: 0.75, most: 3.0, brighten: 0.4, dim: 0.16 };
    for late in [1, 2, 4] {
        for (light, want) in [(0.1f32, 1.0f32), (0.06, 0.1 / 0.06), (0.004, 3.0), (2.0, 0.75)] {
            let mut meter = Meter::new(like, late, |v| v * v / 0.4);
            let mut shown = vec![meter.gain(); late];
            let look = |gain: f32| ((light * gain * 0.4).sqrt().min(1.0) * 255.0).round() as u8;
            for n in 0..240 {
                meter.meter(1.0 / 60.0, (0..GLANCE[0] * GLANCE[1]).map(|_| look(shown[0])));
                shown.rotate_left(1);
                shown[late - 1] = meter.gain();
                // It finds a new place at once, and stays.
                assert!(n <= 3 * late || (meter.gain() / want).log2().abs() < 0.08, "{light} is shown at {} after {n}", meter.gain());
            }
            assert!((meter.gain() / want).log2().abs() < 0.08, "{light} is shown at {}, not {want}", meter.gain());
        }
    }
    let seen: std::collections::HashSet<_> = (0..200).flat_map(|n| Meter::places([960, 544], n)).collect();
    assert!(seen.iter().all(|p| p[0] < 960 && p[1] < 544) && seen.len() > 50_000);
}

#[test]
fn words_are_corners_of_quads() {
    let mut app = App::default();
    let quad: Quad = [640.0, 360.0, 320.0, 180.0, 0.25, 0.5, 0.75, 1.0, 1.0, 0.5, 0.0, 1.0];
    app.submit(5, &[quad, quad].concat().iter().flat_map(|v| v.to_ne_bytes()).collect::<Vec<_>>());
    assert_eq!(app.quads, [quad; 2]);
    let mut out = Vec::new();
    letters(&app.quads, &mut out);
    assert_eq!(out.len(), 2 * 4 * LETTER);
    let last = &out[3 * LETTER..4 * LETTER];
    let number = |n: usize| i16::from_le_bytes([last[2 * n], last[2 * n + 1]]) as f32;
    let place = |row: usize| FLAT[4 * row] * number(0) + FLAT[4 * row + 1] * number(1) + FLAT[4 * row + 3];
    // Its low right corner, three quarters of the way across and down.
    assert_eq!(([place(0), place(1)], [number(4), number(5)].map(|v| v / 32000.0), &last[12..]), ([0.5, -0.5], [0.75, 1.0], &[255, 128, 0, 255][..]));
    assert_eq!(corners()[6..12], [4, 5, 6, 6, 5, 7]);
    app.submit(5, &[]);
    assert!(app.quads.is_empty());
}

#[test]
fn a_scripts_numbers_arrive() {
    let bytes = |v: &[f32]| v.iter().flat_map(|v| v.to_ne_bytes()).collect::<Vec<_>>();
    let mut app = App::default();
    app.submit(0, b"p_haze\0p_rows:2\0air\0\0");
    app.submit(2, &bytes(&[1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0]));
    let got: Vec<_> = app.params().map(|(name, v)| (name.to_string(), v)).collect();
    assert_eq!(got, [("haze".into(), [1.0, 2.0, 3.0, 4.0]), ("rows".into(), [5.0, 6.0, 7.0, 8.0]), ("rows:1".into(), [9.0, 0.0, 0.0, 0.0]), ("air".into(), [0.0; 4])]);
    let mut view = [0.0f32; 40];
    (view[0], view[4], view[8]) = (1.0, 1.0, -1.0);
    view[9..15].copy_from_slice(&[10.0, 1.0, 0.0, 90.0, 0.1, 100.0]);
    // One that is cut short changes nothing.
    app.submit(1, &bytes(&view[..20]));
    assert_eq!(app.shot, Shot::default());
    app.submit(1, &bytes(&view));
    let tan = app.shot.tan(2.0);
    assert!((tan[0] - 2.0).abs() < 1e-5 && (tan[1] - 1.0).abs() < 1e-5);
    let seen = |p: Vec3| app.shot.planes(tan).iter().all(|q| q[0] * p[0] + q[1] * p[1] + q[2] * p[2] + q[3] >= 0.0);
    assert!(seen([10.0, 1.0, -5.0]) && seen([19.0, 1.0, -5.0]) && seen([10.0, 5.5, -5.0]));
    assert!(!seen([10.0, 1.0, 5.0]) && !seen([21.0, 1.0, -5.0]) && !seen([10.0, 6.5, -5.0]) && !seen([10.0, -4.5, -5.0]));
    // The matrix and the edges agree, and the sky's place behind everything stays free.
    let matrix = app.shot.matrix(tan, [1.0, 2.0, 3.0], 0.5);
    for p in [[4.0, -7.0, 11.0], [-60.0, 9.0, 31.0], [80.0, 80.0, -80.0], [2.0, 300.0, 40.0]] {
        let clip: [f32; 4] = std::array::from_fn(|row| (0..3).map(|k| matrix[row * 4 + k] * p[k]).sum::<f32>() + matrix[row * 4 + 3]);
        let world = std::array::from_fn(|k| [1.0, 2.0, 3.0][k] + 0.5 * p[k]);
        assert_eq!(seen(world), clip[3] >= 0.0 && clip[0].abs() <= clip[3] && clip[1].abs() <= clip[3], "{p:?} {clip:?}");
        assert!(clip[2] < 0.9981 * clip[3].abs());
    }
    // The other way: a glance at the picture that had this number.
    view[31] = 7.0;
    app.submit(1, &bytes(&view));
    let mut into = [9u8; 8];
    assert_eq!((app.receive(0, &mut into), app.number), (0, 7.0));
    app.see(app.number, [[1, 2, 3], [4, 5, 6]].into_iter());
    assert_eq!((app.receive(0, &mut into), into), (8, [255, 1, 2, 3, 255, 4, 5, 6]));
    assert_eq!((app.receive(1, &mut into[..4]), &into[..4]), (4, &7f32.to_ne_bytes()[..]));
    assert_eq!(app.receive(2, &mut into), 0);
    assert!(!app.leave);
    app.submit(255, &[]);
    assert!(app.leave);
}

/// bodies.bin with one model: two levels of a triangle that has two poses, and its shade.
fn body() -> Vec<u8> {
    let mut out = b"BOD2".to_vec();
    let word = |out: &mut Vec<u8>, n: u32| out.extend(n.to_le_bytes());
    let text = |out: &mut Vec<u8>, s: &str| {
        out.extend((s.len() as u32).to_le_bytes());
        out.extend(s.as_bytes());
        out.resize(out.len().next_multiple_of(4), 0);
    };
    word(&mut out, 1);
    text(&mut out, "0");
    [0.0f32, 1.0, 0.0, 2.0].iter().for_each(|v| out.extend(v.to_le_bytes()));
    word(&mut out, 2);
    [0.0f32, 0.05].iter().for_each(|v| out.extend(v.to_le_bytes()));
    word(&mut out, 2);
    for (material, poses, levels) in [("bent", 2, [[36, 6], [48, 3]]), ("shade", 0, [[48, 3], [48, 3]])] {
        text(&mut out, material);
        [0.5f32, 0.0, 0.0, 0.25].iter().for_each(|v| out.extend(v.to_le_bytes()));
        [12, 0, 3, poses, 56].iter().for_each(|&n| word(&mut out, n));
        levels.as_flattened().iter().for_each(|&n| word(&mut out, n));
    }
    word(&mut out, 56 + 72);
    out.extend([0; 36]);
    [0u16, 1, 2, 2, 1, 0, 0, 1, 2, 0].iter().for_each(|i| out.extend(i.to_le_bytes()));
    out.extend([0; 72]);
    out
}
/// A quarter turn about y, and 10 m along x.
const TURNED: [[f32; 4]; 3] = [[0.0, 0.0, 1.0, 10.0], [0.0, 1.0, 0.0, 0.0], [-1.0, 0.0, 0.0, 0.0]];
fn moving(place: f32, hidden: bool) -> App {
    let mut app = App::default();
    app.models = vec!["0".into()];
    app.nodes = vec![Node { model: 0, pose: None, hidden: [hidden; 2], high: 0.5, matrix: TURNED, value: [[0.0; 4]; 4] }];
    app.nodes[0].matrix[0][3] = place;
    app
}
#[test]
fn a_body_has_the_level_that_its_distance_asks_for() {
    let bytes = body();
    let (bodies, data) = Bodies::read(&bytes).unwrap();
    assert_eq!((bodies.meshes.len(), data.len(), bodies.meshes[1].blends), (2, 128, true));
    let mut out = Vec::new();
    // 5 cm are 1/1000 of 50 m, from the nearest of it: its radius is 2.
    for (place, count) in [(10.0, 6), (51.0, 6), (53.0, 3), (900.0, 3)] {
        bodies.choose(&moving(place, false), [0.0, 1.0, 0.0], &[], 0.001, false, &mut out);
        assert_eq!(out.iter().map(|m| (m.mesh, m.count)).collect::<Vec<_>>(), [(0, count), (1, 3)], "at {place}");
        assert!((out[0].near - (place - 2.0)).abs() < 1e-3);
    }
    // Behind a plane that only x beyond 5 is before.
    let planes = [[1.0, 0.0, 0.0, -5.0]];
    bodies.choose(&moving(2.9, false), [0.0; 3], &planes, 0.001, false, &mut out);
    assert!(out.is_empty());
    bodies.choose(&moving(3.1, false), [0.0; 3], &planes, 0.001, false, &mut out);
    assert_eq!(out.len(), 2);
    bodies.choose(&moving(10.0, true), [0.0; 3], &[], 0.001, false, &mut out);
    assert!(out.is_empty());
}
#[test]
fn a_body_that_bends_says_where_its_poses_are() {
    let bytes = body();
    let (bodies, mut app) = (Bodies::read(&bytes).unwrap().0, moving(10.0, false));
    let rows = |app: &App, mesh: usize| bodies.meshes[mesh].rows(app.pose(&app.nodes[0]));
    // Nothing said is its first pose, and what is stiff has none.
    assert_eq!((rows(&app, 0), rows(&app, 1), app.pose(&app.nodes[0]).shares), (Some([56; 4]), None, [1.0, 0.0, 0.0, 0.0]));
    // What a script says, and a pose too many is the last.
    let mut node = [0.0f32; 32];
    node[1] = 1.0;
    let bytes = |v: &[f32]| v.iter().flat_map(|v| v.to_ne_bytes()).collect::<Vec<_>>();
    app.submit(7, &bytes(&[[0.0; 8], [1.0, 0.0, 1.0, 9.0, 0.5, 0.25, 0.25, 0.0]].concat()));
    app.submit(4, &bytes(&node));
    assert_eq!((rows(&app, 0), app.pose(&app.nodes[0]).shares), (Some([92, 56, 92, 92]), [0.5, 0.25, 0.25, 0.0]));
    node[1] = -1.0;
    app.submit(4, &bytes(&node));
    assert_eq!(app.nodes[0].pose, None);
}
#[test]
fn what_blends_comes_last_and_from_the_back() {
    let bytes = body();
    let (bodies, mut app, mut out) = (Bodies::read(&bytes).unwrap().0, moving(20.0, false), Vec::new());
    app.nodes.push(moving(10.0, false).nodes[0]);
    bodies.choose(&app, [0.0; 3], &[], 0.001, false, &mut out);
    assert_eq!(out.iter().map(|m| (m.node, m.mesh)).collect::<Vec<_>>(), [(1, 0), (0, 0), (0, 1), (1, 1)]);
}
#[test]
fn a_camera_goes_round_a_body_as_that_turns_before_it() {
    let node = moving(10.0, false).nodes[0];
    let shot = Shot { right: [0.6, 0.0, 0.8], up: [0.0, 1.0, 0.0], forward: [0.8, 0.0, -0.6], eye: [1.0, 1.6, -3.0], fov: 50.0, near: 0.1, far: 100.0, ..Default::default() };
    let tan = shot.tan(1.6);
    let clip = |m: [f32; 16], p: Vec3| -> [f32; 4] { std::array::from_fn(|r| m[4 * r] * p[0] + m[4 * r + 1] * p[1] + m[4 * r + 2] * p[2] + m[4 * r + 3]) };
    for p in [[0.0, 0.0, 0.0], [1.0, 0.5, -2.0], [-0.3, 1.7, 0.4]] {
        let (own, there) = (clip(shot.about(&node).matrix(tan, [0.0; 3], 1.0), p), clip(shot.matrix(tan, [0.0; 3], 1.0), node.place(p)));
        own.iter().zip(there).for_each(|(a, b)| assert!((a - b).abs() < 1e-4, "{own:?} {there:?}"));
    }
}
#[test]
fn a_mirror_shows_what_is_above_it_where_it_stands() {
    // Ground that rises towards +x, 0.4 below the origin.
    let n = 1.0f32 / (1.0f32 + 0.01).sqrt();
    let plane = [-0.1 * n, n, 0.0, 0.4 * n];
    let shot = Shot { right: [0.6, 0.0, 0.8], up: [0.0, 1.0, 0.0], forward: [0.8, 0.0, -0.6], eye: [1.0, 1.6, -3.0], fov: 50.0, near: 0.1, far: 100.0, plane, mirror: true };
    let (tan, there) = (shot.tan(1.6), shot.mirrored().unwrap());
    let seen = |s: &Shot, p: Vec3| {
        let m = s.matrix(tan, [0.0; 3], 1.0);
        let r: [f32; 4] = std::array::from_fn(|r| m[4 * r] * p[0] + m[4 * r + 1] * p[1] + m[4 * r + 2] * p[2] + m[4 * r + 3]);
        [r[0] / r[3], r[1] / r[3]]
    };
    let on = |x: f32, z: f32, above: f32| [x - 0.1 * n * above, 0.1 * x - 0.4 + n * above, z];
    // What touches it is at one place in both pictures, and what is above it as far below it.
    for (x, z) in [(6.0, -8.0), (9.0, -7.0), (30.0, -20.0)] {
        let ([a, b], [c, d], [e, f]) = (seen(&shot, on(x, z, 0.0)), seen(&there, on(x, z, 0.0)), seen(&there, on(x, z, 2.0)));
        assert!((a - c).abs() < 1e-4 && (b - d).abs() < 1e-4, "{a} {b}, {c} {d}");
        let [g, h] = seen(&shot, on(x, z, -2.0));
        assert!((e - g).abs() < 1e-4 && (f - h).abs() < 1e-4, "{e} {f}, {g} {h}");
        // Ground that is a little higher than the plane: what stands on it is `lowered` so much, in the picture's height.
        let (high, want) = (0.05, seen(&shot, on(x, z, 0.05))[1] - seen(&there, on(x, z, 0.05))[1]);
        let p = on(x, z, high);
        let far = (0..3).map(|k| (p[k] - shot.eye[k]).powi(2)).sum::<f32>().sqrt();
        assert!((want * 0.5 / (shot.lowered(tan) * high / far) - 1.0).abs() < 0.15, "{want}");
    }
    // From below there is nothing to see in it, nor where nothing mirrors.
    assert!(Shot { eye: [1.0, -1.0, 0.0], ..shot }.mirrored().is_none() && Shot { mirror: false, ..shot }.mirrored().is_none());
}
#[test]
fn a_mirror_has_no_panes_and_nothing_that_hides_from_it() {
    let bytes = body();
    let (bodies, mut app, mut out) = (Bodies::read(&bytes).unwrap().0, moving(20.0, false), Vec::new());
    bodies.choose(&app, [0.0; 3], &[], 0.001, true, &mut out);
    // The coarser level, which the view has from three times as far.
    assert_eq!(out.iter().map(|m| (m.mesh, m.count)).collect::<Vec<_>>(), [(0, 3)]);
    app.nodes[0].hidden = [false, true];
    bodies.choose(&app, [0.0; 3], &[], 0.001, true, &mut out);
    assert!(out.is_empty());
    bodies.choose(&app, [0.0; 3], &[], 0.001, false, &mut out);
    assert_eq!(out.iter().map(|m| m.count).collect::<Vec<_>>(), [6, 3]);
}
#[test]
fn shadows_lie_where_the_script_looks_down_from_above() {
    let bytes = body();
    let (bodies, mut app, mut above) = (Bodies::read(&bytes).unwrap().0, moving(12.0, false), Above::default());
    let bytes = |v: &[f32]| v.iter().flat_map(|v| v.to_ne_bytes()).collect::<Vec<_>>();
    // Nothing without a script that says where.
    above.look(&app, &bodies, 0.001);
    assert!(above.marks.is_empty() && !above.touches([0.0; 3], [100.0; 3]));
    // An eye 2 m over the ground at x = 5, and 20 m around x = 10.
    app.submit(0, b"p_over0\0p_over1\0p_over2\0\0");
    let mut view = [0.0f32; 40];
    (view[9], view[10]) = (5.0, 2.0);
    app.submit(1, &bytes(&view));
    app.submit(2, &bytes(&[0.05, 0.0, 0.0, 0.25, 0.0, 0.0, 0.05, 0.5, 0.0, 1.0, 0.0, 2.0]));
    above.look(&app, &bodies, 0.001);
    // The body before its shade.
    assert_eq!(above.marks.iter().map(|m| m.mesh).collect::<Vec<_>>(), [0, 1]);
    let (node, clip) = (app.nodes[0], |m: [f32; 16], p: Vec3| -> [f32; 4] { std::array::from_fn(|r| m[4 * r] * p[0] + m[4 * r + 1] * p[1] + m[4 * r + 2] * p[2] + m[4 * r + 3]) });
    for p in [[0.0, 0.0, 0.0], [1.0, 0.5, -2.0], [-0.3, 1.7, 0.4]] {
        let (at, own) = (node.place(p), clip(above.matrix(&node, [0.5, 0.0, 0.0], 0.25), [(p[0] - 0.5) * 4.0, p[1] * 4.0, p[2] * 4.0]));
        [(at[0] - 10.0) * 0.1, -at[2] * 0.1, 0.0, 1.0].iter().zip(own).for_each(|(a, b)| assert!((a - b).abs() < 1e-5, "{own:?}"));
    }
    // On the ground beside it, not on a wall above that, nor on ground that is far away.
    assert!(above.touches([14.0, 0.0, 0.0], [0.5; 3]) && !above.touches([14.0, 4.0, 0.0], [0.5; 3]) && !above.touches([30.0, 0.0, 0.0], [0.5; 3]));
    // One that has none, and one that is outside.
    for (place, high) in [(12.0, -1.0), (40.0, 0.0)] {
        app.nodes = moving(place, false).nodes;
        app.nodes[0].high = high;
        above.look(&app, &bodies, 0.001);
        assert!(above.marks.is_empty(), "{place} {high}");
    }
}
#[test]
fn a_material_says_which_programs_draw_it() {
    let look = |name| {
        let Look { view, dry, mirrored, above, near, map } = Look::of(name);
        let text = |name: &Option<String>| name.clone().unwrap_or("-".into());
        [view.unwrap_or("-").into(), dry.unwrap_or("-").into(), text(&mirrored), text(&above), text(&near[0]), text(&near[1]), map.unwrap_or("-").into()].join(" ")
    };
    assert_eq!(look("plain"), "plain plain plain.m - plain.n plain.n -");
    assert_eq!(look("mapped:wall"), "mapped mapped mapped.m - mapped.n mapped.n wall");
    assert_eq!(look("gloss"), "gloss gloss gloss.m - - - -");
    assert_eq!(look("wet"), "wet plain - - wet.n plain.n -");
    assert_eq!(look("mappedwet:road"), "mappedwet mapped - - mappedwet.n mapped.n road");
    assert_eq!(look("mappedbent:coat"), "mappedbent mappedbent mappedbent.m mappedbent.s - - coat");
    assert_eq!(look("shade"), "- - - shade - - -");
    assert_eq!(look("rain"), "rain rain - - - - -");
    assert_eq!(look("water"), "water - - - water.n - -");
}
#[test]
fn bodies_that_lead_nowhere_are_refused() {
    let good = body();
    assert!(Bodies::read(&good[..good.len() - 1]).is_err());
    // An index of a fourth vertex.
    let mut bad = good.clone();
    let last = bad.len() - 72 - 4;
    bad[last] = 3;
    assert!(Bodies::read(&bad).is_err());
    assert!(Bodies::read(b"BOD2\0\0\0\0\0\0\0\0").unwrap().0.meshes.is_empty());
}
#[test]
fn a_game_that_runs_apart_says_what_the_script_asks_for() {
    let mut app = App::default();
    app.far = vec![1, 2, 3, 4, 5];
    // Its head first, then all of it.
    let mut into = [0u8; 5];
    assert_eq!((app.receive(2, &mut into[..2]), into), (2, [1, 2, 0, 0, 0]));
    assert_eq!((app.receive(2, &mut into), into), (5, [1, 2, 3, 4, 5]));
}
/// A ring of the sky at the horizon: `count` cells of two triangles, seen from inside.
fn horizon(count: usize) -> Vec<u8> {
    let mut out: Vec<u8> = [2 * count as u32, 8, 6 * count as u32].iter().flat_map(|v| v.to_le_bytes()).collect();
    for n in 0..count {
        let (s, c) = (n as f32 / count as f32 * std::f32::consts::TAU).sin_cos();
        for y in [0i16, 3200] {
            out.extend([(c * 32000.0) as i16, y, (s * 32000.0) as i16, 0].iter().flat_map(|v| v.to_le_bytes()));
        }
    }
    let at = |n: usize, up: usize| (2 * (n % count) + up) as u16;
    out.extend((0..count).flat_map(|n| [at(n, 0), at(n, 1), at(n + 1, 0), at(n + 1, 0), at(n, 1), at(n + 1, 1)]).flat_map(|n| n.to_le_bytes()));
    out
}
#[test]
fn only_the_sky_near_the_sun_has_its_program() {
    let bytes = horizon(48);
    let dome = Dome::read(&bytes).unwrap();
    assert_eq!((dome.vertices.len(), dome.stride, dome.count, dome.indices.end), (96 * 8, 8, 288, bytes.len()));
    let all = |lists: &[Vec<(u32, u32)>; 2]| lists.iter().flatten().map(|(_, n)| n).sum::<u32>();
    // Twelve triangles are 45 degrees of it. The sun is in the middle of the first of those, and its glare 10 degrees wide.
    let (s, c) = 22.5f32.to_radians().sin_cos();
    let near = dome.split([c, 0.0, s], 10f32.to_radians().cos());
    assert_eq!((&near[0][..], all(&near)), (&[(0, 36)][..], 288));
    // Where it is close to a neighbour that has it too, and all around it when it is as wide as the sky.
    assert_eq!(dome.split([1.0, 0.0, 0.0], 0.99)[0], [(0, 36), (252, 36)]);
    assert_eq!(dome.split([c, 0.0, s], -1.0), [vec![(0, 288)], vec![]]);
    // A sun of which one sees nothing, and one that is on the other side of the world.
    assert_eq!(dome.split([c, 0.0, s], 2.0), [vec![], vec![(0, 288)]]);
    assert_eq!(dome.split([0.0, -1.0, 0.0], 0.99)[0], []);
    assert!(Dome::read(&bytes[..bytes.len() - 1]).is_err());
}
#[test]
fn the_script_says_which_lights_are_on() {
    let mut app = App::default();
    assert_eq!((app.hours(), app.sun()), (0, None));
    app.submit(0, b"p_lit\0p_towards\0\0");
    app.submit(2, &[2.0f32, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.9].iter().flat_map(|v| v.to_ne_bytes()).collect::<Vec<_>>());
    assert_eq!((app.hours(), app.sun()), (2, Some(([0.0, 1.0, 0.0], 0.9))));
}
