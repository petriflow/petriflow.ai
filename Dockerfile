# syntax=docker/dockerfile:1.7

# Follow the Node 26 LTS patch line while keeping the Alpine release consistent.
ARG NODE_IMAGE=node:26-alpine

# Install runtime libraries once so both stages start with the same libxml2 package. The JVM is a JRE only: Groovy needs
# no compiler, and javac/jshell in the image would hand a code-execution bug a toolchain.
FROM ${NODE_IMAGE} AS runtime-base
WORKDIR /app
RUN apk add --no-cache ca-certificates libxml2 openjdk21-jre-headless

# ---- build ----
FROM runtime-base AS build

# libxmljs5 is native: compile it against the same Node ABI and Alpine base used at runtime.
RUN apk add --no-cache g++ libxml2-dev make python3

# Include workspace config before install: it allows the libxmljs5 build script.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

ENV PNPM_HOME=/pnpm
ENV PNPM_NO_MODIFY_PATH=1
ENV PATH="${PNPM_HOME}/bin:${PATH}"
ENV SHELL=/bin/sh

# Install the exact pnpm version declared by package.json without Corepack.
RUN pnpm_version="$(node -p 'require("./package.json").packageManager.split("@")[1].split("+")[0]')" \
    && wget -qO- https://get.pnpm.io/install.sh \
      | env PNPM_VERSION="$pnpm_version" sh -

RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

# Keep build-only packages out of the runtime image.
RUN pnpm prune --prod

# ---- runtime ----
# Runtime contract (the deployment repository is written against this; see docs/operations/deployment-contract.md):
#   user      numeric 1000:1000 (the image's `node` user), so `runAsNonRoot` can be verified without name lookups
#   PID 1     tini, which forwards SIGTERM to node and reaps the JVM child that runs Groovy validation
#   ports     3000 public  (/mcp, /applications/*, landing page)
#             9090 internal (/health liveness, /ready readiness, /admin/* (the admin API and the console page); never expose it publicly)
#             The internal listener binds 0.0.0.0 here so the orchestrator can reach it; keeping it off the public
#             Service/Ingress is the deployer's job.
#   probes    liveness GET :9090/health, readiness GET :9090/ready (503 while starting, draining or without Groovy)
#   shutdown  SIGTERM -> not ready at once -> SHUTDOWN_DELAY_MS -> drain, at most SHUTDOWN_GRACE_MS -> exit 0
#             (exit 1 when forced); the orchestrator's termination grace period must exceed both plus a few seconds
#   writable  verified with `--read-only --user 1000:1000 --cap-drop ALL` (scripts/conformance.sh):
#             /app/storage   MANDATORY: release files (and cache.json, see below); startup fails with EROFS without it.
#                            The VOLUME below makes it an anonymous *writable* volume even with --read-only, so a
#                            deployer must mount it explicitly (named volume, tmpfs, emptyDir), else data is lost
#                            with the container and anonymous volumes pile up.
#             /app/batches   PACKAGE_BATCH_DIR, needed by the batch endpoints (filesystem store). When it is not
#                            writable /ready answers 503 (failing: ["batches"]) and batch requests answer 503.
#                            Not needed with PACKAGE_BATCH_STORE=valkey or memory.
#             /tmp           optional: the JVM runs with -XX:-UsePerfData and Groovy writes nothing there.
#             $HOME          need not be writable (nothing is created in it).
#             cache.json     only used in REMOTE mode; PETRIFLOW_CACHE_FILE below puts it under /app/storage, so REMOTE
#                            also works with a read-only root filesystem. LOCAL mode never writes it.
FROM runtime-base AS runtime
ENV NODE_ENV=production
# The Groovy launcher deduces JAVA_HOME from javac, which a JRE does not have; without this it refuses to start.
# Validator spawns pass JAVA_HOME through (src/ts/services/validation/action-validation.service.ts allow-list).
ENV JAVA_HOME=/usr/lib/jvm/default-jvm
ENV HOST=0.0.0.0
ENV INTERNAL_HOST=0.0.0.0
ENV PACKAGE_BATCH_DIR=/app/batches
ENV PETRIFLOW_CACHE_FILE=/app/storage/cache.json
# OpenTelemetry preload: a no-op (no SDK package is even loaded) unless an OTEL_* exporter variable is set.
# A NODE_OPTIONS supplied at run time replaces this value, so keep the --require when overriding it.
ENV NODE_OPTIONS="--require /app/dist/ts/telemetry/telemetry.js"

ARG GROOVY_VERSION=5.0.5
ARG GROOVY_SHA256=eec490f4710cbb0811b935f78b4ec3da6d5eb19a25c692b3c7284ef9a1fc5182

RUN apk add --no-cache tini

# JVM + Groovy power action validation. Verify the pinned Apache binary before installing it.
RUN apk add --no-cache --virtual .groovy-install-deps curl unzip \
    && curl --fail --silent --show-error --location --ipv4 \
      --retry 5 --retry-delay 2 --retry-all-errors --connect-timeout 15 \
      "https://repo1.maven.org/maven2/org/apache/groovy/groovy-binary/${GROOVY_VERSION}/groovy-binary-${GROOVY_VERSION}.zip" \
      --output /tmp/groovy.zip \
    && echo "${GROOVY_SHA256}  /tmp/groovy.zip" | sha256sum -c - \
    && unzip -q /tmp/groovy.zip -d /opt \
    && rm /tmp/groovy.zip \
    && apk del .groovy-install-deps \
    && ln -s "/opt/groovy-${GROOVY_VERSION}/bin/groovy" /usr/local/bin/groovy

# The runtime tree mirrors the repository, so every path resolves as it does in development
# (see src/ts/services/core/paths.ts): the app root is the nearest directory with package.json.
# Deliberately root-owned (no --chown): the runtime user can read the code but not rewrite dist/, node_modules/ or
# Validator.groovy, so a bug that gives an attacker code execution as uid 1000 cannot persist by editing them.
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.xmcp ./.xmcp
COPY --from=build /app/dist ./dist
COPY --from=build /app/src/groovy ./src/groovy
COPY --from=build /app/src/public ./src/public
COPY --from=build /app/src/admin-ui ./src/admin-ui
COPY --from=build /app/src/petriflow ./src/petriflow
# The skills are compiled into .xmcp; get_modeling_principles reads its one reference file from here at runtime.
COPY --from=build /app/src/skills ./src/skills

# StorageService writes release files and CacheService (REMOTE mode only) cache.json under /app/storage; packaging batches go to /app/batches.
# These two are the only paths owned by the runtime user (no recursive chown: it would duplicate the whole tree in a layer).
RUN mkdir -p /app/storage /app/batches && chown 1000:1000 /app/storage /app/batches

# Use a named volume at this path to preserve synchronized releases across container replacement.
VOLUME ["/app/storage"]

USER 1000:1000
EXPOSE 3000 9090
STOPSIGNAL SIGTERM
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--enable-source-maps", "dist/ts/index.js"]
