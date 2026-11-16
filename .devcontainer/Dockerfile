# The tools the project builds, tests and checks its format with, as its CI
# installs them. Written by Yukibana Light's Download.
FROM node:24
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*
