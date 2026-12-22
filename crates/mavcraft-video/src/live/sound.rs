//! The sound of a live stream. Whatever the camera sends (Opus, AAC, G.711,
//! or samples from a capture device) becomes one steady 48 kHz stereo AAC
//! track, because that is what streaming services take. The track never
//! stops: without sound, or while it is interrupted, it is silent.
//!
//! The camera's sound is decoded on a thread of its own ([`Sound`]) into a
//! short buffer. The picture sets the pace: each frame that comes in takes
//! the sound up to its own time from the buffer ([`Sound::upto`]), so the two
//! can't drift apart however long the stream runs. The network side turns it
//! into AAC and puts both in order ([`Interleave`]).

use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use opuscule::{Channels, Decoder as OpusDecoder, SampleRate};
use rusty_aac::{AacDecoder, AacEncoder, AacEncoderConfig};

use super::{Clock, Item};
use crate::VideoEvent;

/// What goes out: AAC-LC, 48 kHz, stereo.
pub const RATE: u32 = 48_000;
pub const AAC_CONFIG: [u8; 2] = [0x11, 0x90];
const BITRATE: u32 = 128_000;
/// Samples in an AAC frame.
const FRAME: usize = 1024;

type Sample = [f32; 2];

/// When sample `n` is heard, in µs after the first.
fn at(n: i64) -> i64 {
    n * 1_000_000 / RATE as i64
}

/// One AAC frame's worth of sound. `None` is silence.
pub struct Chunk {
    /// When it was heard, in the picture's time.
    pub ts_us: i64,
    pub pcm: Option<Vec<Sample>>,
    turn: Turn,
}

/// Which camera's sound this is, counted by [`Sound::clear`]. Sound can wait
/// for a slow network for a while; what was not sent when it is turned off, or
/// when another camera takes over, must not be heard any more.
#[derive(Clone)]
struct Turn {
    now: Arc<AtomicU64>,
    mine: u64,
}

impl Turn {
    fn over(&self) -> bool {
        self.now.load(Ordering::Relaxed) != self.mine
    }
}

// ---------------------------------------------------------------- resampling

const TAPS: usize = 32;
const PHASES: usize = 256;

/// Windowed sinc, one row of [`TAPS`] for each fraction of a sample.
fn kernel(cutoff: f64) -> Vec<[f32; TAPS]> {
    use std::f64::consts::PI;
    (0..=PHASES)
        .map(|p| {
            let frac = p as f64 / PHASES as f64;
            let mut row = [0f64; TAPS];
            for (i, r) in row.iter_mut().enumerate() {
                let x = i as f64 - (TAPS / 2 - 1) as f64 - frac;
                let sinc = if x.abs() < 1e-9 {
                    cutoff
                } else {
                    (PI * x * cutoff).sin() / (PI * x)
                };
                // Blackman.
                let w = 2.0 * PI * x / TAPS as f64;
                *r = sinc * (0.42 + 0.5 * w.cos() + 0.08 * (2.0 * w).cos()).max(0.0);
            }
            let sum: f64 = row.iter().sum();
            row.map(|v| (v / sum) as f32)
        })
        .collect()
}

// ------------------------------------------------------------------- buffer

/// Sound kept back, so that packets that come unevenly make no gaps.
const TARGET_S: f64 = 0.06;
/// The most it grows to, for networks with worse hiccups than that and cameras
/// that send many frames of sound at once. The sound is sent with the time it
/// came in, so a longer wait doesn't put it behind the picture.
const MAX_TARGET_S: f64 = 0.45;
/// More than this for a while, and the oldest goes.
const MAX_S: f64 = 0.7;
/// Never more than this, whatever comes in.
const CAP_S: f64 = 2.0;
/// The most it is played faster or slower to keep the buffer level, which
/// nobody hears. Clocks differ by far less.
const MAX_BEND: f64 = 0.004;
/// Pulls until it is known how long the sound waits on average: two seconds.
const SETTLE: u32 = 94;
/// Off by more than this, in µs, and it is put right at once. Pictures that
/// come unevenly add how much that wait varies.
const MAX_OFF_US: f64 = 60_000.0;
/// How long decoding, drawing and encoding a picture here takes, about.
const DRAWN_US: i64 = 80_000;
/// Fade in and out around a gap, so it doesn't click.
const FADE: usize = 240;

struct Buffer {
    rate: u32,
    q: VecDeque<Sample>,
    kernel: Vec<[f32; TAPS]>,
    /// Where between the first two samples in `q` the next one is due.
    frac: f64,
    playing: bool,
    /// Seconds to have before it plays.
    target: f64,
    pulls: u32,
    came: Instant,
    /// How long what is pulled has waited here, in µs, for as long as it plays.
    waited: i64,
    /// How much longer than that it really waits, in µs, smoothed.
    off: f64,
    /// How much that varies.
    vary: f64,
    /// Frames of silence to give, for sound that was too early.
    pause: usize,
    fade_in: usize,
}

impl Buffer {
    fn new() -> Self {
        Self {
            rate: RATE,
            q: VecDeque::new(),
            kernel: kernel(1.0),
            frac: 0.0,
            playing: false,
            target: TARGET_S,
            pulls: 0,
            came: Instant::now(),
            waited: (TARGET_S * 1e6) as i64,
            off: 0.0,
            vary: 0.0,
            pause: 0,
            fade_in: 0,
        }
    }

    fn seconds(&self) -> f64 {
        self.q.len() as f64 / self.rate as f64
    }

