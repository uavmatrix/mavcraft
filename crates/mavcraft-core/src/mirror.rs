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

/// How far apart the two copies of a message may arrive: covers one link
/// being slower than the other (a relayed direct link).
const WINDOW: Duration = Duration::from_secs(5);
/// How long a message is remembered. A message older than [`WINDOW`] has had
/// its chance to match: those tell how much of a link's traffic matches.
const HOLD: Duration = Duration::from_secs(10);
/// Messages seen on both links before they count as one vehicle.
const NEEDED: u32 = 3;
/// A match counts this long while both links talk; after that it must be
/// seen again. Once one of them goes quiet there is nothing to match, and
/// the match holds for as long as the other keeps talking.
const VALID: Duration = Duration::from_secs(30);
/// Of the messages on either link, at least this share (in tenths) must
/// also come on the other one. Less means another vehicle with the same id
/// talks on one of them too: then it is a clash after all.
const SHARE_TENTHS: usize = 7;
/// At most this many messages remembered per vehicle and link.
const KEEP: usize = 1024;

struct Seen {
    hash: u64,
    at: Instant,
    /// Links this message also came on.
    also_on: Vec<u32>,
}

struct Prints {
    /// The last attitude on this link, to skip messages that repeat it.
    last: Option<[u32; 3]>,
    /// The last ATTITUDE on this link, changed or not.
    heard: Instant,
    seen: VecDeque<Seen>,
}

struct Pair {
    count: u32,
    last: Instant,
    /// False once other traffic on the links showed two vehicles, until a new
    /// match says otherwise. Kept apart from the messages that showed it,
    /// which are forgotten when one of the links goes quiet.
    holds: bool,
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
        // Links not heard for a while: forget them. A link that keeps
        // sending the same attitude is still heard and keeps its `last`.
        self.prints
            .retain(|_, p| now.duration_since(p.heard) <= HOLD);
        // Both links of a pair went quiet: whatever talks there next may be
        // another vehicle.
        let prints = &self.prints;
        self.pairs.retain(|(s, a, b), _| {
            prints.contains_key(&(*s, *a)) || prints.contains_key(&(*s, *b))
        });
        let att = [a.roll.to_bits(), a.pitch.to_bits(), a.yaw.to_bits()];
        let p = self.prints.entry((sysid, link)).or_insert(Prints {
            last: None,
            heard: now,
            seen: VecDeque::new(),
        });
        p.heard = now;
        while p
            .seen
            .front()
            .is_some_and(|e| now.duration_since(e.at) > HOLD)
            || p.seen.len() >= KEEP
        {
            p.seen.pop_front();
        }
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
        let hash = h.finish();

