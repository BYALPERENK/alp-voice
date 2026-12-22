# syntax=docker/dockerfile:1
# Build context: the repository root (the server uses the shared `protocol` crate).
# The Rust version is the one in rust-toolchain.toml.
FROM rust:1.100.1-alpine AS build
RUN apk add --no-cache gcc musl-dev
WORKDIR /src
COPY protocol protocol
COPY server server
# Two jobs: more would need more memory than a small VPS has.
RUN CARGO_PROFILE_RELEASE_STRIP=true cargo build --jobs 2 --release --locked --manifest-path server/Cargo.toml
RUN mkdir -m 700 /data

# One static binary and nothing else: no shell, no package manager.
FROM scratch
COPY --from=build /src/server/target/release/alp-voice-server /usr/local/bin/alp-voice-server
COPY --from=build --chown=10001:10001 /data /data
USER 10001:10001
ENV PATH=/usr/local/bin ALP_DATA=/data ALP_LISTEN=0.0.0.0:8080
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["alp-voice-server", "healthcheck"]
ENTRYPOINT ["alp-voice-server"]