    fn push(&mut self, rate: u32, s: impl Iterator<Item = Sample>) {
        if rate != self.rate {
            self.rate = rate;
            self.kernel = kernel((RATE as f64 / rate as f64).min(1.0) * 0.95);
            self.q.clear();
            self.playing = false;
        }
        // One bad sample would sound on in the filter and the encoder.
        self.q.extend(s.map(|s| {
            s.map(|v| {
                if v.is_finite() {
                    v.clamp(-1.0, 1.0)
                } else {
                    0.0
                }
            })
        }));
        self.keep(CAP_S);
        self.came = Instant::now();
    }

    /// Drop the oldest so that at most `secs` stay.
    fn keep(&mut self, secs: f64) {
        let over = self
            .q
            .len()
            .saturating_sub((secs * self.rate as f64) as usize);
        if over > 0 {
            self.q.drain(..over);
            self.fade_in = FADE;
        }
    }

    /// The picture's clock jumped: go on from the newest sound.
    fn restart(&mut self) {
        self.keep(self.target + 0.04);
        self.playing = false;
    }

    /// How old the oldest sound here is, in µs: as long as all that came after
    /// it, and the time since. That holds for a camera that sends much sound
    /// at once and then nothing for a while too.
    fn wait(&self) -> i64 {
        ((self.seconds() + self.came.elapsed().as_secs_f64()) * 1e6) as i64
    }

    /// Take `n` samples out, `step` samples of the camera's apart. Fewer when
    /// it runs dry.
    fn take(&mut self, n: usize, step: f64) -> Vec<Sample> {
        let mut out = Vec::with_capacity(FRAME);
        // Filter over one straight piece of memory.
        let q = self.q.make_contiguous();
        let (mut i, mut frac) = (0usize, self.frac);
        while out.len() < n {
            let Some(w) = q.get(i..i + TAPS) else { break };
            let k = &self.kernel[(frac * PHASES as f64 + 0.5) as usize];
            let mut s = [0f32; 2];
            for (a, b) in w.iter().zip(k) {
                s[0] += a[0] * b;
                s[1] += a[1] * b;
            }
            out.push(s);
            frac += step;
            i += frac as usize;
            frac = frac.fract();
        }
        let len = q.len();
        self.q.drain(..i.min(len));
        self.frac = frac;
        out
    }

    /// The next frame of sound. `behind`: how long ago it was due, in µs.
    fn pull(&mut self, behind: i64) -> Option<Vec<Sample>> {
        let frame_s = FRAME as f64 / RATE as f64;
        if !self.playing {
            if self.seconds() < self.target + frame_s {
                return None;
            }
            self.playing = true;
            self.pulls = 0;
            self.waited = self.wait() - behind;
            self.off = 0.0;
            self.vary = 0.0;
            self.pause = 0;
            self.fade_in = FADE;
        }
        self.pulls += 1;
        // An average at first, then a smoothed one.
        let part = 1.0 / self.pulls.min(SETTLE) as f64;
        let off = (self.wait() - behind - self.waited) as f64;
        self.off += (off - self.off) * part;
        self.vary += ((off - self.off).abs() - self.vary) * part;
        if self.pause > 0 {
            self.pause -= 1;
            return Some(vec![[0.0; 2]; FRAME]);
        }
        let mut tail = Vec::new();
        let mut bend = 0.0;
        if self.pulls >= SETTLE {
            if self.off.abs() > MAX_OFF_US + self.vary {
                // It may have begun with packets that were late, or the network
                // takes longer now. Leave some out, or wait.
                tail = self.take(FADE, self.rate as f64 / RATE as f64);
                if self.off > 0.0 {
                    let n = (self.off / 1e6 * self.rate as f64) as usize;
                    self.q.drain(..n.min(self.q.len()));
                } else {
                    self.pause = (-self.off / 1e6 / frame_s) as usize;
                }
                self.fade_in = FADE;
                self.off = 0.0;
                self.pulls = 1;
            }
            bend = (self.off / 1e6 * 0.05).clamp(-MAX_BEND, MAX_BEND);
        }
        let mut out = if self.pause > 0 {
            vec![[0.0; 2]; FRAME]
        } else {
            self.take(FRAME, self.rate as f64 / RATE as f64 * (1.0 + bend))
        };
        if self.pause == 0 {
            for s in out.iter_mut() {
                if self.fade_in == 0 {
                    break;
                }
                let g = 1.0 - self.fade_in as f32 / FADE as f32;
                *s = s.map(|v| v * g);
                self.fade_in -= 1;
            }
        }
        if out.len() < FRAME {
            // Ran dry. Wait for a little more this time.
            let n = out.len().min(FADE);
            let from = out.len() - n;
            for (i, s) in out[from..].iter_mut().enumerate() {
                let g = 1.0 - (i + 1) as f32 / n as f32;
                *s = s.map(|v| v * g);
            }
            out.resize(FRAME, [0.0; 2]);
            self.q.clear();
            self.playing = false;
            self.target = (self.target + 0.04).min(MAX_TARGET_S);
        } else if self.seconds() > MAX_S + self.target {
            self.restart();
        }
        for (i, (s, t)) in out.iter_mut().zip(&tail).enumerate() {
            let g = 1.0 - (i + 1) as f32 / tail.len() as f32;
            *s = [s[0] + t[0] * g, s[1] + t[1] * g];
        }
        Some(out)
    }
}

// ----------------------------------------------------------------- decoding