        // The same message on other links of this vehicle, not yet matched there.
        let mut others = Vec::new();
        for ((s, l), q) in self.prints.iter_mut() {
            if *s != sysid || *l == link {
                continue;
            }
            if let Some(e) = q.seen.iter_mut().rev().find(|e| {
                e.hash == hash && now.duration_since(e.at) <= WINDOW && !e.also_on.contains(&link)
            }) {
                e.also_on.push(link);
                others.push(*l);
            }
        }
        if let Some(p) = self.prints.get_mut(&(sysid, link)) {
            p.seen.push_back(Seen {
                hash,
                at: now,
                also_on: others.clone(),
            });
        }
        // Too little in common on a pair of this link: two vehicles.
        let apart: Vec<_> = self
            .pairs
            .keys()
            .filter(|(s, a, b)| *s == sysid && (*a == link || *b == link))
            .filter(|(s, a, b)| {
                !(self.mostly_shared(*s, *a, *b, now) && self.mostly_shared(*s, *b, *a, now))
            })
            .copied()
            .collect();
        let mut found = Vec::new();
        for other in others {
            let pair = self
                .pairs
                .entry(pair_key(sysid, link, other))
                .or_insert(Pair {
                    count: 0,
                    last: now,
                    holds: true,
                });
            if now.duration_since(pair.last) > VALID {
                pair.count = 0;
            }
            pair.count += 1;
            pair.last = now;
            pair.holds = true;
            if pair.count == NEEDED {
                found.push(other);
            }
        }
        for k in apart {
            if let Some(p) = self.pairs.get_mut(&k) {
                p.holds = false;
            }
        }
        found
    }

    /// Enough of `link`'s settled messages (old enough to have had their
    /// chance) also came on `other`. Too few settled yet: true. When `other`
    /// went quiet, only messages that had their full chance before that
    /// count: a slower link takes the copies on their way down with it.
    fn mostly_shared(&self, sysid: u8, link: u32, other: u32, now: Instant) -> bool {
        let Some(p) = self.prints.get(&(sysid, link)) else {
            return true;
        };
        let Some(until) = self.prints.get(&(sysid, other)).map(|q| q.heard) else {
            return true;
        };
        let settled = p
            .seen
            .iter()
            .filter(|e| now.duration_since(e.at) > WINDOW && e.at + WINDOW <= until);
        let (mut total, mut shared) = (0usize, 0usize);
        for e in settled {
            total += 1;
            if e.also_on.contains(&other) {
                shared += 1;
            }
        }
        total < NEEDED as usize || shared * 10 >= total * SHARE_TENTHS
    }

    /// `sysid` on links `a` and `b` is one vehicle, by recent messages, and
    /// no other vehicle with that id talks on either link.
    pub(crate) fn same(&self, sysid: u8, a: u32, b: u32) -> bool {
        self.same_at(sysid, a, b, Instant::now())
    }

    fn same_at(&self, sysid: u8, a: u32, b: u32, now: Instant) -> bool {
        let talks = |l: u32| {
            self.prints
                .get(&(sysid, l))
                .is_some_and(|p| now.duration_since(p.heard) <= HOLD)
        };
        // One link went down: the vehicle on the other is still the same one.
        let one_quiet = talks(a) != talks(b);
        self.pairs.get(&pair_key(sysid, a, b)).is_some_and(|p| {
            p.count >= NEEDED && p.holds && (one_quiet || now.duration_since(p.last) <= VALID)
        }) && self.mostly_shared(sysid, a, b, now)
            && self.mostly_shared(sysid, b, a, now)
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

    #[test]
    fn a_still_link_is_not_forgotten_while_it_talks() {
        // Two still simulators with the same id, and a third, moving vehicle:
        // its messages must not make the still links forget their last attitude.
        let mut m = Mirrors::default();
        let t0 = Instant::now();
        for i in 0..200u32 {
            let now = t0 + Duration::from_millis(100 * i as u64);
            m.on_attitude(1, 1, 10, &att(1000, 0.0), now);
            m.on_attitude(1, 1, 20, &att(1000, 0.0), now);
            m.on_attitude(2, 1, 30, &att(1000 + i, 0.001 * i as f32), now);
        }
        // Only the very first message (no attitude before it) counted.
        assert!(m.pairs.values().all(|p| p.count < NEEDED));
    }

    #[test]
    fn one_link_going_down_is_not_a_clash() {
        // On links 10 and 20 for 20 s, then only on 20 (link 10 is down).
        let mut m = Mirrors::default();
        let t0 = Instant::now();
        for i in 0..1000u32 {
            let now = t0 + Duration::from_millis(100 * i as u64);
            let a = att(1000 + i * 100, 0.001 * i as f32);
            if i < 200 {
                m.on_attitude(3, 1, 10, &a, now);
            }
            m.on_attitude(3, 1, 20, &a, now);
            assert!(i < 10 || m.same_at(3, 10, 20, now), "clash after {i}");
        }
        // Link 10 is back with another vehicle that has the same id.
        let mut clash = false;
        for i in 1000..1100u32 {
            let now = t0 + Duration::from_millis(100 * i as u64);
            m.on_attitude(3, 1, 20, &att(1000 + i * 100, 0.001 * i as f32), now);
            m.on_attitude(3, 1, 10, &att(9000 + i * 100, 0.002 * i as f32), now);
            clash |= !m.same_at(3, 10, 20, now);
        }
        assert!(clash);
    }

    #[test]
    fn a_disproved_match_does_not_come_back_when_a_link_goes_quiet() {
        // One vehicle on links 10 and 20; then link 20 carries another one
        // with the same id, and link 10 goes down.
        let mut m = Mirrors::default();
        let t0 = Instant::now();
        let mut clash = false;
        for i in 0..1000u32 {
            let now = t0 + Duration::from_millis(100 * i as u64);
            let a = att(1000 + i * 100, 0.001 * i as f32);
            if i < 300 {
                m.on_attitude(3, 1, 10, &a, now);
            }
            if i < 100 {
                m.on_attitude(3, 1, 20, &a, now);
            } else {
                m.on_attitude(3, 1, 20, &att(9000 + i * 100, 0.002 * i as f32), now);
            }
            if i > 200 {
                assert!(!m.same_at(3, 10, 20, now), "one vehicle again after {i}");
                clash = true;
            }
        }
        assert!(clash);
    }

    #[test]
    fn a_slow_link_going_down_is_not_a_clash() {
        // Link 10 is a relay 4 s behind. It stops with copies on their way.
        let mut m = Mirrors::default();
        let t0 = Instant::now();
        let a = |i: u32| att(1000 + i * 100, 0.001 * i as f32);
        for i in 0..1000u32 {
            let now = t0 + Duration::from_millis(100 * i as u64);
            m.on_attitude(3, 1, 20, &a(i), now);
            if (40..200).contains(&i) {
                m.on_attitude(3, 1, 10, &a(i - 40), now);
            }
            assert!(i < 60 || m.same_at(3, 10, 20, now), "clash after {i}");
        }
    }

    #[test]
    fn a_match_ends_when_both_links_went_quiet() {
        let mut m = Mirrors::default();
        let t0 = Instant::now();
        for i in 0..20u32 {
            let now = t0 + Duration::from_millis(100 * i as u64);
            let a = att(1000 + i * 100, 0.001 * i as f32);
            m.on_attitude(3, 1, 10, &a, now);
            m.on_attitude(3, 1, 20, &a, now);
        }
        // A minute later something with this id talks on one of them.
        let later = t0 + Duration::from_secs(60);
        m.on_attitude(3, 1, 20, &att(500, 0.5), later);
        assert!(!m.same_at(3, 10, 20, later));
    }

    #[test]
    fn another_vehicle_on_a_mirrored_link_is_a_clash() {
        // Vehicle A on links 10 and 20, and vehicle B with the same id on 20.
        let mut m = Mirrors::default();
        let t0 = Instant::now();
        for i in 0..100u32 {
            let now = t0 + Duration::from_millis(100 * i as u64);
            let a = att(1000 + i * 100, 0.001 * i as f32);
            m.on_attitude(3, 1, 10, &a, now);
            m.on_attitude(3, 1, 20, &a, now);
            m.on_attitude(3, 1, 20, &att(5000 + i * 100, 0.002 * i as f32), now);
        }
        assert!(m.pairs.values().any(|p| p.count >= NEEDED));
        let now = t0 + Duration::from_millis(9_950);
        assert!(m.mostly_shared(3, 10, 20, now));
        assert!(!m.mostly_shared(3, 20, 10, now));
    }
}
