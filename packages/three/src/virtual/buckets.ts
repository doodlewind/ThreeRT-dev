/** Meshes share a draw with others of about their size: the visibility of a draw takes 4 bytes for its largest mesh times
 *  its number of objects, so the steps are small. Each row: clusters up to, and objects to make room for from the start. */
export const BUCKETS = [[64, 16384], [256, 8192], [512, 4096], [1024, 2048], [2048, 1024], [4096, 512], [8192, 256], [16384, 128], [32768, 32], [65536, 16], [131072, 8], [262144, 4], [524288, 2], [1048576, 2], [2097152, 1]] as const;
/** More than this many clusters, over all levels of detail, are not one mesh: it has to be cut into several. */
export const MAX_CLUSTERS = BUCKETS.at(-1)![0];
export const bucketOf = (clusters: number) => {
  const i = BUCKETS.findIndex(([limit]) => clusters <= limit);
  if (i < 0) throw new RangeError(`A virtual mesh can have ${MAX_CLUSTERS} clusters, this one has ${clusters}`);
  return i;
};
/** The same for instanced meshes, which take that memory for each of their thousands of instances: smaller steps, two to an
 *  octave. Those of one size and one material share a draw. */
export const sizeOf = (clusters: number) => { let octave = 64; while (octave * 2 < clusters) octave *= 2; return clusters <= octave ? octave : clusters <= octave * 1.5 ? octave * 1.5 : octave * 2; };