/// Sound on its way to the decoding thread.
enum Msg {
    Config {
        codec: String,
        rate: u32,
        channels: u16,
        asc: Vec<u8>,
    },
    Data {
        ts_us: i64,
        data: Vec<u8>,
    },
    /// 16-bit samples from a capture device.
    Pcm {
        rate: u32,
        channels: u16,
        data: Vec<u8>,
    },
    /// Another camera: what is buffered belongs to the old one.
    Clear,
}

enum Codec {
    Opus(Box<OpusDecoder>),
    Aac(Box<AacDecoder>),
    G711(fn(u8) -> f32),
}

fn ulaw(b: u8) -> f32 {
    let u = !b as i32;
    let t = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
    (if u & 0x80 != 0 { 0x84 - t } else { t - 0x84 }) as f32 / 32768.0
}

fn alaw(b: u8) -> f32 {
    let a = (b ^ 0x55) as i32;
    let seg = (a & 0x70) >> 4;
    let mut t = (a & 0x0f) << 4;
    t = match seg {
        0 => t + 8,
        1 => t + 0x108,
        _ => (t + 0x108) << (seg - 1),
    };
    (if a & 0x80 != 0 { t } else { -t }) as f32 / 32768.0
}

/// The first two channels, or one twice.
fn stereo(s: &[f32], channels: usize) -> impl Iterator<Item = Sample> + '_ {
    s.chunks_exact(channels.max(1))
        .map(|c| [c[0], *c.get(1).unwrap_or(&c[0])])
}

fn silence(n: usize) -> impl Iterator<Item = Sample> {
    std::iter::repeat_n([0.0; 2], n)
}

struct Decode {
    /// See [`Turn`].
    turn: u64,
    config: Option<(String, u32, u16, Vec<u8>)>,
    codec: Option<Codec>,
    pcm: Vec<f32>,
    /// When the last packet was from, when the next one is due and how long
    /// the last one was.
    due: Option<(i64, i64, i64)>,
    /// Packets that came before one that is still missing, in order.
    held: Vec<(i64, Vec<u8>)>,
}

/// Packets that wait for a missing one before it is taken for lost. Radio
/// links and VPNs hand packets over out of order now and then.
const HOLD: usize = 3;

impl Decode {
    /// `Err` when this sound can't be decoded.
    fn open(&mut self) -> Result<(), ()> {
        self.due = None;
        self.held.clear();
        self.codec = None;
        let Some((codec, _, _, asc)) = &self.config else {
            return Ok(());
        };
        self.codec = Some(match codec.as_str() {
            "opus" => Codec::Opus(Box::new(OpusDecoder::new(
                SampleRate::Hz48000,
                Channels::Stereo,
            ))),
            "ulaw" => Codec::G711(ulaw),
            "alaw" => Codec::G711(alaw),
            c if c.starts_with("mp4a") => Codec::Aac(Box::new(if asc.is_empty() {
                AacDecoder::new()
            } else {
                AacDecoder::with_config_bytes(asc).map_err(|_| ())?
            })),
            _ => return Err(()),
        });
        Ok(())
    }

    /// Take a packet, and decode what is now in order. False when nothing
    /// came out.
    fn packet(&mut self, ts_us: i64, data: Vec<u8>, shared: &Shared) -> bool {
        if let Some((last, due, len)) = self.due {
            if (last - 500_000..=last).contains(&ts_us) || self.held.iter().any(|h| h.0 == ts_us) {
                // Its place is gone, or it is here already.
                return false;
            }
            if (due + len / 2 + 1..=due + len * 5).contains(&ts_us) {
                let i = self.held.partition_point(|h| h.0 <= ts_us);
                self.held.insert(i, (ts_us, data));
                if self.held.len() < HOLD {
                    return false;
                }
            } else {
                // Next in line, or the clock jumped.
                self.held.insert(0, (ts_us, data));
            }
        } else {
            self.held.push((ts_us, data));
        }
        let mut heard = false;
        loop {
            let (ts, data) = self.held.remove(0);
            heard |= self.data(ts, &data, shared);
            let Some((due, len)) = self.due.map(|d| (d.1, d.2)) else {
                self.held.clear();
                break;
            };
            // A jumped clock leaves some behind that no longer fit.
            self.held.retain(|h| (h.0 - due).abs() <= len * 5);
            if self.held.first().is_none_or(|h| h.0 > due + len / 2) {
                break;
            }
        }
        heard
    }

    /// Decode into the shared buffer. False when nothing came out.
    fn data(&mut self, ts_us: i64, data: &[u8], shared: &Shared) -> bool {
        let Some((_, rate, channels, _)) = self.config.as_ref() else {
            return false;
        };
        // Up to five lost packets are filled in: with what Opus makes of what
        // was heard, or with silence. Without, what follows would come early.
        let lost = match self.due {
            Some((_, due, len)) if len > 0 => (ts_us - due + len / 2) / len,
            _ => 0,
        };
        let lost = if (1..=5).contains(&lost) { lost } else { 0 };
        match self.codec.as_mut() {
            Some(Codec::Opus(d)) => {
                // 120 ms is the longest packet there is.
                self.pcm.resize(5760 * 2, 0.0);
                let one = self.due.map_or(0, |d| d.2 * RATE as i64 / 1_000_000) as usize * 2;
                for _ in 0..lost {
                    if let Ok(n) = d.decode(None, &mut self.pcm[..one], false) {
                        shared.push(self.turn, RATE, stereo(&self.pcm[..n * 2], 2));
                    }
                }
                let Ok(n) = d.decode(Some(data), &mut self.pcm, false) else {
                    return false;
                };
                let len = at(n as i64);
                self.due = Some((ts_us, ts_us + len, len));
                shared.push(self.turn, RATE, stereo(&self.pcm[..n * 2], 2));
                n > 0
            }
            Some(Codec::Aac(d)) => {
                let Ok(f) = d.decode(data, None) else {
                    return false;
                };
                if !(7_000..=96_000).contains(&f.sample_rate) || f.channels == 0 {
                    return false;
                }
                let n = f.samples.len() / f.channels as usize;
                let len = n as i64 * 1_000_000 / f.sample_rate as i64;
                self.due = Some((ts_us, ts_us + len, len));
                shared.push(self.turn, f.sample_rate, silence(lost as usize * n));
                shared.push(
                    self.turn,
                    f.sample_rate,
                    stereo(&f.samples, f.channels as usize),
                );
                !f.samples.is_empty()
            }
            Some(Codec::G711(f)) => {
                self.pcm.clear();
                self.pcm.extend(data.iter().map(|b| f(*b)));
                let n = data.len() as i64 / (*channels).max(1) as i64;
                let len = n * 1_000_000 / *rate as i64;
                self.due = Some((ts_us, ts_us + len, len));
                shared.push(self.turn, *rate, silence(lost as usize * n as usize));
                shared.push(self.turn, *rate, stereo(&self.pcm, *channels as usize));
                !data.is_empty()
            }
            None => false,
        }
    }
}

