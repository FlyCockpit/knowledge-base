//! Every HTTPS client prefers hybrid post-quantum key exchange
//! (X25519MLKEM768): `kb login`'s client on a real loopback handshake, and a
//! source guard that keeps every other client on `kb_client::tls`.
#![allow(clippy::unwrap_used)] // Assertions and fixture setup.

#[path = "../crates/kb-client/tests/common/tls_probe.rs"]
mod tls_probe;

use std::{fs, path::Path};

use kb::auth::Remote;
use kb_client::mcp::origin::{McpResource, TransportPolicy};
use tls_probe::{Probe, Server, X25519, X25519MLKEM768};

#[test]
fn login_client_offers_and_negotiates_x25519mlkem768_first() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    for (server, negotiated) in [
        (Server::Hybrid, X25519MLKEM768),
        (Server::ClassicalOnly, X25519),
    ] {
        let probe = Probe::start(server);
        let resource = McpResource::parse(&probe.origin(), TransportPolicy::HttpsOnly).unwrap();
        let remote = Remote::new(resource, None).unwrap();
        // The probe's untrusted certificate fails the request after the key exchange.
        // The client keeps its production 10-second timeout, which bounds how long
        // the platform verifier may take to reject the certificate (well under a
        // second on the Linux, macOS and Windows hosts this ran on).
        let started = runtime.block_on(remote.start(TransportPolicy::HttpsOnly, None));
        assert!(started.is_err());
        let seen = probe.finish();
        seen.assert_completed(negotiated);
    }
}

/// Production sources may build HTTP clients and touch the crypto provider
/// only through `kb_client::tls`. A line-based heuristic (it also flags these
/// spellings in comments and strings); the handshake tests are the proof.
const FORBIDDEN: [&str; 18] = [
    "Client::builder(",
    // Passed as a function path, e.g. `.map(reqwest::Client::builder)`.
    "Client::builder)",
    "ClientBuilder::new(",
    "Client::new()",
    "Client::default()",
    "ClientBuilder::default()",
    "reqwest::get(",
    "reqwest::blocking",
    // Imported or renamed client types would hide the builder calls above
    // (`use reqwest::Client; let c: Client = Default::default();`).
    "use reqwest::Client",
    "Client as ",
    "ClientBuilder as ",
    "crypto::ring",
    "install_default(",
    "builder_with_provider(",
    "tls_backend_preconfigured(",
    "use_preconfigured_tls(",
    "tls_backend_rustls(",
    "dangerous(",
];
/// What `kb_client::tls` itself needs.
const PROVIDER_MODULE_ALLOWED: [&str; 2] = ["Client::builder(", "install_default("];
const SOURCE_ROOTS: [&str; 4] = [
    "src",
    "crates/kb-client/src",
    "crates/kb-local/src",
    "xtask/src",
];
const PROVIDER_MODULE: &str = "crates/kb-client/src/tls.rs";

fn rust_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|e| e == "rs") {
            out.push(path);
        }
    }
}

/// The forbidden spellings on one line, minus what the provider module may use.
fn offending(line: &str, provider_module: bool) -> Vec<&'static str> {
    let mut found: Vec<&'static str> = FORBIDDEN
        .into_iter()
        .filter(|token| line.contains(token))
        .filter(|token| !(provider_module && PROVIDER_MODULE_ALLOWED.contains(token)))
        .collect();
    // `let c: reqwest::Client = Default::default();`
    if line.contains("reqwest") && line.contains("Default::default()") {
        found.push("reqwest + Default::default()");
    }
    // `let c: Client = Default::default();` after an import (see `client_imports`).
    if line.contains("Client = Default::default()") {
        found.push("Client = Default::default()");
    }
    // `use reqwest::{Client, Proxy};`
    if line.contains("use reqwest::{") && line.contains("Client") {
        found.push("use reqwest::{.. Client ..}");
    }
    found
}

/// Whole `use reqwest::…;` declarations (they may span lines) that import
/// reqwest's `Client` or `ClientBuilder` by name.
fn client_imports(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("use reqwest::") {
        let declaration = &rest[start..];
        let end = declaration.find(';').map_or(declaration.len(), |i| i + 1);
        let declaration = &declaration[..end];
        let names = declaration
            .split(|c: char| !(c.is_alphanumeric() || c == '_'))
            .any(|word| word == "Client" || word == "ClientBuilder");
        if names {
            found.push(declaration.split_whitespace().collect::<Vec<_>>().join(" "));
        }
        rest = &rest[start + end..];
    }
    found
}

