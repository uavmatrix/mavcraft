//! The component metadata protocol's general file: what metadata a component
//! serves (parameters, events, actuators...) and where. The vehicle names the
//! general file in COMPONENT_METADATA (or the older COMPONENT_INFORMATION);
//! the file lists one entry per metadata type with its URI and CRC. Pure: the
//! link side lives in `gcs/comp_metadata.rs`.

use serde_json::Value as Json;

/// COMP_METADATA_TYPE_PARAMETER.
pub const TYPE_PARAMETER: u64 = 1;
/// COMP_METADATA_TYPE_EVENTS.
pub const TYPE_EVENTS: u64 = 4;

/// Where one metadata file is, from a component's general metadata file.
#[derive(Debug, Clone, PartialEq)]
pub struct MetadataUri {
    pub uri: String,
    pub fallback: Option<String>,
    /// The file's CRC32, to cache it by.
    pub crc: Option<u32>,
}

/// Find the entry of metadata type `kind` (see [`TYPE_PARAMETER`],
/// [`TYPE_EVENTS`]) in a general metadata file.
pub fn metadata_uri(general_json: &str, kind: u64) -> Option<MetadataUri> {
    let v: Json = serde_json::from_str(general_json).ok()?;
    v.get("metadataTypes")?
        .as_array()?
        .iter()
        .find(|m| m.get("type").and_then(Json::as_u64) == Some(kind))
        .map(|m| MetadataUri {
            uri: m
                .get("uri")
                .and_then(Json::as_str)
                .unwrap_or("")
                .to_string(),
            fallback: m
                .get("uriFallback")
                .and_then(Json::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from),
            crc: m.get("fileCrc").and_then(Json::as_u64).map(|c| c as u32),
        })
        .filter(|m| !m.uri.is_empty())
}

/// The MAVFTP path in an `mftp://` (or `mavlinkftp://`) URI, with an optional `;comp=N`.
pub fn ftp_path(uri: &str) -> Option<(Option<u8>, String)> {
    let rest = uri
        .strip_prefix("mftp://")
        .or_else(|| uri.strip_prefix("mavlinkftp://"))?;
    let (comp, path) = match rest
        .strip_prefix("[;comp=")
        .or_else(|| rest.strip_prefix(";comp="))
    {
        Some(r) => {
            let digits: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
            let comp = digits.parse::<u8>().ok()?;
            let path = r[digits.len()..].trim_start_matches(']');
            (Some(comp), path.to_string())
        }
        None => (None, rest.to_string()),
    };
    (!path.is_empty()).then_some((comp, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn general_file_and_uris() {
        let g = r#"{"metadataTypes": [{"fileCrc": 2482244937, "type": 1, "uri": "mftp://etc/extras/parameters.json.xz"},
          {"fileCrc": 1904669916, "type": 4, "uri": "mftp://etc/extras/all_events.json.xz", "uriFallback": "https://example.com/all_events.json.xz"}], "version": 1}"#;
        let u = metadata_uri(g, TYPE_EVENTS).unwrap();
        assert_eq!(u.uri, "mftp://etc/extras/all_events.json.xz");
        assert_eq!(u.crc, Some(1904669916));
        assert_eq!(
            u.fallback.as_deref(),
            Some("https://example.com/all_events.json.xz")
        );
        let p = metadata_uri(g, TYPE_PARAMETER).unwrap();
        assert_eq!(p.uri, "mftp://etc/extras/parameters.json.xz");
        assert_eq!(p.crc, Some(2482244937));
        assert_eq!(p.fallback, None);
        assert_eq!(metadata_uri(r#"{"metadataTypes": []}"#, TYPE_EVENTS), None);
        assert_eq!(metadata_uri("not json", TYPE_PARAMETER), None);
        assert_eq!(
            ftp_path("mftp://etc/extras/all_events.json.xz"),
            Some((None, "etc/extras/all_events.json.xz".into()))
        );
        assert_eq!(
            ftp_path("mftp://[;comp=1]etc/x.json"),
            Some((Some(1), "etc/x.json".into()))
        );
        assert_eq!(ftp_path("https://x"), None);
    }
}
