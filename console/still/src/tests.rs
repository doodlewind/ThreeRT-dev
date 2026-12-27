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
                runs.push(Run { made, into, block: 0, material: 0, first, count, center: [(a + b) / 2.0, 0.0, 0.0], half: [(b - a) / 2.0, 0.0, 0.0], under: 0, shown: count / 3 });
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
        blocks: vec![Block { origin: [0.0; 3], unit: 1.0, material: 0, part: 0, vertices: 0, indices: 16, count: 1 }],
        stride: 16,
        parts: vec![16 + first * 2],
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
    assert_eq!(choice.draws, [Draw { block: 0, first: 0, count: 16 * 192, near: 0.0, buried: false }]);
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
    assert!(Still::read(b"STL2").is_err());
    assert!(Still::read(&[b"STL2".as_slice(), &[255; 64]].concat()).is_err());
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
    let list = still.unpack((1, 0), 5, &file[48..72], &corners, &mut out).unwrap();
    assert_eq!((list.key, list.slot, list.triangles), ((1, 0), 5, 12));
    let mut wanted: Vec<u16> = (3 * 192..3 * 192 + 33).collect();
    wanted.extend([6, 7, 8]);
    assert_eq!(out[..36], wanted);
    // Both runs, the fourth alone, none.
    let mut choice = Choice::default();
    still.pick(&list, ALL, [0.0; 3], &mut choice);
    assert_eq!((choice.triangles, choice.draws.len()), (12, 1));
    still.pick(&list, &[[1.0, 0.0, 0.0, -2.0]], [0.0; 3], &mut choice);
    assert_eq!(choice.draws, [Draw { block: 0, first: 0, count: 33, near: 9.0, buried: false }]);
    still.pick(&list, &[[1.0, 0.0, 0.0, -5.0]], [0.0; 3], &mut choice);
    assert!(choice.draws.is_empty());
    // What is cut off or too long says so.
    assert!(still.unpack((1, 0), 0, &file[48..70], &corners, &mut out).is_err());
    assert!(still.unpack((1, 0), 0, &file[48..72], &corners, &mut out[..30]).is_err());
    assert!(still.unpack((2, 0), 0, &file[48..72], &corners, &mut out).is_err());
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