struct State {
    buffer: Buffer,
    heard: Option<Instant>,
    unsupported: bool,
}

#[derive(Clone)]
struct Shared {
    state: Arc<Mutex<State>>,
    turn: Arc<AtomicU64>,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    /// The state, unless this sound is from before it was cleared.
    fn of(&self, turn: u64) -> Option<MutexGuard<'_, State>> {
        let g = self.lock();
        (self.turn.load(Ordering::Relaxed) == turn).then_some(g)
    }
    fn push(&self, turn: u64, rate: u32, s: impl Iterator<Item = Sample>) {
        if let Some(mut g) = self.of(turn) {
            g.buffer.push(rate, s);
        }
    }
    fn heard(&self, turn: u64) {
        let Some(mut g) = self.of(turn) else { return };
        g.heard = Some(Instant::now());
        g.unsupported = false;
    }
}

fn decode(rx: Receiver<Msg>, shared: Shared, waiting: Arc<AtomicUsize>) {
    let mut d = Decode {
        turn: 0,
        config: None,
        codec: None,
        pcm: Vec::new(),
        due: None,
        held: Vec::new(),
    };
    while let Ok(m) = rx.recv() {
        waiting.fetch_sub(1, Ordering::Relaxed);
        match m {
            Msg::Config {
                codec,
                rate,
                channels,
                asc,
            } => {
                d.config = Some((codec, rate.clamp(7_000, 96_000), channels, asc));
                let bad = d.open().is_err();
                if let Some(mut g) = shared.of(d.turn) {
                    g.unsupported = bad;
                }
            }
            Msg::Data { ts_us, data } => {
                // What comes in is from the network. Should a decoder ever
                // trip over it, the sound starts afresh and nothing else notices.
                match catch_unwind(AssertUnwindSafe(|| d.packet(ts_us, data, &shared))) {
                    Ok(true) => shared.heard(d.turn),
                    Ok(false) => {}
                    Err(_) => {
                        log::warn!("go live: the sound decoder failed, starting it again");
                        let _ = d.open();
                    }
                }
            }
            Msg::Pcm {
                rate,
                channels,
                data,
            } => {
                let s: Vec<f32> = data
                    .chunks_exact(2)
                    .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0)
                    .collect();
                shared.push(
                    d.turn,
                    rate.clamp(7_000, 96_000),
                    stereo(&s, channels as usize),
                );
                shared.heard(d.turn);
            }
            Msg::Clear => {
                d.turn += 1;
                d.config = None;
                let _ = d.open();
            }
        }
    }
}

// ------------------------------------------------------------- feeding side

/// How the sound is doing, for the UI.
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SoundState {
    On,
    /// The camera sends none.
    None,
    /// It sends sound of a kind that can't be used.
    Unsupported,
}

/// The sound between the camera and the frame queue. Nothing here waits.
pub struct Sound {
    tx: Sender<Msg>,
    /// Messages the decoding thread hasn't taken yet.
    waiting: Arc<AtomicUsize>,
    shared: Shared,
    pace: Mutex<Pace>,
    /// The picture is this much later than the sound that comes in with it.
    drawn_us: i64,
}

/// Where the next frame of sound starts, in the picture's time.
#[derive(Default)]
struct Pace {
    start: Option<i64>,
    n: i64,
}

impl Pace {
    /// The starts of the frames due up to `dts`, and whether the clock jumped.
    fn due(&mut self, dts: i64) -> (Vec<i64>, bool) {
        let next = |p: &Self| p.start.map(|s| s + at(p.n * FRAME as i64));
        let jumped = next(self).is_none_or(|t| dts < t - 500_000 || dts > t + 2_000_000);
        if jumped {
            *self = Self {
                start: Some(dts),
                n: 0,
            };
        }
        let mut v = Vec::new();
        while let Some(t) = next(self).filter(|t| *t <= dts) {
            v.push(t);
            self.n += 1;
        }
        (v, jumped)
    }
}

