//! Raw flash images for DFU: Intel HEX files (ArduPilot's `*_with_bl.hex`,
//! which hold the bootloader and the firmware) and plain `.bin` files written
//! at the start of flash (bootloaders).

use crate::Error;

/// One run of bytes at a flash address.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Segment {
    pub addr: u32,
    pub data: Vec<u8>,
}

impl Segment {
    pub fn end(&self) -> u64 {
        self.addr as u64 + self.data.len() as u64
    }
}

/// What to write, sorted by address, with no overlaps.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FlashImage {
    pub segments: Vec<Segment>,
}

/// What a picked file says about itself, for the UI.
#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
pub struct FlashImageInfo {
    /// Bytes to write.
    pub size: u64,
    /// Lowest and highest address written.
    pub start: u32,
    pub end: u64,
    /// "hex" or "bin".
    pub format: &'static str,
}

/// Flash words on STM32H7 are 32 bytes; the ROM bootloader can't write a
/// word twice. Every segment is padded with 0xFF (the erased value) to this.
pub const WRITE_ALIGN: u32 = 32;

impl FlashImage {
    /// Parse an Intel HEX file.
    pub fn from_hex(text: &[u8]) -> Result<FlashImage, Error> {
        let bad = |line: usize, why: &str| Error::BadImage(format!("hex line {line}: {why}"));
        let text = std::str::from_utf8(text).map_err(|_| bad(0, "not text"))?;
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let mut base: u32 = 0;
        let mut raw: Vec<Segment> = Vec::new();
        let mut eof = false;
        for (i, line) in text.lines().enumerate() {
            let n = i + 1;
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if !line.is_ascii() {
                return Err(bad(n, "not hex"));
            }
            if eof {
                return Err(bad(n, "data after the end record"));
            }
            let hex = line
                .strip_prefix(':')
                .ok_or_else(|| bad(n, "missing ':'"))?;
            if hex.len() < 10 || hex.len() % 2 != 0 {
                return Err(bad(n, "bad length"));
            }
            let bytes: Vec<u8> = (0..hex.len())
                .step_by(2)
                .map(|j| u8::from_str_radix(&hex[j..j + 2], 16))
                .collect::<Result<_, _>>()
                .map_err(|_| bad(n, "not hex"))?;
            let len = bytes[0] as usize;
            if bytes.len() != len + 5 {
                return Err(bad(n, "length doesn't match"));
            }
            let sum = bytes.iter().fold(0u8, |a, b| a.wrapping_add(*b));
            if sum != 0 {
                return Err(bad(n, "checksum"));
            }
            let offset = u16::from_be_bytes([bytes[1], bytes[2]]) as u32;
            let data = &bytes[4..4 + len];
            match bytes[3] {
                0x00 => {
                    let addr = base.wrapping_add(offset);
                    match raw.last_mut() {
                        Some(s) if s.end() == addr as u64 => s.data.extend_from_slice(data),
                        _ => raw.push(Segment {
                            addr,
                            data: data.to_vec(),
                        }),
                    }
                }
                0x01 => eof = true,
                0x02 if len == 2 => base = (u16::from_be_bytes([data[0], data[1]]) as u32) << 4,
                0x04 if len == 2 => base = (u16::from_be_bytes([data[0], data[1]]) as u32) << 16,
                // Start addresses: not needed to write flash.
                0x03 | 0x05 => {}
                t => return Err(bad(n, &format!("record type {t:02x}"))),
            }
        }
        if !eof {
            return Err(Error::BadImage(
                "hex file is cut short (no end record)".into(),
            ));
        }
        FlashImage::from_segments(raw)
    }

    /// A plain binary written at `addr` (the start of flash).
    pub fn from_bin(data: &[u8], addr: u32) -> Result<FlashImage, Error> {
        if data.is_empty() {
            return Err(Error::BadImage("empty file".into()));
        }
        FlashImage::from_segments(vec![Segment {
            addr,
            data: data.to_vec(),
        }])
    }

    /// Intel HEX by content: the first non-blank character is ':' (a UTF-8
    /// byte order mark and leading blank lines are skipped).
    pub fn looks_like_hex(bytes: &[u8]) -> bool {
        let b = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
        b.iter().find(|c| !c.is_ascii_whitespace()) == Some(&b':')
    }

    /// `.hex` by content, else `.bin` at `bin_addr`. Prefer [`Self::from_hex`]
    /// or [`Self::from_bin`] when the format is known (file extension).
    pub fn parse(bytes: &[u8], bin_addr: u32) -> Result<FlashImage, Error> {
        if FlashImage::looks_like_hex(bytes) {
            FlashImage::from_hex(bytes)
        } else {
            FlashImage::from_bin(bytes, bin_addr)
        }
    }

