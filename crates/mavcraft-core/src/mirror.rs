//! The same vehicle heard on two links is not a system id clash. It happens
//! when UAVcast sends a drone's MAVLink both over its direct link and to a
//! UDP destination on the same computer, or with a radio and a network link
//! to one vehicle. Changing the id can't fix that: the new id shows up on
//! both links too.
//!
//! Found by the same ATTITUDE message, byte for byte, arriving on both
//! links. A real IMU never repeats itself, so two vehicles never send the
//! same one. An attitude that doesn't change at all (a simulator standing
//! still) proves nothing and is not counted.

use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::time::{Duration, Instant};

use mavlink::dialects::ardupilotmega::ATTITUDE_DATA;

/// How long a message is remembered: covers one link being slower than the
/// other (a relayed direct link).
const WINDOW: Duration = Duration::from_secs(5);
/// Messages seen on both links before they count as one vehicle.
const NEEDED: u32 = 3;
/// A match counts this long; after that it must be seen again.
const VALID: Duration = Duration::from_secs(30);
/// At most this many messages remembered per vehicle and link.
const KEEP: usize = 512;

#[derive(Default)]
struct Prints {
    /// The last attitude on this link, to skip messages that repeat it.
    last: Option<[u32; 3]>,
    seen: VecDeque<(u64, Instant)>,
}

struct Pair {
    count: u32,
    last: Instant,
}

#[derive(Default)]
pub(crate) struct Mirrors {
    /// Recent ATTITUDE fingerprints by (system id, link id).
    prints: HashMap<(u8, u32), Prints>,
    /// Matches by (system id, lower link id, higher link id).
    pairs: HashMap<(u8, u32, u32), Pair>,
}

fn pair_key(sysid: u8, a: u32, b: u32) -> (u8, u32, u32) {
    (sysid, a.min(b), a.max(b))
}

impl Mirrors {
    /// Note an ATTITUDE from `sysid` on `link`. Returns the links on which
    /// that vehicle was just found to be the same one (once per pair, when
    /// the match is first confirmed).
    pub(crate) fn on_attitude(
        &mut self,
        sysid: u8,
        compid: u8,
        link: u32,
        a: &ATTITUDE_DATA,
        now: Instant,
    ) -> Vec<u32> {
        let att = [a.roll.to_bits(), a.pitch.to_bits(), a.yaw.to_bits()];
        let p = self.prints.entry((sysid, link)).or_default();
        if p.last == Some(att) {
            return Vec::new();
        }
        p.last = Some(att);
        let mut h = DefaultHasher::new();
        (compid, a.time_boot_ms, att).hash(&mut h);
        (
            a.rollspeed.to_bits(),
            a.pitchspeed.to_bits(),
            a.yawspeed.to_bits(),
        )
            .hash(&mut h);
        let h = h.finish();
        while p
            .seen
            .front()
            .is_some_and(|(_, t)| now.duration_since(*t) > WINDOW)
            || p.seen.len() >= KEEP
        {
            p.seen.pop_front();
        }
        p.seen.push_back((h, now));

        // Links not heard for a while: forget them.
        self.prints.retain(|_, p| {
            p.seen
                .back()
                .is_some_and(|(_, t)| now.duration_since(*t) <= WINDOW)
        });

        let others: Vec<u32> = self
            .prints
            .iter()
            .filter(|((s, l), p)| {
                *s == sysid
                    && *l != link
                    && p.seen
                        .iter()
                        .any(|(x, t)| *x == h && now.duration_since(*t) <= WINDOW)
            })
            .map(|((_, l), _)| *l)
            .collect();
        let mut found = Vec::new();
        for other in others {
            let pair = self
                .pairs
                .entry(pair_key(sysid, link, other))
                .or_insert(Pair {
                    count: 0,
                    last: now,
                });
            if now.duration_since(pair.last) > VALID {
                pair.count = 0;
            }
            pair.count += 1;
            pair.last = now;
            if pair.count == NEEDED {
                found.push(other);
            }
        }
        found
    }

    /// `sysid` on links `a` and `b` is one vehicle, by recent messages.
    pub(crate) fn same(&self, sysid: u8, a: u32, b: u32) -> bool {
        self.pairs
            .get(&pair_key(sysid, a, b))
            .is_some_and(|p| p.count >= NEEDED && p.last.elapsed() <= VALID)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn att(ms: u32, roll: f32) -> ATTITUDE_DATA {
        ATTITUDE_DATA {
            time_boot_ms: ms,
            roll,
            pitch: 0.01,
            yaw: 1.2,
            rollspeed: 0.0,
            pitchspeed: 0.0,
            yawspeed: 0.0,
        }
    }

    #[test]
    fn same_messages_on_two_links_are_one_vehicle() {
        let mut m = Mirrors::default();
        let now = Instant::now();
        let mut found = Vec::new();
        for i in 0..5u32 {
            let a = att(1000 + i * 100, 0.001 * i as f32);
            m.on_attitude(3, 1, 10, &a, now);
            found.extend(m.on_attitude(3, 1, 20, &a, now));
        }
        assert_eq!(found, vec![10]);
        assert!(m.same(3, 10, 20) && m.same(3, 20, 10));
        assert!(!m.same(3, 10, 30));
        assert!(!m.same(4, 10, 20));
    }

    #[test]
    fn two_vehicles_are_not_one() {
        let mut m = Mirrors::default();
        let now = Instant::now();
        for i in 0..20u32 {
            m.on_attitude(1, 1, 10, &att(1000 + i * 100, 0.001 * i as f32), now);
            m.on_attitude(1, 1, 20, &att(1000 + i * 100, 0.002 * i as f32), now);
        }
        assert!(!m.same(1, 10, 20));
    }

    #[test]
    fn a_still_attitude_proves_nothing() {
        // Two simulators standing still, started at the same moment.
        let mut m = Mirrors::default();
        let now = Instant::now();
        for _ in 0..20 {
            m.on_attitude(1, 1, 10, &att(1000, 0.0), now);
            m.on_attitude(1, 1, 20, &att(1000, 0.0), now);
        }
        assert!(!m.same(1, 10, 20));
    }
}
