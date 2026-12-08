# syntax=docker/dockerfile:1
# Client image: ships only the obfuscated license loader and the encrypted
# service bundle(s). Source and the code key stay in the build stage.
# Build with: --secret id=code_key,src=licensing/keys/code-key.txt

FROM node:18-alpine AS protect
WORKDIR /build
COPY common/protect/package.json common/protect/package-lock.json common/protect/
RUN cd common/protect && npm ci --no-audit --no-fund
COPY common/protect/ common/protect/
COPY common/license-public-key.txt common/
COPY monitor/ monitor/
RUN --mount=type=secret,id=code_key,required=true \
    node common/protect/build.js --src monitor --entries device-monitor.js,resource-monitor.js --out /out --code-key-file /run/secrets/code_key

FROM node:18-alpine
RUN apk add --no-cache android-tools curl

WORKDIR /app

COPY monitor/package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY --from=protect /out/ ./

CMD ["node", "loader.js", "device-monitor"]
