#!/usr/bin/env bash
# Load only the reviewed Kit planner and its dependency. No credentials or package install.
set -euo pipefail
tag=kit-d9b4aa125b7b6bf9bbf671a16e37454606ce3f7c
archive="$(mktemp)"
trap 'rm -f "$archive"' EXIT
curl --silent --show-error --fail --location --proto '=https' --proto-redir '=https' --max-filesize 48855646 --max-time 120 --retry 2 --output "$archive" "https://github.com/Open-Tamin/.github/releases/download/$tag/$tag.tar.gz"
echo "cece452402c01569ec489db2b6f09809215ee431e5b1169d7fe42a6c9720961d  $archive" | sha256sum --check
tar xzf "$archive" kit/packages/cli/src/branches.js kit/packages/cli/src/canon/glob.js
