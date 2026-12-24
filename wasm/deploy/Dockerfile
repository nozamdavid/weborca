# syntax=docker/dockerfile:1
# Build from the repository root after wasm/scripts/build_all.sh. This packages the engines, previews and
# STEP module it built, and fails when one of them does not match the source in the build context.
# Pinned so a rebuild gets the Node version that was tested. Raise the digest to take Node and Debian updates.
ARG NODE_IMAGE=node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
# The app is built for one embedder policy, and the server has to send the same one. Both stages use this value.
ARG VITE_COEP=credentialless
FROM ${NODE_IMAGE} AS build
WORKDIR /workspace/wasm/app
COPY wasm/app/package.json wasm/app/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY wasm/app/ ./
COPY wasm/web/ /workspace/wasm/web/
COPY CMakeLists.txt /workspace/CMakeLists.txt
COPY version.inc /workspace/version.inc
COPY cmake/ /workspace/cmake/
COPY deps/ /workspace/deps/
COPY deps_src/ /workspace/deps_src/
COPY src/ /workspace/src/
COPY wasm/CMakeLists.txt /workspace/wasm/CMakeLists.txt
COPY wasm/engine/ /workspace/wasm/engine/
COPY wasm/preview/ /workspace/wasm/preview/
COPY wasm/step/ /workspace/wasm/step/
COPY wasm/deps/ /workspace/wasm/deps/
COPY wasm/scripts/ /workspace/wasm/scripts/
COPY wasm/build/runtime-identities/ /workspace/wasm/build/runtime-identities/
# Dockerfile.dockerignore lets only the modules, their manifests and the OCCT licenses through.
COPY wasm/build/orca-wasm64/wasm/engine/ /workspace/wasm/build/orca-wasm64/wasm/engine/
COPY wasm/build/orca-wasm64-8gb/wasm/engine/ /workspace/wasm/build/orca-wasm64-8gb/wasm/engine/
COPY wasm/build/orca-wasm32/wasm/engine/ /workspace/wasm/build/orca-wasm32/wasm/engine/
COPY wasm/build/orca-wasm64-preview/wasm/preview/ /workspace/wasm/build/orca-wasm64-preview/wasm/preview/
COPY wasm/build/orca-wasm32-preview/wasm/preview/ /workspace/wasm/build/orca-wasm32-preview/wasm/preview/
COPY wasm/build/step-module/ /workspace/wasm/build/step-module/
# The app build packs the printer profiles and the settings layout from the source.
COPY wasm/settings/ /workspace/wasm/settings/
COPY resources/ /workspace/resources/
ARG MOBILE_SLICE_STEPS=layer_height,wall_loops,sparse_infill_density,sparse_infill_pattern,enable_support,support_type
ENV MOBILE_SLICE_STEPS=${MOBILE_SLICE_STEPS}
ARG VITE_ALPHA_GATE_ENABLED=0
ENV VITE_ALPHA_GATE_ENABLED=${VITE_ALPHA_GATE_ENABLED}
ARG VITE_COEP
ENV VITE_COEP=${VITE_COEP}
ARG VITE_MODEL_CATALOG_API_URL=
ENV VITE_MODEL_CATALOG_API_URL=${VITE_MODEL_CATALOG_API_URL}
COPY wasm/tests/node/coep-default.test.mjs /workspace/wasm/tests/node/coep-default.test.mjs
COPY wasm/deploy/Dockerfile /workspace/wasm/deploy/Dockerfile
RUN npm run build
COPY wasm/deploy/precompress.mjs /workspace/wasm/deploy/precompress.mjs
RUN node /workspace/wasm/deploy/precompress.mjs dist

FROM ${NODE_IMAGE} AS web
ARG VITE_COEP
ENV NODE_ENV=production ORCA_HOST=weborca.noz.am ORCA_COEP=${VITE_COEP}
# The model thumbnail relay converts PNG, JPEG, GIF and large WebP images with /usr/bin/convert.
RUN apt-get update && apt-get install -y --no-install-recommends imagemagick && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build --chown=node:node /workspace/wasm/app/dist/ ./dist/
COPY --chown=node:node wasm/deploy/server.mjs ./server.mjs
COPY --chown=node:node wasm/deploy/coep.mjs wasm/deploy/model-thumbnail.mjs wasm/deploy/catalog-proxy.mjs ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "server.mjs"]
