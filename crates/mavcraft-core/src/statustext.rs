//! STATUSTEXT messages put back together. Text longer than 50 characters
//! comes in chunks that share an id; a chunk with a NUL in it is the last one.
//! A chunk can be late, come twice or never come at all: what did come is
//! shown anyway, with an ellipsis where text is missing.

use mavlink::dialects::ardupilotmega::{MavMessage, STATUSTEXT_DATA};
use std::collections::BTreeMap;

/// How long a chunk is waited for after the one before, in ms.
const WAIT_MS: u64 = 1000;
/// Texts put together at the same time, at most.
const MAX_OPEN: usize = 8;

#[derive(Clone)]
struct Open {
    id: u16,
    /// When its latest chunk came, ms.
    at: u64,
    severity: u8,
    chunks: BTreeMap<u8, String>,
    /// Number of the last chunk, once that one is in.
    last: Option<u8>,
    /// Whole and handed out; kept a moment so a repeated chunk is known as one.
    done: bool,
}

impl Open {
    fn fresh(&self, now: u64) -> bool {
        // A log that is being played can also jump back.
        now.abs_diff(self.at) < WAIT_MS
    }

    fn whole(&self) -> bool {
        self.last
            .is_some_and(|l| self.chunks.keys().copied().eq(0..=l))
    }

    fn text(&self) -> Option<String> {
        let mut out = String::new();
        let mut next = 0u16;
        for (&n, part) in &self.chunks {
            if u16::from(n) != next {
                out.push_str(if out.is_empty() { "… " } else { " … " });
            }
            out.push_str(part);
            next = u16::from(n) + 1;
        }
        if self.last.is_none() {
            out.push_str(" …");
        }
        tidy(&out).filter(|t| t.chars().any(char::is_alphanumeric))
    }

    fn cut(self) -> Option<CutText> {
        let text = self.text()?;
        Some(CutText {
            at: self.at,
            severity: self.severity,
            text,
        })
    }
}

/// A text with chunks missing.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct CutText {
    /// When its latest chunk came, on the clock given to [`TextJoiner::push`].
    pub at: u64,
    pub severity: u8,
    pub text: String,
}

#[derive(Clone, Default)]
pub(crate) struct TextJoiner {
    open: Vec<Open>,
    /// Given up on before their time (see `push`), not handed out yet.
    cut: Vec<CutText>,
}

impl TextJoiner {
    /// The whole text once all its chunks are in, trimmed, or None while
    /// waiting or when empty. `now`: any clock in ms.
    pub(crate) fn push(&mut self, s: &STATUSTEXT_DATA, now: u64) -> Option<String> {
        let raw = s.text.to_str().unwrap_or("");
        let part = raw.trim_end_matches('\0');
        if s.id == 0 {
            return tidy(part);
        }
        let seq = s.chunk_seq;
        if let Some(i) = self.open.iter().position(|o| o.id == s.id) {
            let o = &self.open[i];
            if o.fresh(now) && o.chunks.get(&seq).is_some_and(|c| c == part) {
                return None; // the same chunk again
            }
            // The id is used again, for another text (a vehicle that restarted).
            if o.done || !o.fresh(now) || o.chunks.contains_key(&seq) {
                self.give_up(i);
            }
        }
        let i = match self.open.iter().position(|o| o.id == s.id) {
            Some(i) => i,
            None => {
                if self.open.len() >= MAX_OPEN {
                    self.give_up(0);
                }
                self.open.push(Open {
                    id: s.id,
                    at: now,
                    severity: s.severity as u8,
                    chunks: BTreeMap::new(),
                    last: None,
                    done: false,
                });
                self.open.len() - 1
            }
        };
        let o = &mut self.open[i];
        o.at = now;
        if part.len() < 50 || raw.contains('\0') {
            o.last = Some(seq);
        }
        o.chunks.insert(seq, part.to_string());
        o.done = o.whole();
        if o.done {
            o.text()
        } else {
            None
        }
    }

    fn give_up(&mut self, i: usize) {
        let o = self.open.remove(i);
        if !o.done {
            self.cut.extend(o.cut());
        }
    }

    /// Texts whose missing chunks are not coming any more, as far as they came.
    pub(crate) fn take_cut(&mut self, now: u64) -> Vec<CutText> {
        while let Some(i) = self.open.iter().position(|o| !o.fresh(now)) {
            self.give_up(i);
        }
        std::mem::take(&mut self.cut)
    }

    /// Every text that isn't whole yet, without waiting any longer.
    fn take_rest(&mut self) -> Vec<CutText> {
        while !self.open.is_empty() {
            self.give_up(0);
        }
        std::mem::take(&mut self.cut)
    }
}

/// The texts of a recorded log. Each component numbers its own texts.
#[derive(Default)]
pub(crate) struct LogTexts {
    joiners: BTreeMap<u8, TextJoiner>,
}

/// A text from a log: when (µs), severity, text.
pub(crate) type LogText = (u64, u8, String);

impl LogTexts {
    /// The texts that are whole with this message, or given up on by now.
    pub(crate) fn push(&mut self, compid: u8, s: &STATUSTEXT_DATA, t_us: u64) -> Vec<LogText> {
        let joiner = self.joiners.entry(compid).or_default();
        let whole = joiner.push(s, t_us / 1000);
        let mut out = from_cut(joiner.take_cut(t_us / 1000));
        out.extend(whole.map(|text| (t_us, s.severity as u8, text)));
        out
    }

