//! The AI assistant's only way out of the app: one HTTPS request to the
//! language model provider the user picked, with the user's own API key.
//!
//! This module deliberately knows nothing about vehicles. It has no access to
//! the link, the parameter store or MAVLink, so nothing the model answers can
//! reach the flight controller from here. The assistant's tools run in the UI
//! (app/src/lib/ai), where they only read and propose; a proposed change waits
//! for the user to press Write in MavCraft's own page. `no_vehicle_access`
//! below fails the build's tests if this file ever reaches for vehicle code.
//!
//! The key lives in the OS keychain and never goes back to the UI: the UI
//! only learns whether one is saved.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use crate::{io_err, CmdError, CmdResult};

// The app identifier keeps the old name (see AGENTS.md); the service follows it.
const SERVICE: &str = "com.uavmatrix.oxide.ai";

/// Keys kept for this session only, when the OS has no keychain.
static SESSION: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

/// How a provider is spoken to.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    /// Anthropic Messages API.
    Anthropic,
    /// OpenAI Chat Completions.
    OpenAi,
    /// Any OpenAI-compatible server (Ollama, LM Studio, vLLM, a company proxy).
    Custom,
}

fn kind(provider: &str) -> CmdResult<Kind> {
    match provider {
        "anthropic" => Ok(Kind::Anthropic),
        "openai" => Ok(Kind::OpenAi),
        "custom" => Ok(Kind::Custom),
        _ => Err(err("badProvider", provider)),
    }
}

fn err(code: &str, detail: impl std::fmt::Display) -> CmdError {
    CmdError {
        code: code.into(),
        detail: Some(detail.to_string()),
    }
}

fn entry(provider: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(SERVICE, provider).ok()
}

fn key_for(provider: &str) -> Option<String> {
    if let Some(k) = SESSION
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(provider))
    {
        return Some(k.clone());
    }
    entry(provider)
        .and_then(|e| e.get_password().ok())
        .filter(|k| !k.is_empty())
}

/// Whether a key is saved for the provider. The key itself stays here.
#[tauri::command]
pub async fn ai_key_saved(provider: String) -> CmdResult<bool> {
    kind(&provider)?;
    tauri::async_runtime::spawn_blocking(move || key_for(&provider).is_some())
        .await
        .map_err(io_err)
}

/// Save the provider's key; an empty one deletes it. Says where it went.
#[tauri::command]
pub async fn ai_key_set(provider: String, value: String) -> CmdResult<crate::rtk::Stored> {
    kind(&provider)?;
    let value = value.trim().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let mut session = SESSION.lock().unwrap();
        let session = session.get_or_insert_with(HashMap::new);
        session.remove(&provider);
        let e = entry(&provider);
        if value.is_empty() {
            // A key that is still in the keychain would be used again, so a
            // refused delete is an error, not "removed".
            return match e.map(|e| e.delete_credential()) {
                None | Some(Ok(())) | Some(Err(keyring::Error::NoEntry)) => {
                    Ok(crate::rtk::Stored::Keychain)
                }
                Some(Err(e)) => Err(err("keyDelete", e)),
            };
        }
        Ok(match e.map(|e| e.set_password(&value)) {
            Some(Ok(())) => crate::rtk::Stored::Keychain,
            other => {
                if let Some(Err(err)) = other {
                    log::warn!("keychain unavailable, keeping the AI key for this session: {err}");
                }
                session.insert(provider, value);
                crate::rtk::Stored::Session
            }
        })
    })
    .await
    .map_err(io_err)?
}

/// The provider's base URL, checked: http(s) only, no credentials in it.
fn base(kind: Kind, base_url: &str) -> CmdResult<String> {
    let raw = base_url.trim();
    let raw = if raw.is_empty() {
        match kind {
            Kind::Anthropic => "https://api.anthropic.com/v1",
            Kind::OpenAi => "https://api.openai.com/v1",
            Kind::Custom => return Err(err("noServer", "set the server URL")),
        }
    } else {
        raw
    };
    let u = url::Url::parse(raw).map_err(|e| err("badUrl", e))?;
    if u.scheme() != "https" && u.scheme() != "http" {
        return Err(err("badUrl", "use an http or https URL"));
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err(err(
            "badUrl",
            "put the key in the API key field, not the URL",
        ));
    }
    Ok(raw.trim_end_matches('/').to_string())
}

/// `path` under the base URL for this kind of provider.
fn endpoint(kind: Kind, base: &str, what: Endpoint) -> String {
    match (kind, what) {
        (Kind::Anthropic, Endpoint::Chat) => format!("{base}/messages"),
        (_, Endpoint::Chat) => format!("{base}/chat/completions"),
        (_, Endpoint::Models) => format!("{base}/models"),
    }
}

#[derive(Clone, Copy)]
enum Endpoint {
    Chat,
    Models,
}

fn agent(timeout_s: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(10)))
        .timeout_global(Some(Duration::from_secs(timeout_s)))
        .http_status_as_error(false)
        .user_agent(concat!("MavCraft/", env!("CARGO_PKG_VERSION")))
        .build()
        .into()
}

fn headers<B>(
    mut req: ureq::RequestBuilder<B>,
    kind: Kind,
    key: Option<&str>,
) -> ureq::RequestBuilder<B> {
    match kind {
        Kind::Anthropic => {
            req = req.header("anthropic-version", "2026-10-21");
            if let Some(k) = key {
                req = req.header("x-api-key", k);
            }
        }
        Kind::OpenAi | Kind::Custom => {
            if let Some(k) = key {
                req = req.header("Authorization", &format!("Bearer {k}"));
            }
        }
    }
    req
}

