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
COPY healer/ healer/
RUN --mount=type=secret,id=code_key,required=true \
    node common/protect/build.js --src healer --entries spotify-healer.js --out /out --code-key-file /run/secrets/code_key

FROM node:18-alpine
RUN apk add --no-cache android-tools curl

WORKDIR /app

COPY healer/package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY --from=protect /out/ ./

EXPOSE 9106
CMD ["node", "loader.js", "spotify-healer"]