    /// The end of the log: the rest, as far as it came.
    pub(crate) fn finish(mut self) -> Vec<LogText> {
        let rest = self.joiners.values_mut().map(TextJoiner::take_rest);
        rest.flat_map(from_cut).collect()
    }
}

fn from_cut(cut: Vec<CutText>) -> Vec<LogText> {
    let us = |c: CutText| (c.at * 1000, c.severity, c.text);
    cut.into_iter().map(us).collect()
}

/// Trimmed, without what PX4 puts after a tab (an optional longer description).
fn tidy(text: &str) -> Option<String> {
    let text = text.split('\t').next().unwrap_or("").trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// The start of a text up to where a chunk is missing.
pub(crate) fn before_cut(text: &str) -> &str {
    text.split('…').next().unwrap_or("").trim_end()
}

/// What a vehicle says while it answers a command or a plan: the reason of a
/// refusal is often in there.
#[derive(Default)]
pub(crate) struct Heard {
    joiner: TextJoiner,
    /// (severity, text)
    pub said: Vec<(u8, String)>,
}

impl Heard {
    pub(crate) fn hear(&mut self, m: &MavMessage) {
        if let MavMessage::STATUSTEXT(t) = m {
            // No clock: an exchange is over within seconds, and `finish` ends it.
            if let Some(text) = self.joiner.push(t, 0) {
                self.said.push((t.severity as u8, text));
            }
        }
    }

    /// No more is waited for: take what came of the texts with chunks missing.
    pub(crate) fn finish(&mut self) {
        let rest = self.joiner.take_rest();
        self.said
            .extend(rest.into_iter().map(|c| (c.severity, c.text)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mavlink::dialects::ardupilotmega::MavSeverity;

    const A: &str = "Arming denied: the first chunk of this text is 50. ";
    const B: &str = "and the second chunk of it is just as long as that";

    fn chunk(id: u16, chunk_seq: u8, t: &str) -> STATUSTEXT_DATA {
        STATUSTEXT_DATA {
            severity: MavSeverity::MAV_SEVERITY_CRITICAL,
            text: t.into(),
            id,
            chunk_seq,
        }
    }

    fn a() -> &'static str {
        &A[..50]
    }

    fn texts(c: Vec<CutText>) -> Vec<String> {
        c.into_iter().map(|c| c.text).collect()
    }

    #[test]
    fn the_last_chunk_lost_shows_what_came() {
        let mut j = TextJoiner::default();
        assert_eq!(j.push(&chunk(5, 0, a()), 100), None);
        assert!(j.take_cut(1000).is_empty(), "still waiting");
        assert_eq!(
            j.take_cut(1100),
            [CutText {
                at: 100,
                severity: 2,
                text: format!("{} …", a())
            }]
        );
        assert!(j.take_cut(9000).is_empty(), "only once");
    }

    #[test]
    fn a_missing_first_or_middle_chunk_is_marked() {
        let mut j = TextJoiner::default();
        assert_eq!(j.push(&chunk(5, 1, "the end"), 0), None);
        assert_eq!(texts(j.take_cut(1000)), ["… the end"]);
        j.push(&chunk(6, 0, a()), 2000);
        j.push(&chunk(6, 2, "the end"), 2010);
        assert_eq!(texts(j.take_cut(3010)), [format!("{} … the end", a())]);
    }

    #[test]
    fn late_and_repeated_chunks() {
        let mut j = TextJoiner::default();
        let whole = format!("{}{B}, end", a());
        // Out of order, with another text in between.
        assert_eq!(j.push(&chunk(5, 0, a()), 0), None);
        assert_eq!(j.push(&chunk(5, 2, ", end"), 10), None);
        assert_eq!(j.push(&chunk(6, 0, "Short"), 20).as_deref(), Some("Short"));
        assert_eq!(j.push(&chunk(0, 0, "Old"), 20).as_deref(), Some("Old"));
        assert_eq!(j.push(&chunk(5, 1, B), 30), Some(whole));
        // A chunk that comes twice is not a new text.
        assert_eq!(j.push(&chunk(5, 2, ", end"), 40), None);
        assert_eq!(j.push(&chunk(6, 0, "Short"), 40), None);
        assert!(j.take_cut(5000).is_empty());
        // The id again, later: another text.
        assert_eq!(
            j.push(&chunk(6, 0, "Short"), 9000).as_deref(),
            Some("Short")
        );
    }

    #[test]
    fn an_id_used_again_for_another_text_keeps_both() {
        let mut j = TextJoiner::default();
        j.push(&chunk(1, 0, a()), 0);
        assert_eq!(j.push(&chunk(1, 0, "Reset"), 10).as_deref(), Some("Reset"));
        assert_eq!(texts(j.take_cut(10)), [format!("{} …", a())]);
    }

    #[test]
    fn a_reason_with_its_end_missing_still_counts() {
        let mut h = Heard::default();
        h.hear(&MavMessage::STATUSTEXT(chunk(1, 0, a())));
        assert!(h.said.is_empty());
        h.finish();
        assert_eq!(h.said, [(2, format!("{} …", a()))]);
    }
}
