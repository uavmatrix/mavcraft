//! Link secret, key derivation and frame sealing.
//!
//! A share link is `<relay>/#<secret>`. Browsers never send the part after
//! `#` to a server, so the secret only exists in MavCraft and in the link.
//! From it both sides derive, with HKDF-SHA256:
//!
//! - the **channel id**, which the viewer sends to the relay to say which
//!   share it wants (16 bytes, base64url without padding: 22 characters), and
//! - the **frame key**, an AES-256-GCM key that never leaves MavCraft or the
//!   viewer's browser.
//!
//! The relay only ever sees the channel id and sealed frames.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use hkdf::Hkdf;
use sha2::Sha256;

use crate::Error;

/// Protocol version: the first byte of every frame.
pub const VERSION: u8 = 1;
/// HKDF salt, and the start of every frame's associated data.
pub const SALT: &[u8] = b"mavcraft-share/v1";
/// Characters in a link secret. 22 base62 characters carry about 131 bits.
pub const SECRET_LEN: usize = 22;
const BASE62: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/// Version + kind + nonce.
pub const HEADER_LEN: usize = 2 + 12;

/// What a frame carries. Sent in clear (byte 1) so the relay can keep the
/// latest frame of each kind for viewers who join later; the contents are
/// sealed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Kind {
    /// Vehicles and their flight info, about twice a second.
    State = 1,
    /// Missions and fences, when they change.
    Mission = 2,
    /// Recent tracks, every few seconds.
    Track = 3,
    /// Video decoder setup (codec, size, AVC description), when it changes.
    VideoConfig = 4,
    /// A video frame that needs the ones before it.
    VideoDelta = 5,
    /// A video key frame. Told apart from deltas in clear so the relay can
    /// let a viewer who fell behind skip to the next one.
    VideoKey = 6,
}

impl Kind {
    pub fn from_byte(b: u8) -> Option<Kind> {
        match b {
            1 => Some(Kind::State),
            2 => Some(Kind::Mission),
            3 => Some(Kind::Track),
            4 => Some(Kind::VideoConfig),
            5 => Some(Kind::VideoDelta),
            6 => Some(Kind::VideoKey),
            _ => None,
        }
    }
}

/// The random part of a share link.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print the secret into logs.
        f.write_str("Secret(…)")
    }
}

impl Secret {
    /// A new random secret from the operating system's random source.
    pub fn generate() -> Result<Secret, Error> {
        let mut out = String::with_capacity(SECRET_LEN);
        // Rejection sampling keeps every character equally likely.
        let mut buf = [0u8; 64];
        while out.len() < SECRET_LEN {
            getrandom::fill(&mut buf).map_err(|_| Error::Random)?;
            for b in buf {
                if b < 248 && out.len() < SECRET_LEN {
                    out.push(BASE62[(b % 62) as usize] as char);
                }
            }
        }
        Ok(Secret(out))
    }

    /// Parses the part of a link after `#`.
    pub fn parse(s: &str) -> Result<Secret, Error> {
        let s = s.trim().trim_start_matches('#');
        if s.len() != SECRET_LEN || !s.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(Error::BadSecret);
        }
        Ok(Secret(s.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Channel id and frame key for this secret.
    pub fn derive(&self) -> Keys {
        let hk = Hkdf::<Sha256>::new(Some(SALT), self.0.as_bytes());
        let mut id = [0u8; 16];
        let mut key = [0u8; 32];
        hk.expand(b"channel-id", &mut id)
            .expect("16 bytes is a valid HKDF length");
        hk.expand(b"frame-key", &mut key)
            .expect("32 bytes is a valid HKDF length");
        Keys {
            channel: base64url(&id),
            key,
        }
    }
}

/// What a secret derives to.
#[derive(Clone)]
pub struct Keys {
    /// Sent to the relay.
    pub channel: String,
    /// Never sent anywhere.
    key: [u8; 32],
}

impl std::fmt::Debug for Keys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Keys")
            .field("channel", &self.channel)
            .finish_non_exhaustive()
    }
}

impl Keys {
    fn aad(&self, kind: u8) -> Vec<u8> {
        let mut aad = Vec::with_capacity(SALT.len() + self.channel.len() + 1);
        aad.extend_from_slice(SALT);
        aad.extend_from_slice(self.channel.as_bytes());
        aad.push(kind);
        aad
    }

