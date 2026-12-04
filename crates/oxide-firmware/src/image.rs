//! `.apj` and `.px4` firmware files: JSON with a base64, zlib-compressed image.

use std::io::Read;

use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::Error;

#[derive(Deserialize)]
struct Raw {
    board_id: u32,
    #[serde(default)]
    board_revision: u32,
    image: String,
    #[serde(default)]
    image_size: usize,
    #[serde(default)]
    image_maxsize: usize,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    git_identity: String,
    #[serde(default)]
    extf_image_size: usize,
    #[serde(default)]
    extf_image: Option<String>,
}

/// A decoded firmware image.
#[derive(Debug, Clone)]
pub struct FirmwareImage {
    pub board_id: u32,
    pub board_revision: u32,
    /// The flash image, padded to a multiple of 4 with 0xFF.
    pub image: Vec<u8>,
    /// Largest image the board takes (0 = unknown).
    pub image_maxsize: usize,
    pub summary: String,
    pub description: String,
    pub version: String,
    pub git: String,
    /// The board also needs an external-flash image.
    pub needs_extf: bool,
}

/// What the UI shows about a firmware file.
#[derive(Debug, Clone, Serialize)]
pub struct ImageInfo {
    pub board_id: u32,
    pub size: usize,
    pub summary: String,
    pub version: String,
    pub git: String,
}

impl FirmwareImage {
    pub fn parse(json: &[u8]) -> Result<FirmwareImage, Error> {
        let raw: Raw = serde_json::from_slice(json).map_err(|e| Error::BadImage(e.to_string()))?;
        let mut image = inflate(&raw.image)?;
        if raw.image_size > 0 && image.len() != raw.image_size {
            return Err(Error::BadImage(format!(
                "image is {} bytes, header says {}",
                image.len(),
                raw.image_size
            )));
        }
        while image.len() % 4 != 0 {
            image.push(0xff);
        }
        let needs_extf =
            raw.extf_image_size > 0 && raw.extf_image.as_deref().is_some_and(|s| !s.is_empty());
        Ok(FirmwareImage {
            board_id: raw.board_id,
            board_revision: raw.board_revision,
            image,
            image_maxsize: raw.image_maxsize,
            summary: raw.summary,
            description: raw.description,
            version: raw.version,
            git: raw.git_identity,
            needs_extf,
        })
    }

    pub fn info(&self) -> ImageInfo {
        ImageInfo {
            board_id: self.board_id,
            size: self.image.len(),
            summary: self.summary.clone(),
            version: self.version.clone(),
            git: self.git.clone(),
        }
    }

    /// Build an `.apj` file around a raw image (tests and tooling).
    pub fn to_apj(board_id: u32, image: &[u8], summary: &str) -> Vec<u8> {
        use flate2::write::ZlibEncoder;
        use std::io::Write;
        let mut z = ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        z.write_all(image).expect("in-memory write");
        let b64 = base64::engine::general_purpose::STANDARD.encode(z.finish().expect("zlib"));
        serde_json::to_vec(&serde_json::json!({
            "board_id": board_id,
            "magic": "APJFWv1",
            "description": "Firmware for a Pixhawk-family board",
            "image": b64,
            "summary": summary,
            "version": "0.1",
            "image_size": image.len(),
            "git_identity": "",
            "board_revision": 0,
        }))
        .expect("json")
    }
}

fn inflate(b64: &str) -> Result<Vec<u8>, Error> {
    let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
    let z = base64::engine::general_purpose::STANDARD
        .decode(clean)
        .map_err(|e| Error::BadImage(format!("base64: {e}")))?;
    let mut out = Vec::new();
    flate2::read::ZlibDecoder::new(&z[..])
        .read_to_end(&mut out)
        .map_err(|e| Error::BadImage(format!("zlib: {e}")))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip() {
        let img: Vec<u8> = (0..1001u32).map(|i| i as u8).collect();
        let apj = FirmwareImage::to_apj(140, &img, "CubeOrange");
        let f = FirmwareImage::parse(&apj).unwrap();
        assert_eq!(f.board_id, 140);
        assert_eq!(f.image.len(), 1004, "padded to 4");
        assert_eq!(&f.image[..1001], &img[..]);
        assert_eq!(&f.image[1001..], &[0xff; 3]);
        assert!(!f.needs_extf);
        assert!(FirmwareImage::parse(b"{}").is_err());
        assert!(FirmwareImage::parse(br#"{"board_id":1,"image":"!!"}"#).is_err());
    }
}
