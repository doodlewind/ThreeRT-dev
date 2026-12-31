//! Sound files read piece by piece: a song is in memory as the file it is, and a few seconds of it as samples.

use std::sync::Arc;

use symphonia::core::codecs::audio::well_known::{CODEC_ID_AAC, CODEC_ID_MP3};
use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::{Error, SeekErrorKind};
use symphonia::core::formats::well_known::{FORMAT_ID_ADTS, FORMAT_ID_MP1, FORMAT_ID_MP2, FORMAT_ID_MP3};
use symphonia::core::formats::{FormatReader, SeekMode, SeekTo, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::units::{Time, TimeBase, Timestamp};

use crate::decode::{MAX_CHANNELS, SYSTEM, Wav, decode_planes};

/// Frames of a piece, where the file is not in pieces itself.
const PIECE: usize = 4096;
/// A packet sounds as it should after the ones before it, which it overlaps with: a seek starts this many frames early.
const BEFORE: u64 = 4096;

/// A sound file being read, at its own rate.
pub struct Reader {
    pub rate: f64,
    pub channels: usize,
    /// In seconds. What a file says can be wrong: once it was read to its end, this is right.
    pub duration: f64,
    source: Source,
    piece: Vec<Vec<f32>>,
    /// frames from the start of the file to what `read` gives next
    at: u64,
}

enum Source {
    Wav(Arc<[u8]>, Wav),
    Compressed(Box<Compressed>),
    /// What only the platform's own decoder reads, which takes a file whole.
    Whole(Vec<Vec<f32>>),
}

impl Reader {
    pub fn open(file: Arc<[u8]>) -> Result<Self, String> {
        let new = |rate: f64, channels: usize, duration: f64, source| {
            if !(3000.0..=768_000.0).contains(&rate) || duration <= 0.0 {
                return Err(format!("{duration} s of audio at {rate} Hz"));
            }
            Ok(Self { rate, channels, duration, source, piece: vec![Vec::new(); channels], at: 0 })
        };
        if let Some(Ok(wav)) = Wav::find(&file) {
            return new(wav.rate, wav.channels, wav.frames as f64 / wav.rate, Source::Wav(file, wav));
        }
        match Compressed::open(file.clone()) {
            Ok(c) if !(SYSTEM && c.half) => {
                let duration = if c.guessed { c.count()? } else { c.duration };
                new(c.rate, c.channels, duration, Source::Compressed(Box::new(c)))
            }
            Err(e) if !SYSTEM => Err(e),
            _ => {
                let (rate, planes) = decode_planes(&file)?;
                new(rate, planes.len(), planes.first().map_or(0, Vec::len) as f64 / rate, Source::Whole(planes))
            }
        }
    }

    /// What comes next, a plane for each channel. None: the file is at its end, and its `duration` is known.
    pub fn read(&mut self) -> Result<Option<&[Vec<f32>]>, String> {
        let from = self.at as usize;
        self.piece.iter_mut().for_each(Vec::clear);
        let piece = match &mut self.source {
            Source::Wav(file, wav) => {
                wav.read(file, from, PIECE, &mut self.piece);
                &self.piece
            }
            Source::Whole(planes) => {
                for (piece, plane) in self.piece.iter_mut().zip(planes) {
                    piece.extend(plane.iter().skip(from).take(PIECE));
                }
                &self.piece
            }
            Source::Compressed(c) => match c.read()? {
                Some(piece) => piece,
                None => &self.piece,
            },
        };
        if piece[0].is_empty() {
            let end = self.at as f64 / self.rate;
            if (end - self.duration).abs() > 0.01 {
                self.duration = end;
            }
            return Ok(None);
        }
        self.at += piece[0].len() as u64;
        Ok(Some(piece))
    }

    /// Read on from `time`, in seconds, to the frame.
    pub fn seek(&mut self, time: f64) -> Result<(), String> {
        self.at = (time.clamp(0.0, self.duration) * self.rate).round() as u64;
        match &mut self.source {
            Source::Compressed(c) => c.seek(self.at),
            _ => Ok(()),
        }
    }
}

/// A file the library reads: MP3, Ogg Vorbis, FLAC, AAC and ALAC in MP4.
pub struct Compressed {
    pub rate: f64,
    pub channels: usize,
    /// What the library says, which looks for no place after it.
    pub duration: f64,
    /// The file does not say how long it is, and the library went by its first frames.
    guessed: bool,
    /// AAC that can be the lower half of a sound (HE-AAC), and the library reads no more than that.
    half: bool,
    bytes: Arc<[u8]>,
    file: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    track: u32,
    time_base: Option<TimeBase>,
    piece: Vec<Vec<f32>>,
    /// `piece` was decoded and not given yet
    kept: bool,
    /// a seek asked for this frame, and what was decoded so far is before it
    from: Option<u64>,
    end: bool,
}

impl Compressed {
    pub fn open(bytes: Arc<[u8]>) -> Result<Self, String> {
        let file = Self::file(&bytes)?;
        let track = file.default_track(TrackType::Audio).ok_or("no audio track")?;
        let params = track.codec_params.as_ref().and_then(|p| p.audio()).ok_or("no audio track")?;
        let guessed = match file.format_info().format {
            FORMAT_ID_MP1 | FORMAT_ID_MP2 | FORMAT_ID_MP3 => track.delay.is_none(), // no header of its encoder
            FORMAT_ID_ADTS => true,
            _ => track.num_frames.is_none(),
        };
        // ("Gapless" would cut an MP3 file off at a guessed length.)
        let gapless = params.codec != CODEC_ID_MP3 || track.delay.is_some();
        let decoder = symphonia::default::get_codecs().make_audio_decoder(params, &AudioDecoderOptions::default().gapless(gapless)).map_err(|e| e.to_string())?;
        let (id, time_base, frames, aac) = (track.id, track.time_base, track.num_frames, params.codec == CODEC_ID_AAC);
        let duration = track.duration.zip(time_base).and_then(|(d, base)| base.calc_duration(d)).map(|t| t.as_secs_f64());
        let mut c = Self {
            rate: 0.0,
            channels: 0,
            duration: 0.0,
            guessed,
            half: false,
            bytes,
            file,
            decoder,
            track: id,
            time_base,
            piece: Vec::new(),
            kept: false,
            from: None,
            end: false,
        };
        // What a file says of its channels and its rate can be wrong or missing; what comes out of it is not.
        if !c.decode()? {
            return Err("the file has no audio frames".into());
        }
        c.kept = true;
        c.half = aac && c.rate <= 24_000.0;
        c.duration = duration.or(frames.map(|n| n as f64 / c.rate)).unwrap_or(f64::INFINITY);
        Ok(c)
    }

    fn file(bytes: &Arc<[u8]>) -> Result<Box<dyn FormatReader>, String> {
        let source = MediaSourceStream::new(Box::new(std::io::Cursor::new(bytes.clone())), Default::default());
        symphonia::default::get_probe().probe(&Default::default(), source, Default::default(), Default::default()).map_err(|e| e.to_string())
    }

    /// How long all packets are together, in seconds. None of them is decoded.
    fn count(&self) -> Result<f64, String> {
        let (mut file, mut end) = (Self::file(&self.bytes)?, Timestamp::ZERO);
        while let Ok(Some(packet)) = file.next_packet() {
            if packet.track_id == self.track {
                end = packet.pts.saturating_add(packet.dur);
            }
        }
        Ok(self.seconds(end))
    }

    fn seconds(&self, at: Timestamp) -> f64 {
        self.time_base.map_or(0.0, |base| base.calc_time_saturating(at).as_secs_f64())
    }

    /// The next frames, a plane for each channel. None: the end.
    pub fn read(&mut self) -> Result<Option<&[Vec<f32>]>, String> {
        let more = std::mem::take(&mut self.kept) || self.decode()?;
        Ok(more.then_some(&self.piece))
    }

    fn decode(&mut self) -> Result<bool, String> {
        while !self.end {
            let packet = match self.file.next_packet() {
                Ok(Some(packet)) => packet,
                Ok(None) => break,
                Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(e) => return Err(e.to_string()),
            };
            if packet.track_id != self.track {
                continue;
            }
            let decoded = match self.decoder.decode(&packet) {
                Ok(decoded) => decoded,
                Err(Error::DecodeError(_)) => continue, // a damaged packet
                Err(e) => return Err(e.to_string()),
            };
            if decoded.frames() == 0 {
                continue;
            }
            let rate = decoded.spec().rate() as f64;
            decoded.copy_to_vecs_planar::<f32>(&mut self.piece);
            if self.channels == 0 {
                (self.rate, self.channels) = (rate, self.piece.len());
            }
            if rate != self.rate || self.piece.len() != self.channels || !(1..=MAX_CHANNELS).contains(&self.channels) {
                return Err("unsupported channel layout".into());
            }
            if let Some(from) = self.from {
                let time = self.seconds(packet.pts.saturating_add(packet.trim_start));
                let before = (from as i64 - (time * rate).round() as i64).max(0) as usize;
                if before >= self.piece[0].len() {
                    continue;
                }
                self.piece.iter_mut().for_each(|plane| drop(plane.drain(..before)));
                self.from = None;
            }
            return Ok(true);
        }
        self.end = true;
        Ok(false)
    }

    fn seek(&mut self, frame: u64) -> Result<(), String> {
        if self.end {
            // (The library's MP4 reader has let go of the samples when it was asked for one past the last.)
            *self = Self::open(self.bytes.clone())?;
        }
        // (What is after the length the library knows is reached by reading on.)
        let time = Time::try_from_secs_f64((frame.saturating_sub(BEFORE) as f64 / self.rate).min(self.duration)).unwrap_or_default();
        let sought = self.file.seek(SeekMode::Accurate, SeekTo::Time { time, track_id: Some(self.track) });
        self.decoder.reset();
        (self.kept, self.from) = (false, Some(frame));
        self.end = matches!(sought, Err(Error::SeekError(SeekErrorKind::OutOfRange)));
        match sought {
            Err(e) if !self.end => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_song_behind_a_large_picture() {
        // An ID3 tag with one frame, and then sound: its sizes have seven bits in a byte.
        let size = |n: usize| [21, 14, 7, 0].map(|bits| (n >> bits & 0x7f) as u8);
        let picture = [b"\0image/png\0\x03\0".as_slice(), &vec![0xff; 3_000_000]].concat();
        let frame = [b"APIC".as_slice(), &size(picture.len()), &[0, 0], &picture].concat();
        let sound = [&[0xff, 0xfb, 0x90, 0], vec![0; 413].as_slice()].concat().repeat(6);
        let file = [b"ID3\x04\0\0".as_slice(), &size(frame.len()), &frame, &sound].concat();
        let file = Reader::open(file.into()).unwrap();
        assert_eq!((file.duration * file.rate).round() as usize, 6 * 1152);
    }

    #[test]
    fn an_mp3_file_that_does_not_say_how_long_it_is() {
        // Silent frames, the first ones ten times as large as the others: their size says nothing of the length.
        let frame = |bits: u8, size: usize| [&[0xff, 0xfb, bits, 0], vec![0; size - 4].as_slice()].concat();
        let bytes = [frame(0xe0, 1044).repeat(6), frame(0x10, 104).repeat(60)].concat();
        let mut file = Reader::open(bytes.into()).unwrap();
        assert_eq!((file.duration * file.rate).round() as usize, 66 * 1152);
        for from in [50 * 1152 + 7, 10, 65 * 1152] {
            file.seek(from as f64 / file.rate).unwrap();
            let mut frames = 0;
            while let Some(piece) = file.read().unwrap() {
                frames += piece[0].len();
            }
            assert_eq!(from + frames, 66 * 1152);
        }
    }

    /// Every file of a folder, read whole and from places inside.
    /// `THREERT_SOUNDS=<folder> cargo test -p threert-audio reads_from_anywhere -- --ignored --nocapture`
    #[test]
    #[ignore = "needs a folder of sound files"]
    fn reads_from_anywhere() {
        let folder = std::env::var("THREERT_SOUNDS").unwrap();
        for path in std::fs::read_dir(folder).unwrap().map(|e| e.unwrap().path()) {
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            let started = std::time::Instant::now();
            let mut file = match Reader::open(std::fs::read(&path).unwrap().into()) {
                Ok(file) => file,
                Err(e) => {
                    println!("SAID {name}: {e}");
                    continue;
                }
            };
            let (opened, said) = (started.elapsed(), file.duration);
            let mut whole = Vec::new();
            while let Some(piece) = file.read().unwrap() {
                whole.extend_from_slice(&piece[0]);
            }
            println!("SAID {name}: {} Hz, {} channels, said {said:.4} s, {:.4} s, opened in {opened:?}, read in {:?}", file.rate, file.channels, file.duration, started.elapsed());
            for time in [0.0, 5.0, 0.001, 3.3333, 9.0, file.duration - 0.05, 0.0, file.duration - 0.2] {
                let started = std::time::Instant::now();
                file.seek(time).unwrap();
                let from = (time * file.rate).round() as usize;
                let mut worst = 0f32;
                let mut at = from;
                while at < from + 20_000 {
                    let Some(piece) = file.read().unwrap() else { break };
                    worst = piece[0].iter().zip(&whole[at..]).fold(worst, |w, (a, b)| w.max((a - b).abs()));
                    at += piece[0].len();
                }
                println!("SAID    from {time:.4}: {} frames, at most {worst:.6} off, {:?}", at - from, started.elapsed());
                assert!(worst < 1e-3 && at.min(whole.len()) >= whole.len().min(from + 20_000), "{name} from {time}");
            }
        }
    }
}
