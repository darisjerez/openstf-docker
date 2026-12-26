# syntax=docker/dockerfile:1
# Client image: ships only the obfuscated license loader and the encrypted
# service bundle(s). Source and the code key stay in the build stage.
# Build from the repo root with:
#   --secret id=code_key,src=licensing/keys/code-key.txt -f gateway/Dockerfile .

FROM node:18-alpine AS protect
WORKDIR /build
COPY common/protect/package.json common/protect/package-lock.json common/protect/
RUN cd common/protect && npm ci --no-audit --no-fund
COPY common/protect/ common/protect/
COPY common/license-public-key.txt common/
COPY gateway/gateway.js gateway/
RUN --mount=type=secret,id=code_key,required=true \
    node common/protect/build.js --src gateway --entries gateway.js --out /out --code-key-file /run/secrets/code_key

FROM node:18-alpine
RUN apk add --no-cache android-tools curl

WORKDIR /app

# scrcpy server pushed to each phone. The version must match SCRCPY_VERSION
# in gateway.js; the checksum is from the release's SHA256SUMS.txt.
ARG SCRCPY_VERSION=5.2
ARG SCRCPY_SHA256=24c077cb675b72adfa759e9d46a561585201a999fba172e196de85c71aae7e56
RUN mkdir vendor \
  && curl -fsSL -o vendor/scrcpy-server-v${SCRCPY_VERSION} \
     https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-server-v${SCRCPY_VERSION} \
  && echo "${SCRCPY_SHA256}  vendor/scrcpy-server-v${SCRCPY_VERSION}" | sha256sum -c -

COPY gateway/package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY gateway/public ./public
COPY --from=protect /out/ ./

EXPOSE 9110
CMD ["node", "loader.js", "gateway"]
