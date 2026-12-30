//! Parameter names that changed between ArduPilot releases.
//!
//! ArduPilot 4.7 renamed many parameters and moved most of them to SI units
//! (`RTL_ALT` in cm became `RTL_ALT_M` in metres, `SR0_*` became `MAV1_*`,
//! `ARMING_CHECK` became `ARMING_SKIPCHK` with inverted bits, ...). The table
//! lives in `ardupilot_renames.json`, shared with the UI.
//!
//! Callers ask for a parameter by either name, in that name's units. When the
//! vehicle doesn't have the name asked for but has its partner, the value is
//! read from or written to the partner and converted. So code written against
//! 4.6 names keeps working on 4.7 and the other way round, without checks for
//! the firmware version at the call site.

use std::collections::HashMap;
use std::sync::LazyLock;

use serde::Deserialize;

/// How a value in one name's units becomes a value in the partner's units.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Convert {
    /// Multiply by this factor.
    Scale(f64),
    /// 4.6 `ARMING_CHECK` (checks to run, bit 0 = all) to 4.7
    /// `ARMING_SKIPCHK` (checks to skip, -1 = skip all).
    ChecksToSkip,
    /// The other way.
    SkipToChecks,
}

/// Bits ArduPilot's own 4.7 conversion knows about, without the old "all" bit.
const CHECK_MASK: i64 = ((1 << 21) - 1) & !1;

impl Convert {
    pub fn apply(self, v: f64) -> f64 {
        match self {
            Convert::Scale(k) => tidy(v * k),
            Convert::ChecksToSkip => {
                let c = v.round() as i64;
                if c == 0 {
                    -1.0
                } else if c & 1 != 0 {
                    0.0
                } else {
                    (!c & CHECK_MASK) as f64
                }
            }
            Convert::SkipToChecks => {
                let s = v.round() as i64;
                if s == 0 {
                    1.0
                } else if s < 0 || s & CHECK_MASK == CHECK_MASK {
                    0.0
                } else {
                    (!s & CHECK_MASK) as f64
                }
            }
        }
    }
}

/// Round to 7 significant digits, which is all a MAVLink float carries, so
/// 2500 cm reads back as 25 m and not 24.999999999999996.
fn tidy(x: f64) -> f64 {
    if x == 0.0 || !x.is_finite() {
        return x;
    }
    let m = 10f64.powi(6 - x.abs().log10().floor() as i32);
    (x * m).round() / m
}

/// The partner of a parameter name: the name it has on the other ArduPilot
/// version, and how to convert a value from the asked name's units to it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Alias {
    pub name: &'static str,
    pub to_partner: Convert,
    pub from_partner: Convert,
}

#[derive(Deserialize)]
struct Table {
    inverted: Vec<(String, String)>,
    renames: Vec<(String, String, f64)>,
}

static ALIASES: LazyLock<HashMap<&'static str, Alias>> = LazyLock::new(|| {
    let t: Table = serde_json::from_str(include_str!("ardupilot_renames.json"))
        .expect("ardupilot_renames.json");
    let leak = |s: String| -> &'static str { Box::leak(s.into_boxed_str()) };
    let mut m = HashMap::new();
    for (old, new, k) in t.renames {
        let (old, new) = (leak(old), leak(new));
        m.insert(
            old,
            Alias {
                name: new,
                to_partner: Convert::Scale(k),
                from_partner: Convert::Scale(1.0 / k),
            },
        );
        m.insert(
            new,
            Alias {
                name: old,
                to_partner: Convert::Scale(1.0 / k),
                from_partner: Convert::Scale(k),
            },
        );
    }
    for (old, new) in t.inverted {
        let (old, new) = (leak(old), leak(new));
        m.insert(
            old,
            Alias {
                name: new,
                to_partner: Convert::ChecksToSkip,
                from_partner: Convert::SkipToChecks,
            },
        );
        m.insert(
            new,
            Alias {
                name: old,
                to_partner: Convert::SkipToChecks,
                from_partner: Convert::ChecksToSkip,
            },
        );
    }
    m
});

/// The other-version name of `name`, if it was renamed.
pub fn alias(name: &str) -> Option<Alias> {
    ALIASES.get(name).copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_loads_both_ways() {
        let a = alias("RTL_ALT").unwrap();
        assert_eq!(a.name, "RTL_ALT_M");
        assert_eq!(a.to_partner.apply(2500.0), 25.0);
        assert_eq!(a.from_partner.apply(25.0), 2500.0);
        let b = alias("RTL_ALT_M").unwrap();
        assert_eq!(b.name, "RTL_ALT");
        assert_eq!(b.to_partner.apply(25.0), 2500.0);
        assert_eq!(alias("SR0_EXTRA1").unwrap().name, "MAV1_EXTRA1");
        assert_eq!(alias("SR9_ADSB").unwrap().name, "MAV10_ADSB");
        assert_eq!(alias("SYSID_THISMAV").unwrap().name, "MAV_SYSID");
        assert_eq!(alias("MAV_GCS_SYSID").unwrap().name, "SYSID_MYGCS");
        assert_eq!(alias("SYSID_ENFORCE").unwrap().name, "MAV_OPTIONS");
        assert!(alias("BATT_CAPACITY").is_none());
    }

    #[test]
    fn conversions_come_out_round() {
        let to = alias("WPNAV_SPEED").unwrap();
        for cms in [1.0, 50.0, 750.0, 1234.0, 2500.0, 99999.0] {
            let ms = to.to_partner.apply(cms);
            assert_eq!(ms, cms / 100.0);
            assert_eq!(to.from_partner.apply(ms), cms);
        }
        let i = alias("PSC_ACCZ_IMAX").unwrap();
        assert_eq!(i.to_partner.apply(800.0), 0.8);
        assert_eq!(i.from_partner.apply(0.8), 800.0);
        // A value as it arrives in a float.
        assert_eq!(to.from_partner.apply(7.3f32 as f64), 730.0);
    }

    #[test]
    fn arming_checks_invert_like_ardupilot() {
        let to = alias("ARMING_CHECK").unwrap().to_partner;
        let back = alias("ARMING_CHECK").unwrap().from_partner;
        // All checks on.
        assert_eq!(to.apply(1.0), 0.0);
        assert_eq!(back.apply(0.0), 1.0);
        // All checks off.
        assert_eq!(to.apply(0.0), -1.0);
        assert_eq!(back.apply(-1.0), 0.0);
        // Only barometer (bit 1) and GPS lock (bit 3).
        let skip = to.apply(0b1010 as f64);
        assert_eq!(skip as i64 & 0b1010, 0);
        assert_eq!(skip as i64 & 0b0100, 0b0100);
        assert_eq!(back.apply(skip), 0b1010 as f64);
    }
}
