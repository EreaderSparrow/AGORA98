# syntax=docker/dockerfile:1
# NT98 Blind Relay — hardened, statically linked, scratch-based image.
# Runtime footprint target: < 15 MB RSS (single-threaded tokio runtime, bounded queues,
# 6 MiB P2P chunk budget, zero disk writes). No shell, no package manager, no libc.
#
# Build from the repository root (the crate is a member of the Cargo workspace):
#   docker build -f crates/nt98-relayd/Dockerfile -t nt98-relayd .
# Run (read-only rootfs, all caps dropped, 32 MiB hard memory cap):
#   docker run --rm --read-only --cap-drop=ALL --security-opt no-new-privileges \
#     --memory=32m --pids-limit=64 -p 4198:4198/tcp -p 4198:4198/udp nt98-relayd

FROM rust:1-alpine AS build
RUN apk add --no-cache musl-dev
WORKDIR /src
# Only the relay crate + a minimal workspace manifest are needed (no cmake, no openssl).
COPY crates/nt98-relayd/Cargo.toml crates/nt98-relayd/Cargo.toml
COPY crates/nt98-relayd/src crates/nt98-relayd/src
RUN printf '[workspace]\nresolver = "2"\nmembers = ["crates/nt98-relayd"]\n\n[profile.release]\nopt-level = "z"\nlto = "fat"\ncodegen-units = 1\npanic = "abort"\nstrip = "symbols"\n' > Cargo.toml \
 && RUSTFLAGS="-C target-feature=+crt-static" cargo build --release -p nt98-relayd

FROM scratch
COPY --from=build /src/target/release/nt98-relayd /nt98-relayd
# Unprivileged, non-root numeric user (no /etc/passwd needed on scratch).
USER 65532:65532
EXPOSE 4198/tcp 4198/udp
ENV NT98_LOG=info
# Scratch has no shell/curl by design: probe `GET /health` externally (compose / k8s httpGet).
ENTRYPOINT ["/nt98-relayd"]
CMD ["--bind", "0.0.0.0:4198", "--p2p-budget-mib", "6"]