    /// Seals `plain` as one frame: `[version][kind][nonce 12][ciphertext + tag]`.
    /// The channel id and kind are bound in as associated data, so a frame
    /// can't be replayed into another share or passed off as another kind.
    pub fn seal(&self, kind: Kind, plain: &[u8]) -> Result<Vec<u8>, Error> {
        let mut nonce = [0u8; 12];
        getrandom::fill(&mut nonce).map_err(|_| Error::Random)?;
        let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(self.key));
        let ct = cipher
            .encrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: plain,
                    aad: &self.aad(kind as u8),
                },
            )
            .map_err(|_| Error::Crypto)?;
        let mut out = Vec::with_capacity(HEADER_LEN + ct.len());
        out.push(VERSION);
        out.push(kind as u8);
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    /// Opens a frame made by [`Keys::seal`] (the viewer does the same in JS).
    pub fn open(&self, frame: &[u8]) -> Result<(Kind, Vec<u8>), Error> {
        if frame.len() < HEADER_LEN + 16 || frame[0] != VERSION {
            return Err(Error::Crypto);
        }
        let kind = Kind::from_byte(frame[1]).ok_or(Error::Crypto)?;
        let mut nonce = [0u8; 12];
        nonce.copy_from_slice(&frame[2..HEADER_LEN]);
        let cipher = Aes256Gcm::new(&Key::<Aes256Gcm>::from(self.key));
        let plain = cipher
            .decrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: &frame[HEADER_LEN..],
                    aad: &self.aad(frame[1]),
                },
            )
            .map_err(|_| Error::Crypto)?;
        Ok((kind, plain))
    }
}

/// Base64url without padding.
pub fn base64url(bytes: &[u8]) -> String {
    const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        let chars = c.len() + 1;
        for i in 0..chars {
            out.push(A[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// A random publish token (32 bytes, base64url). It proves to the relay that
/// a request comes from the MavCraft that made the share. Never in the link.
pub fn publish_token() -> Result<String, Error> {
    let mut t = [0u8; 32];
    getrandom::fill(&mut t).map_err(|_| Error::Random)?;
    Ok(base64url(&t))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_shape() {
        for _ in 0..50 {
            let s = Secret::generate().unwrap();
            assert_eq!(s.as_str().len(), SECRET_LEN);
            assert!(s.as_str().bytes().all(|b| b.is_ascii_alphanumeric()));
            assert_eq!(Secret::parse(s.as_str()).unwrap(), s);
        }
        assert!(Secret::parse("short").is_err());
        assert!(Secret::parse("K7qM2xP9tR4vH3nW8zB1a/").is_err());
        assert!(Secret::parse("#K7qM2xP9tR4vH3nW8zB1aC").is_ok());
    }

    /// The viewer (JS, WebCrypto) checks the same numbers in its own test,
    /// so both sides derive the same id and key.
    #[test]
    fn known_vector() {
        let s = Secret::parse("K7qM2xP9tR4vH3nW8zB1aC").unwrap();
        let k = s.derive();
        assert_eq!(k.channel.len(), 22);
        assert_eq!(
            k.channel,
            include_str!("../tests/vector-channel.txt").trim()
        );
        assert_eq!(
            base64url(&k.key),
            include_str!("../tests/vector-key.txt").trim()
        );
    }

    #[test]
    fn seal_open_and_tamper() {
        let k = Secret::generate().unwrap().derive();
        let f = k.seal(Kind::State, b"hello").unwrap();
        assert_eq!(f[0], VERSION);
        assert_eq!(f[1], Kind::State as u8);
        assert_eq!(k.open(&f).unwrap(), (Kind::State, b"hello".to_vec()));
        // Another share's key can't open it.
        let other = Secret::generate().unwrap().derive();
        assert!(other.open(&f).is_err());
        // Relabelling the kind breaks the tag.
        let mut g = f.clone();
        g[1] = Kind::Mission as u8;
        assert!(k.open(&g).is_err());
        // Flipping a ciphertext bit breaks the tag.
        let mut h = f.clone();
        *h.last_mut().unwrap() ^= 1;
        assert!(k.open(&h).is_err());
        // Nonces differ between frames.
        assert_ne!(k.seal(Kind::State, b"hello").unwrap(), f);
    }

    #[test]
    fn base64url_matches_known() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
    }
}
