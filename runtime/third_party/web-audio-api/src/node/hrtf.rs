//! The HRTF of a `PannerNode`: one table of responses for all panners, and a convolver per panner.
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use hrtf::{HrirSphere, HrtfProcessor, Vec3};
use realfft::num_complex::Complex;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};

use crate::RENDER_QUANTUM_SIZE;

/// The responses of both ears for every direction, at one sample rate. Read-only, so all panners share it.
pub(crate) struct HrtfTable {
    /// Holds the spectra. Its own convolution is not used.
    processor: HrtfProcessor,
    /// Length of a response in frames
    response_len: usize,
    fft: Arc<dyn RealToComplex<f32>>,
    ifft: Arc<dyn ComplexToReal<f32>>,
}

impl HrtfTable {
    /// The table for a sample rate.
    ///
    /// The data is at 44100 Hertz and is resampled for other rates, which takes a while. The result is kept.
    pub(crate) fn load(sample_rate: u32) -> Arc<Self> {
        static TABLES: OnceLock<Mutex<HashMap<u32, Arc<HrtfTable>>>> = OnceLock::new();
        let tables = TABLES.get_or_init(Default::default);
        if let Some(table) = tables.lock().unwrap().get(&sample_rate) {
            return Arc::clone(table);
        }
        // Not under the lock, so that a panic cannot poison it.
        let table = Arc::new(Self::new(sample_rate));
        Arc::clone(tables.lock().unwrap().entry(sample_rate).or_insert(table))
    }

    fn new(sample_rate: u32) -> Self {
        let resource = include_bytes!("../../resources/Composite.bin");
        let sphere = HrirSphere::new(&resource[..], sample_rate).unwrap();
        let response_len = sphere.len();
        let size = fft_size(response_len - 1 + RENDER_QUANTUM_SIZE);
        let mut planner = RealFftPlanner::new();
        Self {
            // The spectra get the size `response_len + source_len - 1`.
            processor: HrtfProcessor::new(sphere, size + 1 - response_len),
            response_len,
            fft: planner.plan_fft_forward(size),
            ifft: planner.plan_fft_inverse(size),
        }
    }

    pub(crate) fn response_len(&self) -> usize {
        self.response_len
    }
}

/// The smallest even size from `min` on that has no prime factor above 3, for which the FFT is fast.
fn fft_size(min: usize) -> usize {
    (min..)
        .find(|&size| {
            let mut rest = size;
            while rest % 2 == 0 {
                rest /= 2;
            }
            while rest % 3 == 0 {
                rest /= 3;
            }
            size % 2 == 0 && rest == 1
        })
        .unwrap()
}

/// The spectra of both ears for one direction
struct Kernel {
    ears: [Vec<Complex<f32>>; 2],
}

impl Kernel {
    /// Look up `direction`: x to the right, y up, z to the back.
    fn set(&mut self, table: &HrtfTable, direction: [f32; 3]) {
        let [x, y, z] = direction;
        let [left, right] = &mut self.ears;
        table
            .processor
            .hrtf_sphere()
            .sample_bilinear(left, right, Vec3 { x, y, z });
        // The responses are real, so these two bins are too. The inverse transform insists on it.
        let nyquist = table.fft.len() / 2;
        for ear in &mut self.ears {
            ear[0].im = 0.;
            ear[nyquist].im = 0.;
        }
    }
}

/// The state of one panner
pub(crate) struct HrtfState {
    table: Arc<HrtfTable>,
    /// The latest input, as much as one transform takes
    input: Vec<f32>,
    /// Scratch, since a transform overwrites its input
    time: Vec<f32>,
    spectrum: Vec<Complex<f32>>,
    product: Vec<Complex<f32>>,
    scratch: Vec<Complex<f32>>,
    /// The kernel in use, and the one before it or free space for the next
    kernels: [Kernel; 2],
    /// Direction and gain of the last quantum, if there was one
    last: Option<([f32; 3], f32)>,
    output: [[f32; RENDER_QUANTUM_SIZE]; 2],
}

impl HrtfState {
    pub(crate) fn new(table: Arc<HrtfTable>) -> Self {
        let size = table.fft.len();
        let zero = Complex::new(0., 0.);
        let kernel = || Kernel {
            ears: [vec![zero; size], vec![zero; size]],
        };
        let scratch = table
            .fft
            .get_scratch_len()
            .max(table.ifft.get_scratch_len());
        Self {
            input: vec![0.; size],
            time: vec![0.; size],
            spectrum: vec![zero; size / 2 + 1],
            product: vec![zero; size / 2 + 1],
            scratch: vec![zero; scratch],
            kernels: [kernel(), kernel()],
            last: None,
            output: [[0.; RENDER_QUANTUM_SIZE]; 2],
            table,
        }
    }

    pub(crate) fn tail_time_samples(&self) -> usize {
        self.table.response_len()
    }

