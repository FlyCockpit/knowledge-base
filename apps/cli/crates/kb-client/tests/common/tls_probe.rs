//! Loopback TLS server for the key-exchange tests of every HTTPS client in the
//! workspace (included with `#[path]` by each crate's test binary).
//!
//! It runs a real rustls (aws-lc-rs) server handshake against one client
//! connection, records the client's raw ClientHello records, the group the
//! server negotiated and the alert the client ends the handshake with.
//!
//! The certificate (`tls-probe-cert.der`, self-signed, its private key was
//! discarded) is untrusted, and the signer returns zeros, so no key material
//! lives in the repo. In TLS 1.3 the server's Certificate message is
//! encrypted under handshake keys derived from the negotiated group's shared
//! secret, so a client can only object to the certificate after it completed
//! that key exchange. rustls's server also accepts a *plaintext* alert until it
//! has decrypted a record, so the probe additionally requires the client's
//! alert to arrive as an encrypted record (type 23) and no plaintext alert
//! record (type 21): the server could only read that alert with the same keys.
#![allow(dead_code)] // Each test binary uses a subset of this shared fixture.

use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    sync::Arc,
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use rustls::{
    AlertDescription, ServerConfig, ServerConnection, SignatureAlgorithm, SignatureScheme,
    crypto::{CryptoProvider, aws_lc_rs},
    pki_types::CertificateDer,
    server::{ClientHello, ResolvesServerCert},
    sign::{CertifiedKey, Signer, SigningKey},
};

pub const X25519MLKEM768: u16 = 0x11ec;
pub const X25519: u16 = 0x001d;
pub const SECP256R1: u16 = 0x0017;
pub const SECP384R1: u16 = 0x0018;
/// What `kb_client::tls` offers, in order.
pub const OFFERED: [u16; 4] = [X25519MLKEM768, X25519, SECP256R1, SECP384R1];
/// The first flight's key shares: (group, share length).
pub const SHARES: [(u16, usize); 2] = [(X25519MLKEM768, 1216), (X25519, 32)];
/// Alerts a client sends when it rejects the server's certificate.
const CERTIFICATE_ALERTS: [AlertDescription; 6] = [
    AlertDescription::BadCertificate,
    AlertDescription::UnsupportedCertificate,
    AlertDescription::CertificateRevoked,
    AlertDescription::CertificateExpired,
    AlertDescription::CertificateUnknown,
    AlertDescription::UnknownCA,
];

/// Which groups the test server accepts.
#[derive(Clone, Copy, Debug)]
pub enum Server {
    /// rustls's aws-lc-rs defaults with `prefer-post-quantum`.
    Hybrid,
    /// X25519 and P-256 only, like a server without ML-KEM. P-384 is
    /// deliberately omitted: since rustls 0.23.49 servers rank P-384
    /// above X25519/P-256 regardless of the client's group order, so a
    /// server offering it would HelloRetryRequest for a group the
    /// client sent no share for, instead of picking the client's
    /// X25519 share from the first ClientHello as this probe checks.
    ClassicalOnly,
}

#[derive(Debug)]
pub struct Observed {
    /// ClientHello messages the client sent (2 would mean a HelloRetryRequest).
    pub client_hellos: usize,
    /// `supported_groups` of the first ClientHello.
    pub supported_groups: Vec<u16>,
    /// `key_share` entries of the first ClientHello.
    pub key_shares: Vec<(u16, usize)>,
    /// The group the server negotiated, if the handshake got that far.
    pub negotiated: Option<u16>,
    /// The protocol version the server negotiated.
    pub version: Option<rustls::ProtocolVersion>,
    /// The alert the server received.
    pub client_alert: Option<AlertDescription>,
    /// Record content types the client sent, in order.
    pub record_types: Vec<u8>,
    /// Any other server-side handshake error.
    pub server_error: Option<String>,
}

impl Observed {
    /// The client offered the hybrid group first, with an X25519 share for
    /// classical servers, in a single ClientHello.
    pub fn assert_hybrid_first(&self) {
        assert_eq!(self.supported_groups, OFFERED, "{self:?}");
        assert_eq!(self.key_shares, SHARES, "{self:?}");
        assert_eq!(self.client_hellos, 1, "{self:?}");
    }

    /// [`Self::assert_hybrid_first`], the server negotiated `group` in TLS 1.3,
    /// and the client completed that key exchange: it rejected the encrypted
    /// certificate with an encrypted certificate alert.
    pub fn assert_completed(&self, group: u16) {
        self.assert_hybrid_first();
        if let Err(why) = self.completed(group) {
            panic!("{why}: {self:?}");
        }
    }