/// Turn a provider's error answer into a short message for the UI.
fn http_error(status: u16, body: &[u8]) -> CmdError {
    let v: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    let msg = v
        .pointer("/error/message")
        .or_else(|| v.get("error"))
        .or_else(|| v.get("message"))
        .and_then(|m| m.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| String::from_utf8_lossy(&body[..body.len().min(300)]).into_owned());
    let code = match status {
        401 | 403 => "auth",
        404 => "notFound",
        429 => "rateLimited",
        500..=599 => "server",
        _ => "http",
    };
    err(code, format!("HTTP {status}: {msg}"))
}

fn read(resp: &mut ureq::http::Response<ureq::Body>) -> CmdResult<serde_json::Value> {
    let status = resp.status().as_u16();
    let body = resp
        .body_mut()
        .with_config()
        .limit(8 * 1024 * 1024)
        .read_to_vec()
        .map_err(|e| err("offline", e))?;
    if !(200..300).contains(&status) {
        return Err(http_error(status, &body));
    }
    serde_json::from_slice(&body).map_err(|e| err("badAnswer", e))
}

/// Send one chat request (the body is built by the UI in the provider's own
/// format) and return the provider's JSON answer.
#[tauri::command]
pub async fn ai_chat(
    provider: String,
    base_url: String,
    body: serde_json::Value,
) -> CmdResult<serde_json::Value> {
    let kind = kind(&provider)?;
    let base = base(kind, &base_url)?;
    tauri::async_runtime::spawn_blocking(move || {
        let key = key_for(&provider);
        if key.is_none() && kind != Kind::Custom {
            return Err(err("noKey", "no API key saved"));
        }
        let req = headers(
            agent(180).post(endpoint(kind, &base, Endpoint::Chat)),
            kind,
            key.as_deref(),
        )
        .header("content-type", "application/json");
        let mut resp = req
            .send(serde_json::to_vec(&body).map_err(io_err)?)
            .map_err(|e| err("offline", e))?;
        read(&mut resp)
    })
    .await
    .map_err(io_err)?
}

/// The models the provider offers this key, by id (for the Model list and
/// "Test connection").
#[tauri::command]
pub async fn ai_models(provider: String, base_url: String) -> CmdResult<Vec<String>> {
    let kind = kind(&provider)?;
    let base = base(kind, &base_url)?;
    tauri::async_runtime::spawn_blocking(move || {
        let key = key_for(&provider);
        if key.is_none() && kind != Kind::Custom {
            return Err(err("noKey", "no API key saved"));
        }
        let req = headers(
            agent(20).get(endpoint(kind, &base, Endpoint::Models)),
            kind,
            key.as_deref(),
        );
        let mut resp = req.call().map_err(|e| err("offline", e))?;
        Ok(model_ids(&read(&mut resp)?))
    })
    .await
    .map_err(io_err)?
}

/// Model ids from a `/models` answer (Anthropic, OpenAI and Ollama all use `data[].id`).
fn model_ids(v: &serde_json::Value) -> Vec<String> {
    let mut ids: Vec<String> = v
        .get("data")
        .and_then(|d| d.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    ids.sort();
    ids.dedup();
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls() {
        assert_eq!(
            endpoint(
                Kind::Anthropic,
                &base(Kind::Anthropic, "").unwrap(),
                Endpoint::Chat
            ),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            endpoint(
                Kind::OpenAi,
                &base(Kind::OpenAi, " ").unwrap(),
                Endpoint::Chat
            ),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            endpoint(
                Kind::Custom,
                &base(Kind::Custom, "http://localhost:11434/v1/").unwrap(),
                Endpoint::Models
            ),
            "http://localhost:11434/v1/models"
        );
        assert!(base(Kind::Custom, "").is_err());
        assert!(base(Kind::Custom, "file:///etc/passwd").is_err());
        assert!(base(Kind::OpenAi, "https://user:pw@example.com/v1").is_err());
        assert!(kind("mavlink").is_err());
    }

    #[test]
    fn errors_and_models() {
        let e = http_error(401, br#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#);
        assert_eq!(e.code, "auth");
        assert!(e.detail.unwrap().contains("invalid x-api-key"));
        let e = http_error(429, br#"{"error":{"message":"slow down"}}"#);
        assert_eq!(e.code, "rateLimited");
        let ids = model_ids(&serde_json::json!({"data":[{"id":"b"},{"id":"a"},{"id":"a"}]}));
        assert_eq!(ids, vec!["a", "b"]);
    }

    /// The assistant must never reach the flight controller. This module is
    /// its only way out of the UI, so it must not touch the link, the
    /// vehicle state or MAVLink in any form.
    #[test]
    fn no_vehicle_access() {
        let src = include_str!("ai.rs");
        // Only look at the code above the tests (this list names the words).
        let code = src.split("#[cfg(test)]").next().unwrap();
        for word in [
            "mavcraft_core",
            "mavlink",
            "Gcs",
            "AppState",
            "tauri::State",
            "set_param",
            "send_command",
            "crate::gcs",
            "crate::vehicle",
            "emit(",
        ] {
            assert!(!code.contains(word), "ai.rs must not use {word}");
        }
    }
}
