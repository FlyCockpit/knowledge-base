//! The remote MCP client prefers hybrid post-quantum key exchange
//! (X25519MLKEM768) and still reaches servers without ML-KEM, proved on a
//! real loopback TLS handshake.
#![allow(clippy::unwrap_used)] // Assertions and fixture setup.

#[path = "common/tls_probe.rs"]
mod tls_probe;

use std::time::Duration;

use kb_client::{
    CallControl, ClientOptions, Credential, McpClient, McpResource, SecretToken, TransportPolicy,
};
use tls_probe::{Probe, Server, X25519, X25519MLKEM768};

async fn handshake(server: Server) -> tls_probe::Observed {
    let probe = Probe::start(server);
    let resource = McpResource::parse(
        &format!("{}/mcp", probe.origin()),
        TransportPolicy::HttpsOnly,
    )
    .unwrap();
    let credential = Credential::new(resource.clone(), SecretToken::new("kb_pat_tls".into()));
    let client = McpClient::new(resource, credential, ClientOptions::default()).unwrap();
    // The probe's untrusted certificate fails the call after the key exchange.
    let result = client
        .list_tools(&CallControl::timeout(Duration::from_secs(60)))
        .await;
    assert!(result.is_err(), "{result:?}");
    probe.finish()
}

#[tokio::test]
async fn mcp_client_offers_and_negotiates_x25519mlkem768_first() {
    let seen = handshake(Server::Hybrid).await;
    seen.assert_completed(X25519MLKEM768);
}

#[tokio::test]
async fn mcp_client_still_reaches_a_classical_only_server() {
    let seen = handshake(Server::ClassicalOnly).await;
    seen.assert_completed(X25519);
}

/// The probe itself: a peer that sends a real ClientHello but then a
/// plaintext certificate alert, without deriving any keys, must not count as
/// a completed key exchange, although rustls's server accepts that alert.
#[test]
fn a_plaintext_certificate_alert_does_not_prove_the_key_exchange() {
    use std::{
        io::{Read, Write},
        net::TcpStream,
        sync::Arc,
    };
    let probe = Probe::start(Server::Hybrid);
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(kb_client::tls::provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(rustls::RootCertStore::empty())
        .with_no_client_auth();
    let mut client =
        rustls::ClientConnection::new(Arc::new(config), "kb-tls-probe.invalid".try_into().unwrap())
            .unwrap();
    let mut tcp = TcpStream::connect(probe.addr).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(30))).unwrap();
    while client.wants_write() {
        client.write_tls(&mut tcp).unwrap();
    }
    // Wait for the server's flight, then answer it in plaintext.
    let mut flight = [0_u8; 4096];
    assert!(tcp.read(&mut flight).unwrap() > 0);
    // Alert record, TLS 1.2 legacy version, fatal (2) unknown_ca (48).
    tcp.write_all(&[21, 3, 3, 0, 2, 2, 48]).unwrap();
    let seen = probe.finish();
    seen.assert_hybrid_first();
    assert_eq!(seen.negotiated, Some(X25519MLKEM768), "{seen:?}");
    assert_eq!(
        seen.client_alert,
        Some(rustls::AlertDescription::UnknownCA),
        "{seen:?}"
    );
    assert_eq!(
        seen.completed(X25519MLKEM768),
        Err("the client sent a plaintext alert")
    );
}