#[test]
fn the_source_scan_catches_the_bypass_spellings() {
    for bypass in [
        "let c = reqwest::Client::builder().build()?;",
        "let c = reqwest::Client::new();",
        "let c = reqwest::Client::default();",
        "let b = reqwest::ClientBuilder::default();",
        "use reqwest::Client as Http;",
        "use reqwest::{Client as Http, Proxy};",
        "let _ = rustls::crypto::ring::default_provider();",
        "let _ = provider.install_default();",
        "let r = reqwest::get(url).await?;",
        "let c = reqwest::blocking::Client::builder();",
        "let c: reqwest::Client = Default::default();",
        "let b = hosts.map(reqwest::Client::builder);",
        "use reqwest::Client;",
        "use reqwest::{Client, Proxy};",
        "use reqwest::ClientBuilder;",
        "let c: Client = Default::default();",
    ] {
        assert!(!offending(bypass, false).is_empty(), "{bypass}");
    }
    assert!(offending("    Ok(reqwest::Client::builder())", true).is_empty());
    for fine in [
        "let http = kb_client::tls::http_client_builder()?",
        "let c = McpClient::new(resource, credential, options)?;",
        "    http: reqwest::Client,",
        "use reqwest::{Proxy, Url};",
    ] {
        assert!(offending(fine, false).is_empty(), "{fine}");
    }
    let multiline = "use reqwest::{\n    header::HeaderValue,\n    Client,\n};\nfn f() {}\n";
    assert_eq!(
        client_imports(multiline),
        ["use reqwest::{ header::HeaderValue, Client, };"]
    );
    assert_eq!(
        client_imports("use reqwest::{\n    ClientBuilder as B,\n};"),
        ["use reqwest::{ ClientBuilder as B, };"]
    );
    assert!(
        client_imports("use reqwest::{\n    header,\n    Proxy,\n};\nlet c: McpClient;").is_empty()
    );
}

#[test]
fn every_http_client_is_built_through_kb_client_tls() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut files = Vec::new();
    for dir in SOURCE_ROOTS {
        rust_files(&root.join(dir), &mut files);
    }
    assert!(files.len() > 20, "source roots moved: {files:?}");
    let mut offenders = Vec::new();
    for file in &files {
        let relative = file.strip_prefix(root).unwrap();
        let provider_module = relative == Path::new(PROVIDER_MODULE);
        let text = fs::read_to_string(file).unwrap();
        for (n, line) in text.lines().enumerate() {
            for token in offending(line, provider_module) {
                offenders.push(format!("{}:{}: {token}", relative.display(), n + 1));
            }
        }
        for import in client_imports(&text) {
            offenders.push(format!("{}: {import}", relative.display()));
        }
    }
    assert!(offenders.is_empty(), "{offenders:#?}");
    let provider = fs::read_to_string(root.join(PROVIDER_MODULE)).unwrap();
    assert!(provider.contains("rustls::crypto::aws_lc_rs::default_provider()"));
}

/// `cargo tree -i ring` shows no TLS path. In the graph a release build
/// resolves (`-e normal,build`: dev-dependencies excluded, so test-only
/// features cannot mask a production gap), on every target, every rustls and
/// rustls-webpki package uses aws-lc-rs with `prefer-post-quantum` and never
/// turns on `ring` (the lockfile still lists rustls-webpki's optional, unused
/// `ring` edge). No OpenSSL, native-tls or FIPS crate is in the graph at all.
/// `ring` itself remains a direct dependency of the workspace crates (HMAC,
/// AEAD, HKDF, digests, RNG).
#[test]
fn the_resolved_tls_stack_is_aws_lc_rs_without_ring() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let cargo = |args: &[&str]| -> String {
        let out = std::process::Command::new(env!("CARGO"))
            .current_dir(root)
            .args(args)
            .args(["--locked", "--offline"])
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(out.status.success(), "cargo {args:?}: {stderr}");
        String::from_utf8(out.stdout).unwrap()
    };
    for all_features in [false, true] {
        // The features of a crate in the graph (one line per dependency kind;
        // a second version would make `-i` ambiguous and fail the cargo call).
        let features = |crate_name: &str| -> Vec<Vec<String>> {
            let mut args = vec![
                "tree",
                "-e",
                "normal,build",
                "--target",
                "all",
                "--workspace",
                "-i",
                crate_name,
                "--depth",
                "0",
                "--prefix",
                "none",
                "-f",
                "{p}|{f}",
            ];
            if all_features {
                args.push("--all-features");
            }
            let all: Vec<Vec<String>> = cargo(&args)
                .lines()
                .filter(|l| l.starts_with(&format!("{crate_name} v")))
                .map(|l| {
                    let (_, features) = l.split_once('|').unwrap();
                    features.split(',').map(str::to_owned).collect()
                })
                .collect();
            assert!(!all.is_empty(), "{crate_name} is not in the graph");
            all
        };
        let has = |features: &[String], name: &str| features.iter().any(|f| f == name);
        for rustls in features("rustls") {
            assert!(has(&rustls, "aws_lc_rs"), "rustls: {rustls:?}");
            assert!(has(&rustls, "prefer-post-quantum"), "rustls: {rustls:?}");
            assert!(!has(&rustls, "ring"), "rustls: {rustls:?}");
            assert!(!has(&rustls, "fips"), "rustls: {rustls:?}");
        }
        for webpki in features("rustls-webpki") {
            assert!(has(&webpki, "aws-lc-rs"), "rustls-webpki: {webpki:?}");
            assert!(
                !webpki
                    .iter()
                    .any(|f| f == "ring" || f.starts_with("aws-lc-rs-fips")),
                "rustls-webpki: {webpki:?}"
            );
        }
        for aws_lc in features("aws-lc-rs") {
            assert!(!has(&aws_lc, "fips"), "aws-lc-rs: {aws_lc:?}");
        }
    }
    // Not anywhere, dev-dependencies included.
    let meta: serde_json::Value = serde_json::from_str(&cargo(&[
        "metadata",
        "--format-version",
        "1",
        "--all-features",
    ]))
    .unwrap();
    let names: Vec<&str> = meta["packages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"aws-lc-rs"), "metadata lists no aws-lc-rs");
    for other in ["native-tls", "openssl", "openssl-sys", "aws-lc-fips-sys"] {
        assert!(!names.contains(&other), "{other} is in the graph");
    }
}