    /// Why the handshake does not prove a completed `group` key exchange.
    pub fn completed(&self, group: u16) -> Result<(), &'static str> {
        if self.negotiated != Some(group) {
            return Err("the server negotiated another group");
        }
        if self.version != Some(rustls::ProtocolVersion::TLSv1_3) {
            return Err("not TLS 1.3");
        }
        if !self
            .client_alert
            .is_some_and(|a| CERTIFICATE_ALERTS.contains(&a))
        {
            return Err("the client did not reject the certificate");
        }
        if self.record_types.contains(&21) {
            return Err("the client sent a plaintext alert");
        }
        if !self.record_types.contains(&23) {
            return Err("the client sent no encrypted record");
        }
        if self.server_error.is_some() {
            return Err("the server failed");
        }
        Ok(())
    }
}

pub struct Probe {
    pub addr: SocketAddr,
    task: JoinHandle<Observed>,
}

impl Probe {
    pub fn start(server: Server) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("test fixture");
        listener.set_nonblocking(true).expect("test fixture");
        let addr = listener.local_addr().expect("test fixture");
        let config = Arc::new(config(server));
        let task = thread::spawn(move || serve(&listener, config));
        Probe { addr, task }
    }

    /// `https://127.0.0.1:<port>`.
    pub fn origin(&self) -> String {
        format!("https://{}", self.addr)
    }

    pub fn finish(self) -> Observed {
        self.task.join().expect("tls probe thread")
    }
}

fn config(server: Server) -> ServerConfig {
    let mut provider = aws_lc_rs::default_provider();
    if let Server::ClassicalOnly = server {
        use aws_lc_rs::kx_group;
        provider.kx_groups = vec![kx_group::X25519, kx_group::SECP256R1];
    }
    let provider: Arc<CryptoProvider> = Arc::new(provider);
    let key = Arc::new(CertifiedKey::new(
        vec![CertificateDer::from(
            include_bytes!("tls-probe-cert.der").to_vec(),
        )],
        Arc::new(PlaceholderKey),
    ));
    ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("test fixture")
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(Fixed(key)))
}

fn serve(listener: &TcpListener, config: Arc<ServerConfig>) -> Observed {
    // Generous: platform verifiers may consult the network (Windows root
    // updates, macOS trustd) before rejecting the certificate.
    let until = Instant::now() + Duration::from_secs(60);
    let mut stream = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < until => {
                thread::sleep(Duration::from_millis(10));
            }
            Err(e) => panic!("the client never connected: {e}"),
        }
    };
    // BSD/macOS accepted sockets inherit the listener's O_NONBLOCK.
    stream.set_nonblocking(false).expect("test fixture");
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .expect("test fixture");
    let mut conn = ServerConnection::new(config).expect("test fixture");
    let mut tee = Tee {
        stream: &mut stream,
        seen: Vec::new(),
    };
    let (mut client_alert, mut server_error) = (None, None);
    // Until the client ends the handshake: its alert, EOF, the 30-second read
    // timeout or the overall deadline.
    while Instant::now() < until && tee.seen.len() < 64 * 1024 {
        match conn.read_tls(&mut tee) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let progressed = conn.process_new_packets();
        // Send the server's flight (or its own alert).
        while conn.wants_write() {
            if conn.write_tls(&mut *tee.stream).is_err() {
                break;
            }
        }
        match progressed {
            Ok(_) => {}
            Err(rustls::Error::AlertReceived(alert)) => {
                client_alert = Some(alert);
                break;
            }
            Err(e) => {
                server_error = Some(e.to_string());
                break;
            }
        }
    }
    let _ = tee.stream.flush();
    let hellos = client_hellos(&tee.seen);
    let first = hellos.first().unwrap_or_else(|| panic!("no ClientHello"));
    Observed {
        client_hellos: hellos.len(),
        supported_groups: supported_groups(first),
        key_shares: key_shares(first),
        negotiated: conn
            .negotiated_key_exchange_group()
            .map(|g| u16::from(g.name())),
        version: conn.protocol_version(),
        client_alert,
        record_types: record_types(&tee.seen),
        server_error,
    }
}

/// Content types of the complete records in `wire`.
fn record_types(wire: &[u8]) -> Vec<u8> {
    let mut types = Vec::new();
    let mut rest = wire;
    while rest.len() >= 5 {
        let len = usize::from(u16::from_be_bytes([rest[3], rest[4]]));
        if rest.len() < 5 + len {
            break;
        }
        types.push(rest[0]);
        rest = &rest[5 + len..];
    }
    types
}

struct Tee<'a> {
    stream: &'a mut TcpStream,
    seen: Vec<u8>,
}