    /// Render one quantum for a sound at `direction` (to the right, up, to the front), and return both ears.
    ///
    /// A new direction is faded in over the quantum, and so is a new gain. Without that a moving sound crackles.
    pub(crate) fn process(
        &mut self,
        source: &[f32],
        gain: f32,
        direction: [f32; 3],
    ) -> &[[f32; RENDER_QUANTUM_SIZE]; 2] {
        // The table has z to the back.
        let direction = [direction[0], direction[1], -direction[2]];
        let (last_direction, last_gain) = self.last.unwrap_or((direction, gain));
        let turned = last_direction != direction;
        if turned || self.last.is_none() {
            self.kernels.swap(0, 1);
            self.kernels[0].set(&self.table, direction);
        }
        self.last = Some((direction, gain));

        // Overlap-save: the transform takes the latest input, and the last quantum of the result is free of wrap-around.
        self.input.copy_within(RENDER_QUANTUM_SIZE.., 0);
        let start = self.input.len() - RENDER_QUANTUM_SIZE;
        self.input[start..].copy_from_slice(source);
        self.time.copy_from_slice(&self.input);
        self.table
            .fft
            .process_with_scratch(&mut self.time, &mut self.spectrum, &mut self.scratch)
            .unwrap();

        let step = 1. / RENDER_QUANTUM_SIZE as f32;
        let scale = 1. / self.input.len() as f32;
        for ear in 0..2 {
            self.convolve(0, ear);
            let output = &mut self.output[ear];
            for (i, (o, new)) in output.iter_mut().zip(&self.time[start..]).enumerate() {
                let t = if turned { (i + 1) as f32 * step } else { 1. };
                *o = new * t;
            }
            if turned {
                self.convolve(1, ear);
                let output = &mut self.output[ear];
                for (i, (o, old)) in output.iter_mut().zip(&self.time[start..]).enumerate() {
                    *o += old * (1. - (i + 1) as f32 * step);
                }
            }
            for (i, o) in self.output[ear].iter_mut().enumerate() {
                *o *= scale * (last_gain + (gain - last_gain) * (i + 1) as f32 * step);
            }
        }
        &self.output
    }

    /// The input with one ear's response, into `time`
    fn convolve(&mut self, kernel: usize, ear: usize) {
        let response = &self.kernels[kernel].ears[ear];
        for ((p, s), r) in self.product.iter_mut().zip(&self.spectrum).zip(response) {
            *p = s * r;
        }
        self.table
            .ifft
            .process_with_scratch(&mut self.product, &mut self.time, &mut self.scratch)
            .unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn panners_share_the_table() {
        assert!(Arc::ptr_eq(
            &HrtfTable::load(48000),
            &HrtfTable::load(48000)
        ));
    }

    #[test]
    fn fft_sizes_are_fast() {
        for (min, size) in [(383, 384), (384, 384), (406, 432), (433, 486), (500, 512)] {
            assert_eq!(fft_size(min), size);
        }
    }

    /// The transform gives what the definition of convolution does.
    #[test]
    fn convolves_with_the_response_of_the_direction() {
        let table = HrtfTable::load(48000);
        let quanta = 6;
        let render = |input: &[f32]| {
            let mut state = HrtfState::new(Arc::clone(&table));
            let mut out = [vec![], vec![]];
            for quantum in input.chunks(RENDER_QUANTUM_SIZE) {
                let ears = state.process(quantum, 1., [0.6, 0., 0.8]);
                out[0].extend_from_slice(&ears[0]);
                out[1].extend_from_slice(&ears[1]);
            }
            out
        };
        let mut impulse = vec![0.; quanta * RENDER_QUANTUM_SIZE];
        impulse[0] = 1.;
        let response = render(&impulse);
        let noise: Vec<f32> = (0..impulse.len())
            .map(|i| ((i * i * 7 + i * 13) % 101) as f32 / 50. - 1.)
            .collect();
        let output = render(&noise);
        for ear in 0..2 {
            assert!(response[ear][table.response_len()..]
                .iter()
                .all(|v| v.abs() < 1e-5));
            for (i, value) in output[ear].iter().enumerate() {
                let expected: f32 = (0..=i).map(|k| noise[i - k] * response[ear][k]).sum();
                assert!(
                    (value - expected).abs() < 1e-3,
                    "ear {ear}, frame {i}: {value}, {expected}"
                );
            }
        }
    }

    /// A low tone that jumps from one side to the other makes no step.
    #[test]
    fn a_new_direction_is_faded_in() {
        let mut state = HrtfState::new(HrtfTable::load(48000));
        let mut out = vec![];
        for quantum in 0..12 {
            let tone: Vec<f32> = (0..RENDER_QUANTUM_SIZE)
                .map(|i| ((quantum * RENDER_QUANTUM_SIZE + i) as f32 * 0.03).sin())
                .collect();
            let x = if quantum % 2 == 0 { 1. } else { -1. };
            out.extend_from_slice(&state.process(&tone, 1., [x, 0., 0.])[0]);
        }
        let step = out[512..]
            .windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0., f32::max);
        assert!(step < 0.08, "a step of {step}");
    }
}
