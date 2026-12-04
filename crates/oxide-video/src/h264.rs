//! Minimal H.264 helpers: NAL types and building an avcC record.

pub const NAL_IDR: u8 = 5;
pub const NAL_SPS: u8 = 7;
pub const NAL_PPS: u8 = 8;
pub const NAL_AUD: u8 = 9;

pub fn nal_type(nal: &[u8]) -> u8 {
    nal.first().map(|b| b & 0x1f).unwrap_or(0)
}

/// RFC 6381 codec string from an SPS NAL, e.g. `avc1.42c01f`.
pub fn codec_string(sps: &[u8]) -> String {
    if sps.len() < 4 {
        return "avc1.42e01f".into();
    }
    format!("avc1.{:02x}{:02x}{:02x}", sps[1], sps[2], sps[3])
}

/// AVCDecoderConfigurationRecord (ISO 14496-15) with one SPS and one PPS.
pub fn avcc_from_sps_pps(sps: &[u8], pps: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(11 + sps.len() + pps.len());
    v.push(1); // version
    v.push(*sps.get(1).unwrap_or(&0x42));
    v.push(*sps.get(2).unwrap_or(&0));
    v.push(*sps.get(3).unwrap_or(&0x1f));
    v.push(0xff); // 4-byte NAL lengths
    v.push(0xe1); // one SPS
    v.extend_from_slice(&(sps.len() as u16).to_be_bytes());
    v.extend_from_slice(sps);
    v.push(1); // one PPS
    v.extend_from_slice(&(pps.len() as u16).to_be_bytes());
    v.extend_from_slice(pps);
    v
}

/// Width and height from an SPS, or (0, 0) if it can't be parsed.
pub fn sps_dimensions(sps: &[u8]) -> (u32, u32) {
    parse_sps(sps).unwrap_or((0, 0))
}

pub(crate) struct Bits<'a> {
    data: Vec<u8>,
    pos: usize,
    _p: std::marker::PhantomData<&'a ()>,
}

impl Bits<'_> {
    pub(crate) fn new(nal: &[u8]) -> Self {
        // Remove emulation prevention bytes.
        let mut data = Vec::with_capacity(nal.len());
        let mut zeros = 0;
        for &b in nal {
            if zeros >= 2 && b == 3 {
                zeros = 0;
                continue;
            }
            zeros = if b == 0 { zeros + 1 } else { 0 };
            data.push(b);
        }
        Self {
            data,
            pos: 0,
            _p: std::marker::PhantomData,
        }
    }
    pub(crate) fn bit(&mut self) -> Option<u32> {
        let byte = *self.data.get(self.pos / 8)?;
        let b = (byte >> (7 - (self.pos % 8))) & 1;
        self.pos += 1;
        Some(b as u32)
    }
    pub(crate) fn bits(&mut self, n: u32) -> Option<u32> {
        let mut v = 0;
        for _ in 0..n {
            v = (v << 1) | self.bit()?;
        }
        Some(v)
    }
    pub(crate) fn ue(&mut self) -> Option<u32> {
        let mut zeros = 0;
        while self.bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        Some((1u32 << zeros) - 1 + self.bits(zeros)?)
    }
    fn se(&mut self) -> Option<i32> {
        let k = self.ue()?;
        Some(if k % 2 == 1 {
            k.div_ceil(2) as i32
        } else {
            -((k / 2) as i32)
        })
    }
}

fn parse_sps(sps: &[u8]) -> Option<(u32, u32)> {
    let mut r = Bits::new(sps.get(1..)?);
    let profile = r.bits(8)?;
    r.bits(16)?; // constraints + level
    r.ue()?; // sps id
    let mut chroma = 1;
    if matches!(
        profile,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    ) {
        chroma = r.ue()?;
        if chroma == 3 {
            r.bit()?;
        }
        r.ue()?;
        r.ue()?;
        r.bit()?;
        if r.bit()? == 1 {
            for i in 0..if chroma != 3 { 8 } else { 12 } {
                if r.bit()? == 1 {
                    let size = if i < 6 { 16 } else { 64 };
                    let (mut last, mut next) = (8i32, 8i32);
                    for _ in 0..size {
                        if next != 0 {
                            next = (last + r.se()? + 256) % 256;
                        }
                        if next != 0 {
                            last = next;
                        }
                    }
                }
            }
        }
    }
    r.ue()?; // log2_max_frame_num
    let poc_type = r.ue()?;
    if poc_type == 0 {
        r.ue()?;
    } else if poc_type == 1 {
        r.bit()?;
        r.se()?;
        r.se()?;
        for _ in 0..r.ue()? {
            r.se()?;
        }
    }
    r.ue()?; // max refs
    r.bit()?;
    let w_mbs = r.ue()? + 1;
    let h_map = r.ue()? + 1;
    let frame_mbs_only = r.bit()?;
    if frame_mbs_only == 0 {
        r.bit()?;
    }
    r.bit()?; // direct_8x8
    let (mut cl, mut cr, mut ct, mut cb) = (0, 0, 0, 0);
    if r.bit()? == 1 {
        cl = r.ue()?;
        cr = r.ue()?;
        ct = r.ue()?;
        cb = r.ue()?;
    }
    let (sub_w, sub_h) = match chroma {
        0 => (1, 1),
        1 => (2, 2),
        2 => (2, 1),
        _ => (1, 1),
    };
    let crop_x = sub_w;
    let crop_y = sub_h * (2 - frame_mbs_only);
    let w = w_mbs * 16 - crop_x * (cl + cr);
    let h = (2 - frame_mbs_only) * h_map * 16 - crop_y * (ct + cb);
    Some((w, h))
}

#[cfg(test)]
mod tests {
    use super::*;

    // SPS from an x264 1280x720 baseline stream.
    const SPS_720P: [u8; 12] = [
        0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40, 0x16, 0xec, 0x04, 0x40, 0x00,
    ];

    #[test]
    fn codec_and_avcc() {
        assert_eq!(codec_string(&SPS_720P), "avc1.42c01f");
        let avcc = avcc_from_sps_pps(&SPS_720P, &[0x68, 0xce, 0x3c, 0x80]);
        assert_eq!(avcc[0], 1);
        assert_eq!(avcc[5], 0xe1);
        assert_eq!(
            u16::from_be_bytes([avcc[6], avcc[7]]) as usize,
            SPS_720P.len()
        );
    }

    #[test]
    fn dims_720p() {
        assert_eq!(sps_dimensions(&SPS_720P), (1280, 720));
    }
}
