#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
export MAIL_BLOOD_FIXTURE=1 MAIL_BLOOD_TEST=1
mkdir -p dist
work=$(mktemp -d "$PWD/dist/tests.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
xcrun clang -std=c23 -fobjc-arc -Wall -Wextra -Werror -Wno-unused-parameter -Inative \
    -framework AppKit -framework Foundation -framework Security -framework WebKit \
    -framework Quartz -framework CoreGraphics -framework UniformTypeIdentifiers -framework ImageIO \
    -lsqlite3 -lcurl -lz native/*.m tests/native.m -o "$work/native"
"$work/native" "$work"
if [[ ${1:-} == --native-only ]]; then exit 0; fi
if [[ $# -eq 1 ]]; then
    exe=$1
else
    ./scripts/build.sh dev
    exe="$PWD/dist/mail"
fi
/usr/bin/python3 -I tests/cli.py "$exe" "$work"
"$exe" --demo --data-dir "$work/demo" --screenshot "$work/light.png"
"$exe" --demo --appearance dark --data-dir "$work/dark" --screenshot "$work/dark.png"
test -s "$work/light.png" && test -s "$work/dark.png"
if cmp -s "$work/light.png" "$work/dark.png"; then echo "Missing dark appearance" >&2; exit 1; fi
