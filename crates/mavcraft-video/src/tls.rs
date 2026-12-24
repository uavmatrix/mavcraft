//! TLS for servers and cameras: plain Rust on every platform, so an Android
//! build needs no OpenSSL.

use std::sync::Arc;

use tokio_rustls::rustls::{self, pki_types::CertificateDer};

/// Trusts Mozilla's roots, plus the system's for a server with its own
/// authority, plus `extra` (DER).
pub(crate) async fn config(extra: &[Vec<u8>]) -> Result<rustls::ClientConfig, rustls::Error> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if let Ok(r) = tokio::task::spawn_blocking(rustls_native_certs::load_native_certs).await {
        roots.add_parsable_certificates(r.certs);
    }
    roots.add_parsable_certificates(extra.iter().map(|d| CertificateDer::from(d.clone())));
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_root_certificates(roots)
        .with_no_client_auth())
}