impl Sound {
    /// `encoded`: the picture is drawn and encoded here first.
    pub fn new(encoded: bool) -> Self {
        let (tx, rx) = channel();
        let waiting = Arc::new(AtomicUsize::new(0));
        let shared = Shared {
            state: Arc::new(Mutex::new(State {
                buffer: Buffer::new(),
                heard: None,
                unsupported: false,
            })),
            turn: Arc::default(),
        };
        let (s, w) = (shared.clone(), waiting.clone());
        if let Err(e) = std::thread::Builder::new()
            .name("go-live-sound".into())
            .spawn(move || decode(rx, s, w))
        {
            log::warn!("go live: no sound: {e}");
        }
        Self {
            tx,
            waiting,
            shared,
            pace: Mutex::default(),
            drawn_us: if encoded { DRAWN_US } else { 0 },
        }
    }

    fn send(&self, m: Msg) {
        // On a computer that cannot keep up, sound is lost, but never what kind it is.
        let sound = matches!(m, Msg::Data { .. } | Msg::Pcm { .. });
        if sound && self.waiting.load(Ordering::Relaxed) >= 64 {
            return;
        }
        self.waiting.fetch_add(1, Ordering::Relaxed);
        if self.tx.send(m).is_err() {
            self.waiting.fetch_sub(1, Ordering::Relaxed);
        }
    }

    pub fn event(&self, ev: &VideoEvent) {
        let m = match ev {
            VideoEvent::AudioConfig {
                codec,
                sample_rate,
                channels,
                description,
            } => Msg::Config {
                codec: codec.clone(),
                rate: *sample_rate,
                channels: *channels,
                asc: description.clone(),
            },
            VideoEvent::Audio { timestamp_us, data } => Msg::Data {
                ts_us: *timestamp_us,
                data: data.clone(),
            },
            _ => return,
        };
        self.send(m);
    }

    pub fn pcm(&self, rate: u32, channels: u16, data: &[u8]) {
        self.send(Msg::Pcm {
            rate,
            channels,
            data: data.to_vec(),
        });
    }

    /// Nothing that came in before this is heard from now on.
    pub fn clear(&self) {
        // One lock over both, so the decoding thread's turns follow in order.
        let mut g = self.shared.lock();
        self.shared.turn.fetch_add(1, Ordering::Relaxed);
        g.buffer = Buffer::new();
        g.heard = None;
        g.unsupported = false;
        self.send(Msg::Clear);
    }

    /// The sound due up to a picture seen at `now`.
    pub fn upto(&self, now: i64) -> Vec<Chunk> {
        let (due, jumped) = self.pace.lock().unwrap_or_else(|e| e.into_inner()).due(now);
        let mut s = self.shared.lock();
        if jumped {
            s.buffer.restart();
        }
        let turn = Turn {
            mine: self.shared.turn.load(Ordering::Relaxed),
            now: self.shared.turn.clone(),
        };
        due.into_iter()
            .map(|t| {
                let pcm = s.buffer.pull(now - t);
                Chunk {
                    ts_us: t - s.buffer.waited + self.drawn_us,
                    pcm,
                    turn: turn.clone(),
                }
            })
            .collect()
    }

    pub fn state(&self) -> SoundState {
        let s = self.shared.lock();
        if s.heard
            .is_some_and(|t| t.elapsed() < Duration::from_secs(3))
        {
            SoundState::On
        } else if s.unsupported {
            SoundState::Unsupported
        } else {
            SoundState::None
        }
    }
}

// -------------------------------------------------------------- network side

/// A piece of the stream, with its time in µs since the first picture.
pub enum Out {
    Video { item: Item, dts: i64, pts: i64 },
    Aac { ts: i64, data: Vec<u8> },
}

impl Out {
    fn ts(&self) -> i64 {
        match self {
            Out::Video { dts, .. } => *dts,
            Out::Aac { ts, .. } => *ts,
        }
    }
}

/// The longest the picture waits for sound to go before it.
const MAX_WAIT_US: i64 = 800_000;

/// Encodes the sound and hands it out with the picture, in order of time: not
/// every server takes sound that comes after a later picture. One for each
/// connection.
pub struct Interleave {
    clock: Clock,
    encoder: AacEncoder,
    /// When the frames in the encoder are heard.
    inside: VecDeque<i64>,
    /// Where the track began, and the samples since: its times have no steps,
    /// which players and servers would each handle in their own way.
    start: Option<i64>,
    n: i64,
    /// Less than a frame, for the encoder.
    pcm: Vec<Sample>,
    /// The next sound comes after silence, or something is missing before it.
    fade_in: bool,
    last_sound: i64,
    /// Pictures that wait for the sound before them, and sound that waits for
    /// the pictures before it.
    pictures: VecDeque<Out>,
    sounds: VecDeque<Out>,
}

impl Interleave {
    pub fn new() -> Self {
        let mut encoder = AacEncoder::new(AacEncoderConfig {
            bitrate_bps: BITRATE,
            ..Default::default()
        });
        encoder.set_streaming(true);
        Self {
            clock: Clock::new(),
            encoder,
            inside: VecDeque::new(),
            start: None,
            n: 0,
            pcm: Vec::new(),
            fade_in: false,
            last_sound: -1,
            pictures: VecDeque::new(),
            sounds: VecDeque::new(),
        }
    }

    /// One picture in; what can go out now.
    pub fn item(&mut self, mut item: Item) -> Vec<Out> {
        let (dts, pts) = self.clock.item(&item);
        let shift = dts - item.dts_us;
        let sound = std::mem::take(&mut item.sound);
        let plain = sound.is_empty() && self.inside.is_empty();
        self.pictures.push_back(Out::Video { item, dts, pts });
        for c in sound {
            self.sound(c.ts_us + shift, c.pcm.filter(|_| !c.turn.over()));
        }
        // Without sound, or with sound held up, the picture goes on.
        let until = if plain {
            dts
        } else {
            self.last_sound.max(dts - MAX_WAIT_US)
        };
        let mut out = Vec::new();
        loop {
            let v = self.pictures.front().map(Out::ts);
            let a = self.sounds.front().map(Out::ts);
            if a.is_some_and(|a| a <= dts && v.is_none_or(|v| a < v)) {
                out.extend(self.sounds.pop_front());
            } else if v.is_some_and(|v| v <= until) {
                out.extend(self.pictures.pop_front());
            } else {
                return out;
            }
        }
    }

