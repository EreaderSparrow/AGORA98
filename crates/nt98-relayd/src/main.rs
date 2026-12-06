//! `nt98-relayd` — NT98 Blind Relay daemon (HTTP/SSE over TCP + opaque UDP datagram plane).
//!
//! ```text
//! nt98-relayd [--bind ADDR:PORT] [--udp-bind ADDR:PORT | --no-udp] [--p2p-budget-mib N]
//!             [--rate-burst N] [--rate-per-sec N] [--keepalive-ms MS]
//!             [--threads N] [--self-test] [--help]
//! ```

#[cfg(target_os = "ios")]
compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use std::net::SocketAddr;
use std::time::Duration;

use nt98_relayd::{run_self_test, spawn_server, ServerConfig, SERVICE_NAME, SERVICE_VERSION};

const USAGE: &str = "\
nt98-relayd — NT98 Blind Relay (0 usernames, 0 client IPs, 0 disk writes, opaque 16-byte rotating routes)

USAGE:
    nt98-relayd [OPTIONS]

OPTIONS:
    --bind <ADDR:PORT>        HTTP/SSE listen address                  [default: 127.0.0.1:4198]
    --udp-bind <ADDR:PORT>    UDP datagram listen address              [default: same as --bind]
    --no-udp                  Disable the UDP datagram plane
    --p2p-budget-mib <N>      RAM budget for in-flight P2P chunks      [default: 6]
    --rate-burst <N>          Salted token-bucket burst limit          [default: 300]
    --rate-per-sec <N>        Salted token-bucket refill tokens/sec    [default: 150]
    --keepalive-ms <MS>       SSE `: keepalive` heartbeat interval ms  [default: 15000]
    --threads <N>             Worker threads (0 = single-threaded)     [default: 0]
    --self-test               Boot an ephemeral relay, verify all blind-relay guarantees, exit 0/1
    -h, --help                Print this help
    -V, --version             Print version
";

struct Cli {
    cfg: ServerConfig,
    threads: usize,
    self_test: bool,
}

fn parse_args() -> Result<Option<Cli>, String> {
    let mut cfg = ServerConfig::default();
    let mut udp_explicit: Option<SocketAddr> = None;
    let mut no_udp = false;
    let mut threads = 0usize;
    let mut self_test = false;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut val = |name: &str| args.next().ok_or_else(|| format!("{name} requires a value"));
        match a.as_str() {
            "--bind" => cfg.http_bind = val("--bind")?.parse().map_err(|e| format!("--bind: {e}"))?,
            "--udp-bind" => udp_explicit = Some(val("--udp-bind")?.parse().map_err(|e| format!("--udp-bind: {e}"))?),
            "--no-udp" => no_udp = true,
            "--p2p-budget-mib" => {
                let n: usize = val("--p2p-budget-mib")?.parse().map_err(|e| format!("--p2p-budget-mib: {e}"))?;
                cfg.p2p_budget_bytes = n.saturating_mul(1024 * 1024);
            }
            "--rate-burst" => {
                let n: u32 = val("--rate-burst")?.parse().map_err(|e| format!("--rate-burst: {e}"))?;
                if n == 0 {
                    return Err("--rate-burst must be >= 1".into());
                }
                cfg.rate_burst = n;
            }
            "--rate-per-sec" => {
                cfg.rate_per_sec = val("--rate-per-sec")?.parse().map_err(|e| format!("--rate-per-sec: {e}"))?;
            }
            "--keepalive-ms" => {
                let ms: u64 = val("--keepalive-ms")?.parse().map_err(|e| format!("--keepalive-ms: {e}"))?;
                if ms < 5 {
                    return Err("--keepalive-ms must be >= 5".into());
                }
                cfg.sse_keepalive = Duration::from_millis(ms);
            }
            "--threads" => threads = val("--threads")?.parse().map_err(|e| format!("--threads: {e}"))?,
            "--self-test" => self_test = true,
            "-h" | "--help" => {
                print!("{USAGE}");
                return Ok(None);
            }
            "-V" | "--version" => {
                println!("{SERVICE_NAME} {SERVICE_VERSION}");
                return Ok(None);
            }
            other => return Err(format!("unknown argument `{other}` (try --help)")),
        }
    }
    cfg.udp_bind = if no_udp { None } else { Some(udp_explicit.unwrap_or(cfg.http_bind)) };
    Ok(Some(Cli { cfg, threads, self_test }))
}

fn main() {
    let cli = match parse_args() {
        Ok(Some(c)) => c,
        Ok(None) => return,
        Err(e) => {
            eprintln!("error: {e}");
            std::process::exit(2);
        }
    };

    let rt = if cli.threads == 0 {
        tokio::runtime::Builder::new_current_thread().enable_all().build()
    } else {
        tokio::runtime::Builder::new_multi_thread().worker_threads(cli.threads).enable_all().build()
    }
    .expect("tokio runtime");

    let code = rt.block_on(async move {
        if cli.self_test {
            return match run_self_test().await {
                Ok(lines) => {
                    for l in &lines {
                        println!("{l}");
                    }
                    println!("nt98-relayd self-test: PASS ({} checks)", lines.len());
                    0
                }
                Err(e) => {
                    eprintln!("nt98-relayd self-test: {e}");
                    1
                }
            };
        }

        let h = match spawn_server(cli.cfg.clone()).await {
            Ok(h) => h,
            Err(e) => {
                eprintln!("error: bind failed: {e}");
                return 1;
            }
        };
        println!("{SERVICE_NAME} {SERVICE_VERSION} listening: http://{}  udp://{}", h.http_addr, h.udp_addr.map(|a| a.to_string()).unwrap_or_else(|| "disabled".into()));
        println!("blind relay: 0 usernames, 0 plaintext, 0 disk writes");
        let _ = tokio::signal::ctrl_c().await;
        println!("shutting down");
        h.shutdown().await;
        0
    });
    std::process::exit(code);
}
