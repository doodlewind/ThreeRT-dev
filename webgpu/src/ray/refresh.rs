//! A tree that is updated in place keeps the grouping of its last build. Once its triangles have moved
//! away from one another its boxes overlap, and every ray has more of them to test. How far that has gone
//! is hard to tell from outside, so every tree is built again after a number of updates.
use std::cmp::Reverse;

/// With twice as many, rays in a swarm or in a sheet that crumples cost more than building in every frame.
const UPDATES: u32 = 16;

/// Which trees to build although an update would do. Each comes with its updates since its last build, the
/// one of this frame included (none if it is built anyway), and its triangles. Meshes that were made together
/// are due together, so the oldest go first and a frame takes its share of them, or one that is larger.
pub(super) fn due(trees: &[(u32, u64)]) -> Vec<usize> {
    let mut old: Vec<usize> = (0..trees.len())
        .filter(|&i| trees[i].0 >= UPDATES)
        .collect();
    old.sort_by_key(|&i| Reverse(trees[i].0));
    let updated = trees.iter().filter(|tree| tree.0 > 0).map(|tree| tree.1);
    let share = updated.sum::<u64>() / u64::from(UPDATES);
    let mut taken = 0;
    old.into_iter()
        .take_while(|&i| {
            let room = taken == 0 || taken < share;
            taken += trees[i].1;
            room
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The trees built in each frame, for meshes that all move in every frame.
    fn play(triangles: &[u64], frames: usize) -> Vec<Vec<usize>> {
        let mut updates = vec![0; triangles.len()];
        (0..frames)
            .map(|_| {
                updates.iter_mut().for_each(|n| *n += 1);
                let trees: Vec<_> = updates
                    .iter()
                    .copied()
                    .zip(triangles.iter().copied())
                    .collect();
                let built = due(&trees);
                built.iter().for_each(|&i| updates[i] = 0);
                built
            })
            .collect()
    }

    #[test]
    fn a_mesh_alone_is_built_after_a_fixed_number_of_updates() {
        let built: Vec<usize> = play(&[500_000], 64).iter().map(Vec::len).collect();
        assert!(
            built
                .iter()
                .enumerate()
                .all(|(frame, &n)| n == usize::from(frame % 16 == 15))
        );
    }

    #[test]
    fn meshes_made_together_take_turns() {
        let frames = play(&[1000; 48], 160);
        assert!(frames[..15].iter().all(Vec::is_empty));
        assert!(frames[15..].iter().all(|built| built.len() <= 3));
        for mesh in 0..48 {
            let turns: Vec<usize> = (0..160).filter(|&f| frames[f].contains(&mesh)).collect();
            assert!(
                turns[0] < 31 && turns.windows(2).all(|t| t[1] - t[0] == 16),
                "{mesh}: {turns:?}"
            );
        }
    }

    #[test]
    fn neither_large_nor_small_meshes_wait_for_ever() {
        let mut triangles = vec![200; 100];
        triangles.extend([400_000, 300_000]);
        let frames = play(&triangles, 200);
        for mesh in 0..triangles.len() {
            let turns: Vec<usize> = (0..200).filter(|&f| frames[f].contains(&mesh)).collect();
            assert!(
                turns[0] < 32 && turns.windows(2).all(|t| t[1] - t[0] <= 32),
                "{mesh}: {turns:?}"
            );
        }
        let large = |built: &Vec<usize>| built.iter().filter(|&&i| i >= 100).count();
        assert!(frames.iter().all(|built| large(built) <= 1));
    }

    #[test]
    fn nothing_is_due_without_updates() {
        assert!(due(&[]).is_empty());
        assert!(due(&[(15, 10), (1, 10)]).is_empty());
        assert_eq!(due(&[(16, 0), (20, 0)]), [1, 0]);
    }
}
