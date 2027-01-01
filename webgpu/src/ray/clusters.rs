//! Rays meet the clusters of virtual meshes that the camera draws (threert-rt-scene's `clusters`). The transaction gives
//! such a mesh its stand-in, as on any other device, and this goes over it with the clusters.
#[cfg(any(windows, target_os = "linux"))]
use {super::Scene, crate::res::Res};
use crate::{Gpu, State};
#[cfg(any(windows, target_os = "linux"))]
use threert_rt_scene::clusters::{ClusterPool, Instance, View};

/// Numbers of an instance on the list: its slot, its first cluster and how many, the error of the finest one, 1 for a cutout.
pub(crate) const ROW: usize = 5;
/// Three for the eye, `lod_scale`, `threshold`, and 1 for an orthographic camera.
pub(crate) const VIEW: usize = 6;
/// As in packages/three/src/virtual/format.ts.
const CHUNK: usize = 20;

#[cfg(any(windows, target_os = "linux"))]
pub(crate) struct Clusters {
    pool: ClusterPool,
    /// The slots that the last frame has given clusters.
    slots: Vec<u32>,
}

/// Whether the device can do it at all.
pub(crate) fn available(device: &wgpu::Device) -> bool {
    #[cfg(any(windows, target_os = "linux"))]
    return super::can_place(device) && threert_rt_scene::clusters::ClusterApi::of(device).is_some();
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = device;
        false
    }
}

/// The most memory that the clusters of a scene take.
#[cfg(any(windows, target_os = "linux"))]
fn budget() -> u64 {
    let asked = std::env::var("THREERT_RT_CLUSTERS_MB").ok().and_then(|v| v.parse::<u64>().ok());
    asked.unwrap_or(3072) << 20
}

/// From now on the scene has clusters of a pool. False if the device has no use for them.
#[cfg(any(windows, target_os = "linux"))]
pub(crate) fn open(g: &Gpu, st: &mut State, id: u32, vertices: u32, triangles: u32, count: u32) -> Result<bool, String> {
    if !super::can_place(&g.device) {
        return Ok(false);
    }
    let (v, t) = (st.slab.buffer(vertices)?.buf.clone(), st.slab.buffer(triangles)?.buf.clone());
    let Some(Res::RayScene(scene)) = st.slab.get_mut(id) else { return Err("rayClusters: invalid scene".into()) };
    let pool = ClusterPool::new(&g.device, &g.queue, &v, &t, count, budget());
    scene.clusters = pool.map(|pool| Clusters { pool, slots: Vec::new() });
    Ok(scene.clusters.is_some())
}
#[cfg(not(any(windows, target_os = "linux")))]
pub(crate) fn open(_: &Gpu, _: &mut State, _: u32, _: u32, _: u32, _: u32) -> Result<bool, String> {
    Ok(false)
}

#[cfg(any(windows, target_os = "linux"))]
fn scene(st: &mut State, id: u32) -> Option<&mut Clusters> {
    let Some(Res::RayScene(scene)) = st.slab.get_mut(id) else { return None };
    scene.clusters.as_mut()
}

/// `chunks` and `errors` are those of a `Resident`. The errors are as in its file, and count `scale` times.
pub(crate) fn write(g: &Gpu, st: &mut State, id: u32, first: u32, chunks: &[f32], errors: &[f32], scale: f32) -> bool {
    if chunks.len() != errors.len() * CHUNK {
        return false;
    }
    let details: Vec<f32> = chunks
        .as_chunks::<CHUNK>()
        .0
        .iter()
        .zip(errors)
        .flat_map(|(c, error)| [c[8], c[9], c[10], c[11], c[12], c[13], c[14], c[15], error * scale, c[17], 0., 0.])
        .collect();
    #[cfg(any(windows, target_os = "linux"))]
    return scene(st, id).is_some_and(|c| c.pool.write(&g.device, first, &details));
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (g, st, id, first, details);
        false
    }
}

pub(crate) fn discard(st: &mut State, id: u32, first: u32, count: u32) {
    #[cfg(any(windows, target_os = "linux"))]
    if let Some(c) = scene(st, id) {
        c.pool.discard(first, count);
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    let _ = (st, id, first, count);
}

/// Gives the instances on the list their clusters, and takes them from those that are not on it any more. Goes after each
/// build of the scene, and before the rays of each view. Returns the numbers of a frame that is some frames ago.
#[cfg(any(windows, target_os = "linux"))]
pub(crate) fn build(g: &Gpu, st: &mut State, id: u32, view: [f32; VIEW], rows: &[u32]) -> Result<Option<[f64; 6]>, String> {
    let Some(Res::RayScene(old)) = st.slab.get(id) else { return Err("rayClustersBuild: invalid scene".into()) };
    if old.clusters.is_none() || old.tlas.is_none() {
        return Ok(None);
    }
    let (rows, []) = rows.as_chunks::<ROW>() else { return Err("rayClustersBuild: incomplete rows".into()) };
    if !view.iter().all(|v| v.is_finite()) {
        return Err("rayClustersBuild: invalid view".into());
    }
    super::before_build(g, st);
    let Some(Res::RayScene(scene)) = st.slab.get_mut(id) else { unreachable!() };
    let Scene { clusters: Some(clusters), tlas: Some(top), slots, geometries, rebuilt, .. } = &mut **scene else { unreachable!() };
    let view = View { eye: [view[0], view[1], view[2]], lod_scale: view[3], threshold: view[4], orthographic: view[5] != 0. };
    let mut seen = std::collections::HashSet::with_capacity(rows.len());
    let list: Vec<_> = rows
        .iter()
        .map(|r| Instance { slot: r[0], base: r[1], count: r[2], finest: f32::from_bits(r[3]), cutout: r[4] != 0 })
        .filter(|i| matches!(slots.get(i.slot as usize), Some(Some(_))) && clusters.pool.accepts(i) && seen.insert(i.slot))
        .collect();
    if std::mem::take(rebuilt) || clusters.pool.stale(&view, &list) {
        let mut left = false;
        for &slot in clusters.slots.iter().filter(|slot| !seen.contains(slot)) {
            if let Some(Some(key)) = slots.get(slot as usize) {
                top.rebind(slot as usize, geometries[key].blas.handle());
                left = true;
            }
        }
        if left || !list.is_empty() {
            let mut first = st.frame.take().unwrap_or_else(|| g.device.create_command_encoder(&Default::default()));
            if left && !list.is_empty() {
                top.encode(&mut first, &[]);
            }
            let (done, next) = clusters.pool.build(&g.device, first, top, &view, &list);
            st.finished.extend(done);
            st.frame = Some(next);
        }
        clusters.slots = list.iter().map(|i| i.slot).collect();
    }
    let s = clusters.pool.stats();
    Ok(Some([s.clusters.into(), s.wanted.into(), s.instances.into(), s.level.into(), s.cluster_bytes as f64, s.mesh_bytes as f64]))
}
#[cfg(not(any(windows, target_os = "linux")))]
pub(crate) fn build(_: &Gpu, _: &mut State, _: u32, _: [f32; VIEW], _: &[u32]) -> Result<Option<[f64; 6]>, String> {
    Ok(None)
}
