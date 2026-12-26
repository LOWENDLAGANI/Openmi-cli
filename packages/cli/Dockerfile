FROM alpine AS base

ARG BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=${BUN_RUNTIME_TRANSPILER_CACHE_PATH}
RUN apk add --no-cache libgcc libstdc++

FROM base AS build-amd64
COPY dist/openmi-linux-x64-baseline-musl/bin/openmi /usr/local/bin/openmi

FROM base AS build-arm64
COPY dist/openmi-linux-arm64-musl/bin/openmi /usr/local/bin/openmi

ARG TARGETARCH
FROM build-${TARGETARCH}
RUN openmi --version
ENTRYPOINT ["openmi"]
