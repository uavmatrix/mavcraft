//! MAVLink 2 message signing (Mission Planner's Setup → Advanced → Signing).
//!
//! A 32-byte key, usually the SHA-256 of a passphrase, is installed on the
//! vehicle with SETUP_SIGNING. With signing on, every link we open signs what
//! we send and, unless unsigned traffic is allowed, drops unsigned or wrongly
//! signed messages. The setting is process-wide and takes effect on the next
//! link that opens.

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use mavlink::SigningConfig;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SigningSettings {
    pub enabled: bool,
    /// The key as 64 hex digits.
    pub key: String,
    /// Accept unsigned messages too (a vehicle without the key, MAVLink 1 radios).
    pub allow_unsigned: bool,
}

static SIGNING: Mutex<Option<([u8; 32], bool)>> = Mutex::new(None);

/// Parse 64 hex digits.
pub fn parse_key(hex: &str) -> Option<[u8; 32]> {
    let hex = hex.trim();
    if hex.len() != 64 {
        return None;
    }
    let mut k = [0u8; 32];
    for (i, b) in k.iter_mut().enumerate() {
        *b = u8::from_str_radix(hex.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(k)
}

/// Store the settings. A bad key turns signing off and is reported.
pub fn set(s: &SigningSettings) -> Result<(), crate::Error> {
    let mut g = SIGNING.lock().unwrap();
    if !s.enabled {
        *g = None;
        return Ok(());
    }
    match parse_key(&s.key) {
        Some(k) if k != [0; 32] => {
            *g = Some((k, s.allow_unsigned));
            Ok(())
        }
        _ => {
            *g = None;
            Err(crate::Error::BadKey)
        }
    }
}

/// Whether links opened now sign.
pub fn enabled() -> bool {
    SIGNING.lock().unwrap().is_some()
}

/// The key in use, when signing is on (the link doctor checks signed messages with it).
pub fn key() -> Option<[u8; 32]> {
    SIGNING.lock().unwrap().map(|(k, _)| k)
}

/// How many open links use each signing link id.
static LINK_IDS: Mutex<[u16; 256]> = Mutex::new([0; 256]);

/// The id an open link signs with, free again when dropped. A vehicle refuses
/// a message signed before the last one it got from the same system, component
/// and link id, whatever port it came in on. With one id for two links to the
/// same vehicle, each message on the fast one made it refuse what was still
/// under way on the slow one.
///
/// Always the lowest free id: a vehicle remembers only 16 senders until it
/// restarts, so a link that opens again and again must not use a new one
/// every time. Only with all 256 taken is one shared.
pub(crate) struct LinkId(u8);

/// The lowest of the ids that the fewest links use.
fn least_used(used: &[u16; 256]) -> u8 {
    (0..=u8::MAX).min_by_key(|&i| used[i as usize]).unwrap_or(0)
}

impl LinkId {
    fn take() -> Self {
        let mut used = LINK_IDS.lock().unwrap_or_else(|e| e.into_inner());
        let id = least_used(&used);
        used[id as usize] += 1;
        Self(id)
    }
}

impl Drop for LinkId {
    fn drop(&mut self) {
        LINK_IDS.lock().unwrap_or_else(|e| e.into_inner())[self.0 as usize] -= 1;
    }
}

/// The config for a link opening now, and its link id to keep while it is open.
pub(crate) fn config() -> Option<(SigningConfig, LinkId)> {
    let (key, allow) = (*SIGNING.lock().unwrap())?;
    let id = LinkId::take();
    Some((SigningConfig::new(key, id.0, true, allow), id))
}

/// Signing is on and unsigned messages (MAVLink 1 too) are accepted.
pub(crate) fn allows_unsigned() -> bool {
    SIGNING.lock().unwrap().is_none_or(|(_, allow)| allow)
}

/// MAVLink signing timestamp: 10 µs units since 1 January 2015 UTC.
pub fn timestamp_now() -> u64 {
    const EPOCH_2015: u64 = 1_420_070_400;
    let t = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    t.as_secs().saturating_sub(EPOCH_2015) * 100_000 + u64::from(t.subsec_micros() / 10)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_parse_and_bad_ones_turn_signing_off() {
        let hex = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
        assert_eq!(parse_key(hex).unwrap()[1], 0x11);
        assert!(parse_key("abc").is_none());
        assert!(parse_key(&"zz".repeat(32)).is_none());
        set(&SigningSettings {
            enabled: true,
            key: hex.into(),
            allow_unsigned: false,
        })
        .unwrap();
        assert!(enabled() && config().is_some());
        assert!(set(&SigningSettings {
            enabled: true,
            key: "0".repeat(64),
            allow_unsigned: false,
        })
        .is_err());
        assert!(!enabled());
    }

    #[test]
    fn open_links_sign_with_their_own_id() {
        let (a, b) = (LinkId::take(), LinkId::take());
        assert_ne!(a.0, b.0);
        // A link opened again gets the free id back, not a new one each time.
        drop(a);
        for _ in 0..100 {
            assert!(LinkId::take().0 < 16);
        }
        // With every id taken, a link joins the least used one.
        let mut used = [1; 256];
        used[0] = 2;
        assert_eq!(least_used(&used), 1);
        used[200] = 0;
        assert_eq!(least_used(&used), 200);
    }

    #[test]
    fn timestamp_is_after_2015() {
        // 2026 is more than 11 years of 10 µs ticks after 2015.
        assert!(timestamp_now() > 11 * 365 * 24 * 3600 * 100_000);
    }
}
