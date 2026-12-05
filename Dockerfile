# The Windows setup for Gundil Recorder (Gundil-Recorder-Setup.exe),
# built with NSIS from this repository's recorder program. Python, ffmpeg and
# WinSW go into it (pinned versions, checksums checked), so Windows PCs need
# no internet access to install.
FROM debian:bookworm-slim AS winsetup
RUN apt-get update && apt-get install -y --no-install-recommends nsis curl unzip ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
# Downloads first, from the download script alone: this layer stays cached
# until the pinned versions change, whatever else changes in the recorder.
# The downloaded archives are deleted once unpacked.
COPY recorder/windows/fetch-bundled.sh /tmp/fetch-bundled.sh
RUN sh /tmp/fetch-bundled.sh /bundle \
 && rm -f /bundle/ffmpeg-essentials.zip /bundle/python.tar.gz
COPY recorder/sprec ./recorder/sprec
COPY recorder/bin ./recorder/bin
COPY recorder/windows ./recorder/windows
RUN find recorder -name __pycache__ -prune -exec rm -rf {} + \
 && version="$(sed -n 's/^__version__ = "\(.*\)"/\1/p' recorder/sprec/__init__.py)" \
 && mkdir -p /out \
 && makensis -V2 -DVERSION="$version" -DBUNDLE=/bundle -DOUTFILE=/out/Gundil-Recorder-Setup.exe recorder/windows/setup.nsi

# The setup file alone, for scripts/build-recorder-release.sh
# (docker build --target winsetup-file --output type=local,dest=DIR .).
FROM scratch AS winsetup-file
COPY --from=winsetup /out/Gundil-Recorder-Setup.exe /

FROM node:22-alpine
WORKDIR /app
# ssh, bash and tar: installing recorders at sites from the portal (recorder/deploy.sh);
# curl and xz: the static ffmpeg it brings to OpenWrt routers.
RUN apk add --no-cache openssh-client bash tar curl xz tzdata
COPY package.json ./
COPY server ./server
COPY public ./public
# The recorder program and its installers: portal updates and installs.
COPY recorder/sprec ./recorder/sprec
COPY recorder/bin ./recorder/bin
COPY recorder/linux ./recorder/linux
COPY recorder/openwrt ./recorder/openwrt
COPY recorder/common ./recorder/common
COPY recorder/windows ./recorder/windows
COPY recorder/deploy.sh ./recorder/deploy.sh
COPY --from=winsetup /out/Gundil-Recorder-Setup.exe ./recorder-dist/Gundil-Recorder-Setup.exe
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
CMD ["node", "server/index.js"]
