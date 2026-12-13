FROM rust:1.99.1-bookworm@sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c AS rust
RUN rustup component add rustfmt clippy

FROM node:22-bookworm@sha256:a9d1a8d55c021ed343f07bf360b214da01a663c00e1ea1ab925e64b296611a31
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo/bin /usr/local/cargo/bin
ENV PATH=/usr/local/cargo/bin:$PATH RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/home/node/.cargo
COPY scripts/vstack-isolation/inside.mjs /opt/inside.mjs
WORKDIR /opt/base
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts --no-audit --no-fund && cp -R node_modules/vstack /opt/vstack
COPY engine ./engine
USER node
RUN cargo fetch --locked --manifest-path engine/Cargo.toml && cargo clippy --version && cargo fmt --version
ENV CARGO_NET_OFFLINE=true npm_config_offline=true
WORKDIR /home/node
ENTRYPOINT ["node", "/opt/inside.mjs"]
