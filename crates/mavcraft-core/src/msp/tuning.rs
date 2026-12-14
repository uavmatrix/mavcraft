//! PIDs and rates on iNav and Betaflight boards (Setup › Tuning over MSP).
//! The values themselves are settings by name (see [`super::settings`]),
//! which act on the board's current profile; this module reads which
//! profile that is and switches it.

use serde::{Deserialize, Serialize};

use super::settings::MspSetting;

/// MSP commands for profiles.
pub mod cmd {
    /// Both: select a profile (u8). iNav: the config profile, written to
    /// EEPROM by the board (`setConfigProfileAndWriteEEPROM`), refused while
    /// armed. Betaflight: a PID profile, or a rate profile with bit 7 set
    /// (`RATEPROFILE_MASK`); the PID profile is ignored while armed, and
    /// neither is saved until EEPROM_WRITE. An index past the count selects
    /// profile 0 on Betaflight.
    pub const SELECT_SETTING: u16 = 210;
}

/// Betaflight `RATEPROFILE_MASK` (msp.c).
pub const BF_RATE_BIT: u8 = 1 << 7;
/// iNav `MAX_PROFILE_COUNT` (fc/config.h).
pub const INAV_PROFILES: u8 = 3;
/// Betaflight `CONTROL_RATE_PROFILE_COUNT` (target/common_pre.h). MSP
/// doesn't report it; no target in the 2026.12 source overrides the 4.
pub const BF_RATE_PROFILES: u8 = 4;

/// Which profiles are active, 0-based.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Profiles {
    /// iNav: the config profile (PIDs and rates together). Betaflight: the
    /// PID profile.
    pub profile: u8,
    pub profiles: u8,
    /// Betaflight only: the rate profile.
    pub rate_profile: Option<u8>,
    pub rate_profiles: Option<u8>,
}

/// iNav `MSP2_INAV_STATUS`: cycle time u16, i2c errors u16, sensors u16,
/// load u16, then (battery profile << 4) | config profile.
pub fn inav_profiles(p: &[u8]) -> Option<Profiles> {
    let b = *p.get(8)?;
    Some(Profiles {
        profile: b & 0x0f,
        profiles: INAV_PROFILES,
        rate_profile: None,
        rate_profiles: None,
    })
}

/// Betaflight `MSP_STATUS_EX`: task delta u16, i2c errors u16, sensors u16,
/// mode bits u32, PID profile u8, load u16, PID profile count u8, rate
/// profile u8.
pub fn bf_profiles(p: &[u8]) -> Option<Profiles> {
    Some(Profiles {
        profile: *p.get(10)?,
        profiles: *p.get(13)?,
        rate_profile: Some(*p.get(14)?),
        rate_profiles: Some(BF_RATE_PROFILES),
    })
}

/// The tuning page: profiles and the settings asked for, in the current
/// profiles.
#[derive(Debug, Clone, Serialize)]
pub struct Tuning {
    #[serde(flatten)]
    pub profiles: Profiles,
    pub settings: Vec<MspSetting>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inav_profile_byte() {
        let mut p = vec![0u8; 8];
        p.push((1 << 4) | 2);
        p.extend_from_slice(&[0; 4]);
        let r = inav_profiles(&p).unwrap();
        assert_eq!((r.profile, r.profiles, r.rate_profile), (2, 3, None));
        assert!(inav_profiles(&p[..8]).is_none());
    }

    #[test]
    fn bf_profile_bytes() {
        let mut p = vec![0u8; 10];
        p.push(1); // PID profile
        p.extend_from_slice(&[5, 0]); // load
        p.push(4); // PID profile count
        p.push(3); // rate profile
        p.push(0);
        let r = bf_profiles(&p).unwrap();
        assert_eq!(
            (r.profile, r.profiles, r.rate_profile, r.rate_profiles),
            (1, 4, Some(3), Some(4))
        );
        assert!(bf_profiles(&p[..14]).is_none());
    }
}