    /// Sort, refuse overlaps, align to [`WRITE_ALIGN`] with 0xFF and merge
    /// runs that then touch, so no flash word is written twice.
    fn from_segments(mut raw: Vec<Segment>) -> Result<FlashImage, Error> {
        raw.retain(|s| !s.data.is_empty());
        if raw.is_empty() {
            return Err(Error::BadImage("no data".into()));
        }
        raw.sort_by_key(|s| s.addr);
        for w in raw.windows(2) {
            if w[0].end() > w[1].addr as u64 {
                return Err(Error::BadImage(format!(
                    "overlapping data at 0x{:08x}",
                    w[1].addr
                )));
            }
        }
        let a = WRITE_ALIGN as u64;
        let mut out: Vec<Segment> = Vec::new();
        for s in raw {
            let start = (s.addr as u64 / a) * a;
            let end = s.end().div_ceil(a) * a;
            if end > u32::MAX as u64 + 1 {
                return Err(Error::BadImage("data past the 4 GB address space".into()));
            }
            match out.last_mut() {
                Some(o) if o.end() >= start => {
                    // Fill the gap (and the shared word) with 0xFF, then
                    // drop the new run in at its place.
                    let at = (s.addr as u64 - o.addr as u64) as usize;
                    let new_len = (end - o.addr as u64) as usize;
                    o.data.resize(new_len.max(o.data.len()), 0xFF);
                    o.data[at..at + s.data.len()].copy_from_slice(&s.data);
                }
                _ => {
                    let mut data = vec![0xFF; (end - start) as usize];
                    let at = (s.addr as u64 - start) as usize;
                    data[at..at + s.data.len()].copy_from_slice(&s.data);
                    out.push(Segment {
                        addr: start as u32,
                        data,
                    });
                }
            }
        }
        Ok(FlashImage { segments: out })
    }

    pub fn size(&self) -> u64 {
        self.segments.iter().map(|s| s.data.len() as u64).sum()
    }

    pub fn start(&self) -> u32 {
        self.segments.first().map(|s| s.addr).unwrap_or(0)
    }

    pub fn end(&self) -> u64 {
        self.segments.last().map(|s| s.end()).unwrap_or(0)
    }

    pub fn info(&self, format: &'static str) -> FlashImageInfo {
        FlashImageInfo {
            size: self.size(),
            start: self.start(),
            end: self.end(),
            format,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One Intel HEX record.
    pub fn rec(kind: u8, offset: u16, data: &[u8]) -> String {
        let mut b = vec![data.len() as u8, (offset >> 8) as u8, offset as u8, kind];
        b.extend_from_slice(data);
        let sum = b.iter().fold(0u8, |a, x| a.wrapping_add(*x));
        b.push(sum.wrapping_neg());
        format!(
            ":{}",
            b.iter().map(|x| format!("{x:02X}")).collect::<String>()
        )
    }

    #[test]
    fn hex_with_gap_and_upper_address() {
        let f = [
            rec(0x04, 0, &[0x08, 0x00]),
            rec(0x00, 0x0000, &[1, 2, 3, 4]),
            rec(0x00, 0x0004, &[5, 6]),
            // Same 32-byte word as the run above: merged, gap filled with 0xFF.
            rec(0x00, 0x0010, &[7]),
            rec(0x00, 0x4000, &[9; 40]),
            rec(0x05, 0, &[0x08, 0, 0x01, 0x23]),
            rec(0x01, 0, &[]),
        ]
        .join("\n");
        let img = FlashImage::from_hex(f.as_bytes()).unwrap();
        assert_eq!(img.segments.len(), 2);
        let a = &img.segments[0];
        assert_eq!(a.addr, 0x0800_0000);
        assert_eq!(a.data.len(), 32);
        assert_eq!(&a.data[..7], &[1, 2, 3, 4, 5, 6, 0xFF]);
        assert_eq!(a.data[0x10], 7);
        let b = &img.segments[1];
        assert_eq!(b.addr, 0x0800_4000);
        assert_eq!(b.data.len(), 64);
        assert_eq!(&b.data[40..], &[0xFF; 24]);
        assert_eq!(img.end(), 0x0800_4040);
    }

    #[test]
    fn bad_hex() {
        let good = rec(0x00, 0, &[1, 2]);
        let mut broken = good.clone();
        broken.replace_range(good.len() - 2.., "00");
        assert!(FlashImage::from_hex(format!("{broken}\n{}", rec(1, 0, &[])).as_bytes()).is_err());
        // No end record: a cut-short download.
        assert!(FlashImage::from_hex(good.as_bytes()).is_err());
        // Overlap.
        let f = [rec(0, 0, &[1, 2, 3, 4]), rec(0, 2, &[5]), rec(1, 0, &[])].join("\n");
        assert!(FlashImage::from_hex(f.as_bytes()).is_err());
    }

    #[test]
    fn bin_and_sniffing() {
        let img = FlashImage::parse(&[0xAA; 33], 0x0800_0000).unwrap();
        assert_eq!(img.segments[0].data.len(), 64);
        assert_eq!(img.info("bin").size, 64);
        let hex = [rec(0, 0x10, &[1]), rec(1, 0, &[])].join("\r\n");
        let img = FlashImage::parse(hex.as_bytes(), 0x0800_0000).unwrap();
        assert_eq!(img.start(), 0);
        assert!(FlashImage::parse(&[], 0).is_err());
        // A blank line or a BOM first is still HEX, not text written as a binary.
        let padded = format!("\u{feff}\r\n\n{hex}");
        assert!(FlashImage::looks_like_hex(padded.as_bytes()));
        assert_eq!(
            FlashImage::parse(padded.as_bytes(), 0x0800_0000)
                .unwrap()
                .start(),
            0
        );
        // Non-ASCII text is refused, not a panic.
        let bad = format!(":\u{20ac}0000000\n{}", rec(1, 0, &[]));
        assert!(FlashImage::from_hex(bad.as_bytes()).is_err());
    }
}
