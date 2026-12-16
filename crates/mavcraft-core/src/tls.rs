//! TLS settings shared by every HTTPS client in the app: map tiles, ADS-B,
//! forecasts, parameter docs, firmware manifests (ureq) and app updates
//! (the updater's reqwest).
//!
//! [`install_crypto_provider`] makes aws-lc-rs the process-wide rustls
//! provider, with the hybrid post-quantum key exchange X25519MLKEM768 offered
//! first, as the NSA/CISA advisory "Immediate Actions to Push Toward
//! Post-Quantum" (PP-26-4956, Dec 2026) asks for TLS clients. Servers that
//! don't support it still get X25519, P-256 or P-384, so nothing breaks.
//!
//! ureq and reqwest both use the process default when one is installed; ureq
//! falls back to ring (classical key exchange) when nothing installed one,
//! such as in headless tests.

use std::sync::Arc;

use rustls::crypto::CryptoProvider;
use rustls::NamedGroup;

/// The provider MavCraft's HTTPS clients use.
pub fn crypto_provider() -> CryptoProvider {
    rustls::crypto::aws_lc_rs::default_provider()
}

/// Install [`crypto_provider`] as the process default. Call it once at start,
/// before any HTTPS request. Returns false if a provider was already installed.
pub fn install_crypto_provider() -> bool {
    crypto_provider().install_default().is_ok()
}

/// The provider in use by this process, if one was installed.
pub fn installed_provider() -> Option<Arc<CryptoProvider>> {
    CryptoProvider::get_default().cloned()
}

/// The key exchange group offered first.
pub fn preferred_key_exchange() -> Option<NamedGroup> {
    crypto_provider().kx_groups.first().map(|g| g.name())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
    use rustls::{ClientConfig, ClientConnection, RootCertStore, ServerConfig, ServerConnection};

    #[test]
    fn prefers_hybrid_post_quantum_key_exchange() {
        assert_eq!(preferred_key_exchange(), Some(NamedGroup::X25519MLKEM768));
        let groups: Vec<_> = crypto_provider()
            .kx_groups
            .iter()
            .map(|g| g.name())
            .collect();
        // Classical fallbacks stay for servers without ML-KEM.
        assert!(groups.contains(&NamedGroup::X25519));
        assert!(groups.contains(&NamedGroup::secp384r1));
    }

    fn handshake(client_groups: Option<&[NamedGroup]>) -> NamedGroup {
        let cert = rcgen::generate_simple_self_signed(vec!["mavcraft.test".into()]).unwrap();
        let cert_der = CertificateDer::from(cert.cert.der().to_vec());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der()));

        let server = ServerConfig::builder_with_provider(Arc::new(crypto_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert_der.clone()], key)
            .unwrap();

        let mut client_provider = crypto_provider();
        if let Some(only) = client_groups {
            client_provider
                .kx_groups
                .retain(|g| only.contains(&g.name()));
        }
        let mut roots = RootCertStore::empty();
        roots.add(cert_der).unwrap();
        let client = ClientConfig::builder_with_provider(Arc::new(client_provider))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();

        let mut c = ClientConnection::new(
            Arc::new(client),
            ServerName::try_from("mavcraft.test").unwrap(),
        )
        .unwrap();
        let mut s = ServerConnection::new(Arc::new(server)).unwrap();
        let mut buf = Vec::new();
        for _ in 0..10 {
            if !c.is_handshaking() && !s.is_handshaking() {
                break;
            }
            buf.clear();
            c.write_tls(&mut buf).unwrap();
            s.read_tls(&mut buf.as_slice()).unwrap();
            s.process_new_packets().unwrap();
            buf.clear();
            s.write_tls(&mut buf).unwrap();
            c.read_tls(&mut buf.as_slice()).unwrap();
            c.process_new_packets().unwrap();
        }
        assert!(!c.is_handshaking(), "handshake did not finish");
        c.negotiated_key_exchange_group().unwrap().name()
    }

    #[test]
    fn negotiates_post_quantum_with_a_capable_server() {
        assert_eq!(handshake(None), NamedGroup::X25519MLKEM768);
    }

    #[test]
    fn falls_back_to_x25519_with_a_classical_peer() {
        assert_eq!(handshake(Some(&[NamedGroup::X25519])), NamedGroup::X25519);
    }
}