impl Read for Tee<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.stream.read(buf)?;
        self.seen.extend_from_slice(&buf[..n]);
        Ok(n)
    }
}

#[derive(Debug)]
struct Fixed(Arc<CertifiedKey>);

impl ResolvesServerCert for Fixed {
    fn resolve(&self, _: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(Arc::clone(&self.0))
    }
}

#[derive(Debug)]
struct PlaceholderKey;

impl SigningKey for PlaceholderKey {
    fn choose_scheme(&self, offered: &[SignatureScheme]) -> Option<Box<dyn Signer>> {
        let scheme = [
            SignatureScheme::ECDSA_NISTP256_SHA256,
            SignatureScheme::ED25519,
        ]
        .into_iter()
        .find(|s| offered.contains(s))
        .or_else(|| offered.first().copied())?;
        Some(Box::new(PlaceholderSigner(scheme)))
    }

    fn algorithm(&self) -> SignatureAlgorithm {
        SignatureAlgorithm::ECDSA
    }
}

#[derive(Debug)]
struct PlaceholderSigner(SignatureScheme);

impl Signer for PlaceholderSigner {
    fn sign(&self, _: &[u8]) -> Result<Vec<u8>, rustls::Error> {
        Ok(vec![0; 64])
    }

    fn scheme(&self) -> SignatureScheme {
        self.0
    }
}

/// Bounds-checked big-endian reader over one ClientHello.
struct Cursor<'a>(&'a [u8]);

impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> &'a [u8] {
        assert!(self.0.len() >= n, "truncated ClientHello");
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        head
    }
    fn u8(&mut self) -> usize {
        usize::from(self.take(1)[0])
    }
    fn u16(&mut self) -> u16 {
        let b = self.take(2);
        u16::from_be_bytes([b[0], b[1]])
    }
    fn vec8(&mut self) -> &'a [u8] {
        let n = self.u8();
        self.take(n)
    }
    fn vec16(&mut self) -> &'a [u8] {
        let n = usize::from(self.u16());
        self.take(n)
    }
}

/// Bodies of every ClientHello in the plaintext handshake records seen.
fn client_hellos(wire: &[u8]) -> Vec<Vec<u8>> {
    let mut handshake = Vec::new();
    let mut records = Cursor(wire);
    while records.0.len() >= 5 {
        let len = usize::from(u16::from_be_bytes([records.0[3], records.0[4]]));
        if records.0.len() < 5 + len {
            // A partial record at the end (the client stopped mid-record).
            break;
        }
        let kind = records.u8();
        records.take(2);
        let fragment = records.vec16();
        match kind {
            22 => handshake.extend_from_slice(fragment),
            // ChangeCipherSpec compatibility records carry no handshake.
            20 => {}
            // Anything else (alerts, encrypted data) ends the plaintext.
            _ => break,
        }
    }
    let mut messages = Cursor(&handshake);
    let mut hellos = Vec::new();
    while messages.0.len() >= 4 {
        let kind = messages.u8();
        let len = (messages.u8() << 16) | usize::from(messages.u16());
        let body = messages.take(len);
        if kind == 1 {
            hellos.push(body.to_vec());
        }
    }
    hellos
}

fn extension(hello: &[u8], wanted: u16) -> Vec<u8> {
    let mut c = Cursor(hello);
    c.take(2 + 32); // legacy_version, random
    c.vec8(); // legacy_session_id
    c.vec16(); // cipher_suites
    c.vec8(); // legacy_compression_methods
    let mut exts = Cursor(c.vec16());
    assert!(c.0.is_empty(), "trailing ClientHello bytes");
    while !exts.0.is_empty() {
        let kind = exts.u16();
        let data = exts.vec16();
        if kind == wanted {
            return data.to_vec();
        }
    }
    panic!("ClientHello has no extension {wanted:#06x}");
}

fn supported_groups(hello: &[u8]) -> Vec<u16> {
    let ext = extension(hello, 10);
    let mut outer = Cursor(&ext);
    let mut list = Cursor(outer.vec16());
    assert!(outer.0.is_empty());
    let mut groups = Vec::new();
    while !list.0.is_empty() {
        groups.push(list.u16());
    }
    groups
}

fn key_shares(hello: &[u8]) -> Vec<(u16, usize)> {
    let ext = extension(hello, 51);
    let mut outer = Cursor(&ext);
    let mut list = Cursor(outer.vec16());
    assert!(outer.0.is_empty());
    let mut shares = Vec::new();
    while !list.0.is_empty() {
        let group = list.u16();
        shares.push((group, list.vec16().len()));
    }
    shares
}
