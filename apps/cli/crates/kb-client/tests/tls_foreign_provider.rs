//! A TLS crypto provider installed by someone else is refused, even one with
//! the same groups: kb builds no HTTP client rather than use it. This binary
//! runs as its own process, so the foreign default cannot leak into others.
#![allow(clippy::unwrap_used)] // Assertions and fixture setup.

use kb_client::{
    ClientError, ClientOptions, Credential, McpClient, McpResource, SecretToken, TransportPolicy,
    tls,
};

#[test]
fn a_foreign_default_provider_is_refused() {
    // Same aws-lc-rs groups as kb's, but not installed by `kb_client::tls`.
    // (Install kb's own provider value directly: rustls 0.23.49 changed
    // `aws_lc_rs::default_provider()`'s group order, so it no longer
    // carries exactly kb's groups.)
    tls::provider().install_default().unwrap();
    let refused = tls::install().unwrap_err();
    assert_eq!(refused.installed, tls::KX_GROUPS);
    assert!(tls::http_client_builder().is_err());
    let resource =
        McpResource::parse("https://kb.example/mcp", TransportPolicy::HttpsOnly).unwrap();
    let credential = Credential::new(resource.clone(), SecretToken::new("kb_pat_tls".into()));
    assert_eq!(
        McpClient::new(resource, credential, ClientOptions::default()).unwrap_err(),
        ClientError::TlsProvider
    );
}
