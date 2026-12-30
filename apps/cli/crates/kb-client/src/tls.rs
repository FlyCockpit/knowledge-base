//! The one process-wide TLS crypto provider and the only HTTP client builder.
//!
//! Every HTTPS client in the workspace (the remote MCP client, `kb login`,
//! provider egress and model downloads) starts from [`http_client_builder`].
//! reqwest is built with `rustls-no-provider`, so it reads rustls's
//! process-default [`CryptoProvider`] when the client is built; this module
//! installs aws-lc-rs (not FIPS) as that default, with [`KX_GROUPS`] pinned
//! explicitly (rustls's own default order changed upstream): hybrid
//! X25519MLKEM768 first, then X25519, P-256 and P-384. The first ClientHello
//! carries an X25519MLKEM768
//! and an X25519 key share, so servers without ML-KEM that support X25519 pick
//! it without a HelloRetryRequest (P-256/P-384-only servers still connect,
//! after one).
//!
//! There is no fallback: the process default must be the provider this module
//! installed. If anything else installed a default first (another crypto
//! library, or even an identical aws-lc-rs provider), building a client fails
//! with [`ProviderMismatch`] instead of using it. A program that embeds
//! kb-client and also uses rustls itself should call [`install`] before its
//! own TLS setup and then rely on the installed default.

use std::sync::{Arc, OnceLock};

use rustls::{NamedGroup, crypto::CryptoProvider};

/// The key-exchange groups every client offers, in preference order.
pub const KX_GROUPS: [NamedGroup; 4] = [
    NamedGroup::X25519MLKEM768,
    NamedGroup::X25519,
    NamedGroup::secp256r1,
    NamedGroup::secp384r1,
];

/// Another TLS crypto provider was installed as the process default before
/// [`install`] ran, so TLS might not prefer the hybrid group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderMismatch {
    /// The groups the foreign default provider offers, in order.
    pub installed: Vec<NamedGroup>,
}

impl std::fmt::Display for ProviderMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "another TLS crypto provider is already installed in this process (key exchange {:?}); kb needs its own aws-lc-rs provider",
            self.installed
        )
    }
}

impl std::error::Error for ProviderMismatch {}

/// aws-lc-rs with [`KX_GROUPS`] pinned in preference order. Not FIPS.
///
/// The groups are not left to rustls's `default_provider()`: rustls 0.23.49
/// reordered its defaults to X25519MLKEM768, P-384, X25519, P-256 (and made
/// `prefer-post-quantum` a no-op), which would silently change the order
/// this crate promises. Selecting the `kx_group` statics that match each
/// [`KX_GROUPS`] entry keeps the offer stable across rustls bumps.
pub fn provider() -> CryptoProvider {
    use rustls::crypto::aws_lc_rs::kx_group;
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider.kx_groups = KX_GROUPS
        .iter()
        .map(|group| match group {
            NamedGroup::X25519MLKEM768 => kx_group::X25519MLKEM768,
            NamedGroup::X25519 => kx_group::X25519,
            NamedGroup::secp256r1 => kx_group::SECP256R1,
            NamedGroup::secp384r1 => kx_group::SECP384R1,
            other => panic!("unsupported kx group {other:?}"),
        })
        .collect();
    provider
}

/// Install [`provider`] as the process default on the first call; every call
/// returns it, or [`ProviderMismatch`] if some other code installed a default
/// first. rustls's default can never be replaced once set, so the outcome of
/// the first call holds for the life of the process.
pub fn install() -> Result<&'static Arc<CryptoProvider>, ProviderMismatch> {
    static INSTALLED: OnceLock<Result<&'static Arc<CryptoProvider>, ProviderMismatch>> =
        OnceLock::new();
    INSTALLED
        .get_or_init(|| {
            // `Ok` only when this call set the default, so it is ours.
            let ours = provider().install_default().is_ok();
            match CryptoProvider::get_default() {
                Some(installed) if ours => Ok(installed),
                other => Err(ProviderMismatch {
                    installed: other
                        .map(|p| p.kx_groups.iter().map(|g| g.name()).collect())
                        .unwrap_or_default(),
                }),
            }
        })
        .clone()
}

/// A reqwest builder whose client will use the process provider from
/// [`install`]. The only place in the workspace that creates one.
pub fn http_client_builder() -> Result<reqwest::ClientBuilder, ProviderMismatch> {
    install()?;
    Ok(reqwest::Client::builder())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_offers_hybrid_first_then_classical_and_is_not_fips() {
        let p = provider();
        let groups: Vec<NamedGroup> = p.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(groups, KX_GROUPS);
        assert_eq!(u16::from(groups[0]), 0x11ec);
        assert!(!p.fips(), "FIPS mode is not wanted");
    }

    #[test]
    fn install_owns_the_process_default_and_is_idempotent() {
        let first = install().unwrap();
        let second = install().unwrap();
        assert!(Arc::ptr_eq(first, second));
        assert!(Arc::ptr_eq(first, CryptoProvider::get_default().unwrap()));
        let groups: Vec<NamedGroup> = first.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(groups, KX_GROUPS);
        http_client_builder().unwrap().build().unwrap();
    }
}