    /// A frame of sound that is heard at `t`.
    fn sound(&mut self, t: i64, pcm: Option<Vec<Sample>>) {
        let mut pcm = pcm.unwrap_or_else(|| vec![[0.0; 2]; FRAME]);
        let gap = self.start.map(|s| t - s - at(self.n));
        match gap {
            // In step, but for rounding.
            Some(-1_000..=1_000) => {}
            // It waited longer than what went before: silence until then.
            Some(1_001..=2_000_000) => {
                let n = gap.unwrap_or(0) * RATE as i64 / 1_000_000;
                self.encode(&vec![[0.0; 2]; n as usize]);
                self.fade_in = true;
            }
            // Or shorter: it would be heard on top of what went before.
            Some(-2_000_000..=-1_001) => {
                self.fade_in = true;
                return;
            }
            _ => {
                // The start, or the clock jumped.
                self.encode(&vec![[0.0; 2]; (FRAME - self.pcm.len()) % FRAME]);
                self.start = Some(t);
                self.n = 0;
            }
        }
        if std::mem::take(&mut self.fade_in) {
            for (i, s) in pcm.iter_mut().take(FADE).enumerate() {
                *s = s.map(|v| v * i as f32 / FADE as f32);
            }
        }
        self.encode(&pcm);
    }

