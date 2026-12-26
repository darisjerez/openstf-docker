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

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY gateway.js ./
COPY public ./public

EXPOSE 9110
CMD ["node", "gateway.js"]
