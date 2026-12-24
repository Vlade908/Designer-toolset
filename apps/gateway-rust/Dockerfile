FROM rust:1-slim-bookworm AS builder

WORKDIR /build
COPY Cargo.toml Cargo.lock ./
RUN mkdir -p src && printf "fn main() {}\n" > src/main.rs && cargo build --release && rm -rf src

COPY src ./src
COPY migrations ./migrations
RUN touch src/main.rs && cargo build --release

FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 gdet \
    && useradd -u 10001 -g gdet -m -s /usr/sbin/nologin gdet

WORKDIR /app
COPY --from=builder /build/target/release/gdet-gateway /usr/local/bin/gdet-gateway

USER 10001:10001
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/gdet-gateway"]