    fn encode(&mut self, pcm: &[Sample]) {
        self.pcm.extend_from_slice(pcm);
        let begin = self.n + pcm.len() as i64 - self.pcm.len() as i64;
        self.n += pcm.len() as i64;
        let whole = self.pcm.len() / FRAME;
        for (i, f) in self.pcm.chunks_exact(FRAME).enumerate() {
            let t = self.start.unwrap_or(0) + at(begin + (i * FRAME) as i64);
            self.inside.push_back(t);
            if let Err(e) = self.encoder.push_pcm(f.as_flattened(), 2, RATE) {
                log::warn!("go live: sound: {e}");
            }
        }
        self.pcm.drain(..whole * FRAME);
        while let Ok(p) = self.encoder.next_packet() {
            // What a decoder gives back starts one frame early.
            let Some(t) = self.inside.pop_front() else {
                break;
            };
            let ts = t - at(FRAME as i64);
            if ts < 0 || ts <= self.last_sound {
                continue;
            }
            self.last_sound = ts;
            self.sounds.push_back(Out::Aac { ts, data: p.data });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{nal, track};
    use super::*;

    fn tone(rate: f64, n: std::ops::Range<usize>) -> impl Iterator<Item = Sample> {
        n.map(move |i| {
            let t = i as f64 / rate;
            let w = std::f64::consts::TAU * t;
            [
                (w * 440.0).sin() as f32 * 0.5,
                (w * 1000.0).sin() as f32 * 0.25,
            ]
        })
    }

    /// How strong `hz` is in one channel, 0..1.
    fn strength(s: &[Sample], ch: usize, hz: f64) -> f64 {
        let (mut a, mut b) = (0.0, 0.0);
        for (i, s) in s.iter().enumerate() {
            let w = std::f64::consts::TAU * hz * i as f64 / RATE as f64;
            a += s[ch] as f64 * w.cos();
            b += s[ch] as f64 * w.sin();
        }
        2.0 * (a * a + b * b).sqrt() / s.len() as f64
    }

    fn picture(i: i64, sound: &Sound) -> Item {
        let us = 9_000_000 + i * 40_000;
        Item {
            track: Arc::new(track()),
            key: i % 50 == 0,
            ts_us: us,
            dts_us: us,
            data: nal(&[0x65, 1]),
            sound: sound.upto(us),
        }
    }

    /// Wait until the decoding thread has taken everything in.
    fn settle(s: &Sound) {
        for _ in 0..5_000 {
            if s.waiting.load(Ordering::Relaxed) == 0 {
                // It is still at work on the last one.
                std::thread::sleep(Duration::from_millis(5));
                return;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        panic!("the sound thread is stuck");
    }

    #[test]
    fn packets_out_of_order_are_put_back() {
        let s = Sound::new(false);
        s.event(&VideoEvent::AudioConfig {
            codec: "ulaw".into(),
            sample_rate: 8_000,
            channels: 1,
            description: Vec::new(),
        });
        // 20 ms each. 3 comes after 4 (twice) and 5, 7 twice, 9 never, 6 much too late.
        // Then the clock starts over.
        for n in [0, 1, 2, 4, 4, 5, 3, 6, 7, 7, 8, 10, 11, 12, 6, 13, 500, 501] {
            s.event(&VideoEvent::Audio {
                timestamp_us: n * 20_000,
                data: vec![0x80 + n as u8 % 100; 160],
            });
        }
        settle(&s);
        let q = &s.shared.lock().buffer.q;
        let got: Vec<f32> = q.iter().step_by(160).map(|s| s[0]).collect();
        // Silence where 9 is missing.
        let want = [0, 1, 2, 3, 4, 5, 6, 7, 8, 127, 10, 11, 12, 13, 44, 45].map(|n| ulaw(0x80 + n));
        assert_eq!(got, want);
    }

    #[test]
    fn frames_of_sound_follow_the_picture_without_adding_up_errors() {
        let mut p = Pace::default();
        let mut got = Vec::new();
        for i in 0..90_000i64 {
            got.extend(p.due(i * 40_000).0);
        }
        // An hour: 48000 samples a second to the frame.
        assert_eq!(got.len(), 3600 * 48_000 / 1024 - 1);
        assert!(got
            .windows(2)
            .all(|w| (21_333..=21_334).contains(&(w[1] - w[0]))));
        // Half a second late is filled in; a new clock starts afresh.
        let t = 90_000 * 40_000;
        assert_eq!(p.due(t + 500_000).0.len(), 25);
        let (v, jumped) = p.due(5);
        assert!(jumped);
        assert_eq!(v, [5]);
        assert!(p.due(60_000_000).1);
    }

    /// Cameras' clocks run a little fast or slow: over some minutes the
    /// sound neither runs out nor piles up, and stays clean.
    #[test]
    fn a_clock_that_runs_differently_makes_no_gaps() {
        for (rate, off) in [
            (48_000u32, 1.0002),
            (48_000, 0.9998),
            (44_100, 1.0001),
            (8_000, 1.0),
        ] {
            let mut b = Buffer::new();
            let real = rate as f64 * off;
            let (mut fed, mut pulled) = (0usize, 0i64);
            let mut out = Vec::new();
            for ms in (0..200_000).step_by(20) {
                let n = (real * (ms + 20) as f64 / 1000.0) as usize;
                b.push(rate, tone(rate as f64, fed..n));
                fed = n;
                while at(pulled * FRAME as i64) <= ms * 1000 {
                    pulled += 1;
                    let s = b.pull(0);
                    if ms > 5_000 {
                        out.extend(s.expect("a gap"));
                    }
                }
                assert!(ms < 5_000 || b.playing, "ran dry at {ms} ms");
            }
            assert!(b.seconds() < 0.12, "{rate} {off}: {} s wait", b.seconds());
            for part in [&out[..96_000], &out[out.len() - 96_000..]] {
                // One in five thousand is 0.09 Hz at 440: still in step for a tenth of a second.
                for p in part.chunks(4_800) {
                    assert!((strength(p, 0, 440.0) - 0.5).abs() < 0.02);
                    assert!((strength(p, 1, 1000.0) - 0.25).abs() < 0.02);
                }
            }
            // No clicks: a 1 kHz tone at a quarter moves less than this a sample.
            let step = out
                .windows(2)
                .map(|w| (w[1][1] - w[0][1]).abs())
                .fold(0.0, f32::max);
            assert!(step < 0.036, "{rate} {off}: a step of {step}");
        }
    }

    #[test]
    fn running_dry_fades_to_silence_and_comes_back() {
        let mut b = Buffer::new();
        b.push(RATE, tone(48_000.0, 0..10_000));
        let mut out = Vec::new();
        let mut n = 0;
        while let Some(s) = b.pull(0) {
            out.extend(s);
            n += 1;
            assert!(n < 20);
        }
        assert!(b.target > TARGET_S);
        assert_eq!(*out.last().unwrap(), [0.0; 2]);
        let big = |v: &[Sample]| {
            v.windows(2)
                .map(|w| (w[1][0] - w[0][0]).abs())
                .fold(0.0, f32::max)
        };
        assert!(big(&out) < 0.04, "{}", big(&out));
        assert!(b.pull(0).is_none());
        b.push(RATE, tone(48_000.0, 0..10_000));
        let s = b.pull(0).expect("plays again");
        assert_eq!(s[0], [0.0; 2]);
        // Far too much at once: the oldest goes.
        b.push(RATE, tone(48_000.0, 0..480_000));
        assert!(b.seconds() <= CAP_S);
        for _ in 0..200 {
            b.push(RATE, tone(48_000.0, 0..1024));
            b.pull(0);
        }
        assert!(b.seconds() < MAX_S + MAX_TARGET_S, "{}", b.seconds());
    }

    /// Turned off, or another camera: what still waits for the network goes
    /// out silent, and so does what the decoder had not taken yet.
    #[test]
    fn cleared_sound_is_not_heard() {
        let s = Sound::new(false);
        let mut items = Vec::new();
        for i in 0..50 {
            s.pcm(8_000, 1, &[0, 0x40].repeat(320));
            settle(&s);
            items.push(picture(i, &s));
        }
        let loud = |i: &Item| i.sound.iter().any(|c| c.pcm.is_some());
        assert!(loud(items.last().unwrap()));
        s.pcm(8_000, 1, &[0, 0x40].repeat(8_000));
        s.clear();
        assert!(!loud(&picture(50, &s)));
        settle(&s);
        assert!(s.shared.lock().buffer.q.is_empty());
        assert_eq!(s.state(), SoundState::None);
        let mut il = Interleave::new();
        let mut d = AacDecoder::with_config_bytes(&AAC_CONFIG).unwrap();
        let mut n = 0;
        for o in items.into_iter().flat_map(|i| il.item(i)) {
            if let Out::Aac { data, .. } = o {
                let f = d.decode(&data, None).unwrap();
                assert!(f.samples.iter().all(|v| v.abs() < 0.001));
                n += 1;
            }
        }
        assert!(n > 50, "{n}");
        // And the next camera's is.
        s.pcm(8_000, 1, &[0, 0x40].repeat(8_000));
        settle(&s);
        assert!(loud(&picture(51, &s)));
    }

    /// The network's delay changes: soon after, the sound is where it was
    /// against the picture again, without a click.
    #[test]
    fn a_change_of_delay_is_put_right() {
        for (before, after) in [(300, 0), (0, 200)] {
            let mut b = Buffer::new();
            b.target = 0.3;
            let (mut fed, mut pulled) = (0usize, 0i64);
            let mut out = Vec::new();
            for ms in (400..20_000usize).step_by(20) {
                let n = (ms - if ms < 6_000 { before } else { after }) * 48;
                b.push(RATE, tone(48_000.0, fed..n.max(fed)));
                fed = n.max(fed);
                while at(pulled * FRAME as i64) <= (ms as i64 - 400) * 1000 {
                    pulled += 1;
                    out.extend(b.pull(0).unwrap_or_default());
                }
            }
            assert!(b.playing && b.off.abs() < 30_000.0, "{}", b.off);
            let off = b.wait() - b.waited;
            assert!(off.abs() < 50_000, "{before} {after}: {off}");
            let step = out
                .windows(2)
                .map(|w| (w[1][1] - w[0][1]).abs())
                .fold(0.0, f32::max);
            assert!(step < 0.05, "{before} {after}: a step of {step}");
        }
    }

    /// From G.711 packets to AAC frames: heard where they belong, in order
    /// with the picture, and no picture is lost.
    #[test]
    fn sound_and_picture_come_out_in_order() {
        let s = Sound::new(false);
        s.event(&VideoEvent::AudioConfig {
            codec: "pcm".into(),
            sample_rate: 1,
            channels: 1,
            description: vec![],
        });
        s.event(&VideoEvent::AudioConfig {
            codec: "alaw".into(),
            sample_rate: 8_000,
            channels: 1,
            description: vec![],
        });
        let mut il = Interleave::new();
        let mut out = Vec::new();
        for i in 0..250i64 {
            // From 4 s on, a square wave of 500 Hz.
            if i >= 100 {
                let data = (0..320).map(|k| if k / 8 % 2 == 0 { 0xa5 } else { 0x25 });
                s.event(&VideoEvent::Audio {
                    timestamp_us: i * 40_000,
                    data: data.collect(),
                });
                settle(&s);
            }
            out.extend(il.item(picture(i, &s)));
        }
        assert_eq!(s.state(), SoundState::On);
        assert!(out.windows(2).all(|w| w[0].ts() <= w[1].ts()));
        let shown: Vec<i64> = out
            .iter()
            .filter(|o| matches!(o, Out::Video { .. }))
            .map(Out::ts)
            .collect();
        assert!(shown.len() >= 245, "{}", shown.len());
        assert!(shown
            .iter()
            .enumerate()
            .all(|(i, t)| *t == i as i64 * 40_000));
        let mut d = AacDecoder::with_config_bytes(&AAC_CONFIG).unwrap();
        let mut pcm: Vec<(i64, Vec<Sample>)> = Vec::new();
        for o in &out {
            if let Out::Aac { ts, data } = o {
                let f = d.decode(data, None).unwrap();
                assert_eq!((f.sample_rate, f.channels), (RATE, 2));
                pcm.push((*ts, stereo(&f.samples, 2).collect()));
            }
        }
        // Even steps, also where the tone begins.
        let steps: Vec<i64> = pcm.windows(2).map(|w| w[1].0 - w[0].0).collect();
        assert!(
            steps.iter().all(|s| (21_333..=21_334).contains(s)),
            "{steps:?}"
        );
        let first = pcm.iter().find(|(_, s)| strength(s, 0, 500.0) > 0.05);
        // The packet came with the picture at 4 s, and holds what was heard up to then.
        let first = first.expect("the tone").0;
        assert!((3_960_000..=4_060_000).contains(&first), "{first}");
        let (_, end) = pcm.last().unwrap();
        assert!(strength(end, 0, 500.0) > 0.1 && strength(end, 1, 500.0) > 0.1);
    }

    #[test]
    fn a_stream_without_sound_passes_straight_through() {
        let s = Sound::new(false);
        let mut il = Interleave::new();
        for i in 0..5 {
            let mut p = picture(i, &s);
            p.sound.clear();
            let o = il.item(p);
            assert!(matches!(o[..], [Out::Video { dts, .. }] if dts == i * 40_000));
        }
        assert_eq!(s.state(), SoundState::None);
    }

    /// Damaged packets from the network: nothing breaks, no loud noise, and
    /// good sound after them plays.
    #[test]
    fn damaged_sound_does_no_harm() {
        let mut x = 1u32;
        let mut rnd = move || {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            x as u8
        };
        for (codec, asc) in [("opus", vec![]), ("mp4a.40.2", AAC_CONFIG.to_vec())] {
            let s = Sound::new(false);
            s.event(&VideoEvent::AudioConfig {
                codec: codec.into(),
                sample_rate: RATE,
                channels: 2,
                description: asc,
            });
            for i in 0..400 {
                let n = 1 + rnd() as usize;
                s.event(&VideoEvent::Audio {
                    timestamp_us: i * 20_000,
                    data: (0..n).map(|_| rnd()).collect(),
                });
                s.upto(i * 20_000);
                if i % 50 == 0 {
                    settle(&s);
                }
            }
            settle(&s);
            assert!(s
                .shared
                .lock()
                .buffer
                .q
                .iter()
                .flatten()
                .all(|v| v.abs() <= 1.0));
            s.clear();
            s.pcm(16_000, 1, &[0, 0x40].repeat(8_000));
            settle(&s);
            assert_eq!(s.shared.lock().buffer.rate, 16_000);
        }
    }
}
