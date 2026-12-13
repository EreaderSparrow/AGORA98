#[cfg(target_os = "ios")] compile_error!("NT98 explicitly excludes iOS/iPadOS targets to preserve lean binaries, direct OS hardware encoders, and unrestricted P2P/UDP networking.");

use nt98_sfud::{run_self_test, LiteServer, Sfu, SfuConfig, E2EE_ENV, MAX_ROOM_PARTICIPANTS};
use std::net::UdpSocket;
use std::process::ExitCode;

const USAGE: &str = "\
nt98-sfud - NT98 Blind Media SFU (forwards RTP/SFrame bytes unchanged; holds no media keys)

USAGE:
    nt98-sfud --self-test                 run the built-in 250-participant self-test (exit 0 = pass, 1 = fail)
    nt98-sfud --listen <addr:port>        run the nt98-sfud-lite UDP forwarder (blocking loop)
    nt98-sfud --listen <addr> --max-datagrams <n>   ... and exit after n datagrams (smoke tests)
    nt98-sfud --help | --version

ENV:
    NT98_E2EE_REQUIRED=0|1                refuse plaintext media (default: 1)
";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        None => {
            print!("{USAGE}");
            println!("\nNote: the UDP socket listener is `--listen <addr>`: it binds a std::net::UdpSocket and runs a simple blocking loop using the documented `nt98-sfud-lite` framing (see lib docs, LiteServer).");
            ExitCode::SUCCESS
        }
        Some("--help") | Some("-h") => {
            print!("{USAGE}");
            ExitCode::SUCCESS
        }
        Some("--version") | Some("-V") => {
            println!("nt98-sfud {} (max {} participants/room)", env!("CARGO_PKG_VERSION"), MAX_ROOM_PARTICIPANTS);
            ExitCode::SUCCESS
        }
        Some("--self-test") => {
            let report = run_self_test();
            println!("{report}");
            if report.passed() { ExitCode::SUCCESS } else { ExitCode::from(1) }
        }
        Some("--listen") => {
            let Some(addr) = args.get(1) else {
                eprintln!("--listen requires an address, e.g. --listen 0.0.0.0:7800");
                return ExitCode::from(2);
            };
            let mut max: Option<u64> = None;
            if args.len() > 2 {
                match (args[2].as_str(), args.get(3).and_then(|v| v.parse::<u64>().ok())) {
                    ("--max-datagrams", Some(n)) => max = Some(n),
                    _ => {
                        eprintln!("unexpected arguments after --listen <addr>\n\n{USAGE}");
                        return ExitCode::from(2);
                    }
                }
            }
            listen(addr, max)
        }
        Some(other) => {
            eprintln!("unknown argument: {other}\n\n{USAGE}");
            ExitCode::from(2)
        }
    }
}

fn listen(addr: &str, max: Option<u64>) -> ExitCode {
    let sock = match UdpSocket::bind(addr) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("bind {addr} failed: {e}");
            return ExitCode::from(1);
        }
    };
    let cfg = SfuConfig::from_env();
    eprintln!(
        "nt98-sfud listening on {} (e2ee_required={}, {})",
        sock.local_addr().map(|a| a.to_string()).unwrap_or_default(),
        cfg.e2ee_required,
        E2EE_ENV
    );
    let _ = sock.set_read_timeout(Some(std::time::Duration::from_millis(20)));
    let mut server = LiteServer::new(Sfu::new(cfg));
    let mut buf = vec![0u8; 65_535];
    let mut n = 0u64;
    while max.map_or(true, |m| n < m) {
        server.tick_speakers();
        match sock.recv_from(&mut buf) {
            Ok((len, from)) => {
                n += 1;
                for (to, dg) in server.handle_datagram(from, &buf[..len]) {
                    if let Err(e) = sock.send_to(&dg, to) {
                        eprintln!("send to {to} failed: {e}");
                    }
                }
            }
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(e) => eprintln!("recv error: {e}"),
        }
    }
    ExitCode::SUCCESS
}
