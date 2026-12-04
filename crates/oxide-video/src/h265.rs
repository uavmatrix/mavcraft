//! Minimal H.265 (HEVC) helpers: NAL types, the codec string, picture size and
//! an hvcC record from VPS/SPS/PPS, for raw RTP streams that carry no SDP.

use crate::h264::Bits;

pub const NAL_VPS: u8 = 32;
pub const NAL_SPS: u8 = 33;
pub const NAL_PPS: u8 = 34;
pub const NAL_AUD: u8 = 35;

pub fn nal_type(nal: &[u8]) -> u8 {
    nal.first().map(|b| (b >> 1) & 0x3f).unwrap_or(0)
}

/// IRAP pictures (BLA, IDR, CRA): decoding can start here.
pub fn is_key(t: u8) -> bool {
    (16..=23).contains(&t)
}

/// The general profile/tier/level fields of an SPS.
struct Ptl {
    space: u8,
    tier: u8,
    profile: u8,
    compat: u32,
    constraints: [u8; 6],
    level: u8,
}

fn ptl(sps: &[u8]) -> Option<(Ptl, Bits<'static>)> {
    // Skip the 2-byte NAL header.
    let mut r = Bits::new(sps.get(2..)?);
    r.bits(4)?; // vps id
    let max_sub_layers = r.bits(3)? + 1;
    r.bit()?; // temporal id nesting
    let b = r.bits(8)?;
    let compat = r.bits(32)?;
    let mut constraints = [0u8; 6];
    for c in &mut constraints {
        *c = r.bits(8)? as u8;
    }
    let level = r.bits(8)? as u8;
    // Sub-layer profile/level flags and data, skipped.
    let mut sub = Vec::new();
    for _ in 1..max_sub_layers {
        sub.push((r.bit()?, r.bit()?));
    }
    if max_sub_layers > 1 {
        for _ in max_sub_layers..9 {
            r.bits(2)?;
        }
    }
    for (p, l) in sub {
        if p == 1 {
            r.bits(32)?;
            r.bits(32)?;
            r.bits(24)?;
        }
        if l == 1 {
            r.bits(8)?;
        }
    }
    Some((
        Ptl {
            space: (b >> 6) as u8,
            tier: ((b >> 5) & 1) as u8,
            profile: (b & 0x1f) as u8,
            compat,
            constraints,
            level,
        },
        r,
    ))
}

/// RFC 6381 codec string, e.g. `hvc1.1.6.L93.B0`.
pub fn codec_string(sps: &[u8]) -> String {
    let Some((p, _)) = ptl(sps) else {
        return "hvc1.1.6.L93.B0".into();
    };
    let space = ["", "A", "B", "C"][p.space as usize & 3];
    let mut s = format!(
        "hvc1.{space}{}.{:x}.{}{}",
        p.profile,
        p.compat.reverse_bits(),
        if p.tier == 1 { 'H' } else { 'L' },
        p.level
    );
    let last = p.constraints.iter().rposition(|&c| c != 0);
    match last {
        Some(n) => {
            for c in &p.constraints[..=n] {
                s.push_str(&format!(".{c:X}"));
            }
        }
        None => s.push_str(".0"),
    }
    s
}

/// Displayed width and height from an SPS, or (0, 0).
pub fn sps_dimensions(sps: &[u8]) -> (u32, u32) {
    (|| {
        let (_, mut r) = ptl(sps)?;
        r.ue()?; // sps id
        let chroma = r.ue()?;
        if chroma == 3 {
            r.bit()?;
        }
        let w = r.ue()?;
        let h = r.ue()?;
        let (mut cw, mut ch) = (w, h);
        if r.bit()? == 1 {
            let (l, rr, t, b) = (r.ue()?, r.ue()?, r.ue()?, r.ue()?);
            let (sx, sy) = match chroma {
                1 => (2, 2),
                2 => (2, 1),
                _ => (1, 1),
            };
            cw = w.saturating_sub(sx * (l + rr));
            ch = h.saturating_sub(sy * (t + b));
        }
        Some((cw, ch))
    })()
    .unwrap_or((0, 0))
}

/// HEVCDecoderConfigurationRecord (ISO 14496-15) with one VPS, SPS and PPS,
/// for 4-byte NAL lengths.
pub fn hvcc(vps: &[u8], sps: &[u8], pps: &[u8]) -> Vec<u8> {
    let p = ptl(sps).map(|x| x.0).unwrap_or(Ptl {
        space: 0,
        tier: 0,
        profile: 1,
        compat: 0x6000_0000,
        constraints: [0x90, 0, 0, 0, 0, 0],
        level: 93,
    });
    let mut v = vec![1, (p.space << 6) | (p.tier << 5) | p.profile];
    v.extend_from_slice(&p.compat.to_be_bytes());
    v.extend_from_slice(&p.constraints);
    v.push(p.level);
    v.extend_from_slice(&[0xf0, 0x00, 0xfc, 0xfd, 0xf8, 0xf8, 0x00, 0x00, 0x0f]);
    v.push(3);
    for (t, nal) in [(NAL_VPS, vps), (NAL_SPS, sps), (NAL_PPS, pps)] {
        v.push(0x80 | t);
        v.extend_from_slice(&1u16.to_be_bytes());
        v.extend_from_slice(&(nal.len() as u16).to_be_bytes());
        v.extend_from_slice(nal);
    }
    v
}

#[cfg(test)]
pub fn tests_sps() -> Vec<u8> {
    tests::SPS_1080P.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    // 1920x1080 Main profile, level 4.1 (from an x265 stream).
    pub const SPS_1080P: [u8; 41] = [
        0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00,
        0x03, 0x00, 0x7b, 0xa0, 0x03, 0xc0, 0x80, 0x10, 0xe5, 0x96, 0x66, 0x69, 0x24, 0xca, 0xe0,
        0x10, 0x00, 0x00, 0x03, 0x00, 0x10, 0x00, 0x00, 0x03, 0x01, 0xe0,
    ];

    #[test]
    fn codec_and_size() {
        assert_eq!(nal_type(&SPS_1080P), NAL_SPS);
        assert_eq!(codec_string(&SPS_1080P), "hvc1.1.6.L123.90");
        assert_eq!(sps_dimensions(&SPS_1080P), (1920, 1080));
    }

    #[test]
    fn hvcc_layout() {
        let v = hvcc(&[0x40, 0x01, 0xaa], &SPS_1080P, &[0x44, 0x01, 0xbb]);
        assert_eq!(v[0], 1);
        assert_eq!(v[1], 1); // Main
        assert_eq!(v[12], 123);
        assert_eq!(v[21], 0x0f);
        assert_eq!(v[22], 3);
        assert_eq!(v[23], 0x80 | NAL_VPS);
    }
}
