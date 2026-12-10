//! Startup cutoffs must isolate unavailable members, including late replies.
use super::*;
use std::sync::Condvar;

/// Releases held fixture threads even when a test assertion unwinds.
struct Gate(Arc<(Mutex<bool>, Condvar)>);
impl Gate {
    fn new() -> Self {
        Self(Arc::new((Mutex::new(false), Condvar::new())))
    }
    fn release(&self) {
        let (lock, wake) = &*self.0;
        *lock.lock().unwrap() = true;
        wake.notify_all();
    }
    fn server(&self, method: &'static str) -> (Server, mpsc::Receiver<()>) {
        let gate = self.0.clone();
        let fake = Fake::full(&[KB_B]);
        let (tx, returned) = mpsc::channel();
        let server = Server::concurrent(move |_, wire, _| {
            if body(wire)["method"] == method {
                let (lock, wake) = &*gate;
                let (released, timeout) = wake
                    .wait_timeout_while(
                        lock.lock().unwrap(),
                        Duration::from_secs(300),
                        |released| !*released,
                    )
                    .unwrap();
                assert!(
                    *released && !timeout.timed_out(),
                    "test must release startup fixture"
                );
                let answer = fake.answer(wire);
                let _ = tx.send(());
                answer
            } else {
                fake.answer(wire)
            }
        });
        (server, returned)
    }
}
impl Drop for Gate {
    fn drop(&mut self) {
        self.release();
    }
}

fn survivor(method: &'static str) {
    // Declare the release guard after the servers so it drops first on failure.
    let gate = Gate::new();
    let (b, returned) = gate.server(method);
    let a = Fake::full(&[KB_A]).serve();
    let release = gate;
    let dir = support::canonical_tempdir();
    save(dir.path(), &a.origin, "a");
    save(dir.path(), &b.origin, "b");
    // B cannot finish until explicitly released AFTER the real discovery cutoff.
    let mut peer = start(dir.path(), &a, &b, &[]);
    assert_eq!(
        row(&peer.tools(), "knowledge_bases_list")["inputSchema"]["properties"]["server"]["enum"],
        json!(["a"]),
    );
    peer.ok("knowledge_bases_list", json!({"server":"a"}));
    let instructions = peer.request("server/discover", json!({}))["result"]["instructions"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        instructions.contains("Server `b` (")
            && instructions.contains("not available in this session")
    );
    release.release();
    returned
        .recv_timeout(Duration::from_secs(5))
        .expect("late fixture completion");
    // A late reply never publishes another catalog, retries, or learns B's IDs.
    assert_eq!(
        row(&peer.tools(), "knowledge_bases_list")["inputSchema"]["properties"]["server"]["enum"],
        json!(["a"])
    );
    let refused = peer.call("knowledge_bases_list", json!({"server":"b"}));
    assert_eq!(refused["isError"], true);
    assert!(calls(&b).is_empty());
    let methods: Vec<_> = b
        .seen
        .lock()
        .unwrap()
        .iter()
        .map(|r| body(&r.wire)["method"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        methods,
        if method == "server/discover" {
            vec!["server/discover"]
        } else {
            vec!["server/discover", "tools/list"]
        }
    );
    let merged = peer.call("knowledge_search_all", json!({"query":"x"}));
    let data = &merged["structuredContent"]["data"];
    assert_eq!(data["servers"][0]["status"], "ok");
    assert_eq!(data["servers"][1]["status"], "deadline");
    peer.close();
}

#[test]
fn r2a_stalled_discovery_serves_survivor_and_discards_late_completion() {
    survivor("server/discover");
}

#[test]
fn r2a_stalled_tools_list_serves_survivor_and_discards_late_completion() {
    survivor("tools/list");
}

#[test]
fn r2a_all_stalled_is_a_startup_error() {
    let gate = Gate::new();
    let (a, _) = gate.server("server/discover");
    let (b, _) = gate.server("tools/list");
    let _release = gate;
    let dir = support::canonical_tempdir();
    save(dir.path(), &a.origin, "a");
    save(dir.path(), &b.origin, "b");
    let output = cli(dir.path())
        .args([
            "mcp",
            "--server",
            &format!("a={}", a.origin),
            "--server",
            &format!("b={}", b.origin),
            "--allow-loopback-http",
        ])
        .assert()
        .failure()
        .get_output()
        .clone();
    assert!(output.stdout.is_empty(), "no partial session");
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("deadline"),
        "{:?}",
        output.stderr
    );
    assert!(calls(&a).is_empty() && calls(&b).is_empty());
}
