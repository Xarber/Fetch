#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
set -eu
revision=57c4930abe34003dfb74923ec823ef6245a985ce
destination=${1:?Supply the private SDK installation directory}
archive=$(mktemp)
trap 'unlink "$archive"' EXIT
mkdir -p "$destination"
curl --fail --silent --show-error --location \
    "https://codeload.github.com/Xarber/xcenter-id-sdk/tar.gz/$revision" --output "$archive"
printf '%s  %s\n' c20a60777eac5a540c660f379e48ed8aa72b9b07761756081db44254be9a78cc "$archive" | sha256sum -c -
tar -xzf "$archive" --strip-components=1 -C "$destination"
npm --prefix "$destination" ci --omit=dev --ignore-scripts --no-audit --no-fund
