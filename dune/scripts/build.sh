#!/bin/bash
# Offline Blood build for Apple Silicon. See package.sh for the movable app.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
usage() { fail "Usage: $0 [dev|release|check|stage] [--app]"; }
mode=${1:-dev}
case "$mode" in
    dev)     flags=(--dev --emit exe); binary=mail ;;
    release) flags=(--release --opt 3); binary=mail-release ;;
    check|stage) [[ $# == 1 ]] || usage ;;
    *) usage ;;
esac
[[ $# -lt 2 || ( $# == 2 && $2 == --app ) ]] || usage
[[ $(uname -s) == Darwin && $(uname -m) == arm64 ]] || fail "Run natively on Apple Silicon."

project=$(cd "$(dirname "$0")/.." && pwd -P)
# Hosted jobs put their pinned SDK first via GITHUB_PATH.
if [[ ${GITHUB_ACTIONS:-} != true ]]; then export PATH="$HOME/.local/bin:$PATH"; fi
launcher=$(type -P blood) || fail "Install the blood launcher on PATH."
[[ $launcher == /* ]] || launcher="$PWD/$launcher"
sdk=$(cd "${BLOOD_ROOT:-${DUNE_ROOT:-$HOME/.local/share/blood}}" && pwd -P) || fail "Set BLOOD_ROOT to the Blood SDK."
source_tree=$(cd "${BLOOD_SOURCE:-${DUNE_SOURCE:-$sdk/src}}" && pwd -P) || fail "Set BLOOD_SOURCE to Blood's src directory."
export BLOOD_ROOT="$sdk" DUNE_ROOT="$sdk" BLOOD_STD_STORE="$sdk/std-store"
export BLOOD_OBJ_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/blood/objs"
[[ -x $sdk/blood && -d $sdk/std-store ]] || fail "Incomplete SDK in $sdk"
[[ -f $source_tree/std/package.blood && -f $source_tree/pkg/ui/package.blood ]] || fail "Missing std or pkg/ui in $source_tree"

# Only staged sources, the build lock and executable receipts belong here.
# The compiler stores are shared across projects and never rsynced.
base=${MAIL_DUNE_CACHE:-$HOME/Library/Caches/org.erlin.mail.dune}
[[ $base == /* && $base != / && $base/ != */../* ]] || fail "Choose an absolute cache directory."
ancestor=$base
while [[ ! -e $ancestor ]]; do ancestor=${ancestor%/*}; ancestor=${ancestor:-/}; done
ancestor=$(cd "$ancestor" && pwd -P)
for protected in "$project" "$sdk" "$source_tree" "$BLOOD_OBJ_CACHE"; do
    [[ -d $protected ]] || continue
    protected=$(cd "$protected" && pwd -P)
    [[ $ancestor/ != "$protected/"* ]] || fail "Keep the build cache outside $protected"
done
key=$(printf '%s\n' "$project" "$sdk" "$source_tree" | cksum)
cache="$base/mail-${key%% *}"
work="$cache/workspace"
[[ ! -L $cache && ! -L $work ]] || fail "Cache symlinks are unsupported."
mkdir -p "$cache"
mkdir "$cache/building" 2>/dev/null || fail "Cache busy. Check for a running build in $cache"
trap 'rmdir "$cache/building"' EXIT

for path in "$work"/{pkg,client,workspace.blood}; do
    [[ ! -L $path ]] || fail "Unexpected symlink at $path"
done
mkdir -p "$work"/{pkg,client}
# Explicit members keep unrelated Blood packages out of the workspace scan.
manifest='Workspace { members: ["std", "pkg/abi", "pkg/color", "pkg/gpu", "pkg/motion", "pkg/verify", "pkg/ui", "pkg/ui/authority", "pkg/ui/doc", "pkg/ui/handoff", "pkg/ui/render_plan", "pkg/ui/tokens", "client"] }'
printf '%s\n' "$manifest" | cmp -s - "$work/workspace.blood" || printf '%s\n' "$manifest" > "$work/workspace.blood"
# Walk the immutable inputs once on hot builds. Checking ctime also catches
# removals, renames and same-second edits with a preserved modification time.
packages=("$source_tree/pkg"/{abi,color,gpu,motion,verify,ui})
stamp="$cache/dependencies"
changed=1
if [[ -f $stamp && -f $work/std/package.blood && -f $work/pkg/ui/package.blood ]]; then
    changed=$(find "$source_tree/std" "${packages[@]}" -cnewer "$stamp" -print -quit)
fi
if [[ -n $changed ]]; then
    touch "$stamp.next"
    if [[ -e $work/std ]] || ! cp -cR "$source_tree/std" "$work/"; then
        rsync -rtc --delete "$source_tree/std" "$work/"
    fi
    if [[ -e $work/pkg/ui ]] || ! cp -cR "${packages[@]}" "$work/pkg/"; then
        rsync -rtc --delete "${packages[@]}" "$work/pkg/"
    fi
    mv "$stamp.next" "$stamp"
fi
# Compare file contents even for edits made in the same second.
rsync -rtc --delete "$project"/{package.blood,src,native} "$work/client/"
if [[ $mode == stage ]]; then printf '%s\n' "$work"; exit 0; fi

export PATH="/opt/homebrew/opt/llvm/bin:/opt/homebrew/bin:$PATH"
export BLOOD_OFFLINE=1 BLOOD_CPU=apple-m4 BLOOD_JOBS="${BLOOD_JOBS:-7}"
unset BLOOD_DB BLOOD_DAEMON BLOOD_ONESHOT BLOOD_MACHO_MEMORY BLOOD_DIRECT_LD BLOOD_RELEASE_CC
SDKROOT=$(xcrun --sdk macosx --show-sdk-path)
BLOOD_CC=$(xcrun --find clang)
export SDKROOT BLOOD_CC
cd "$work"
if [[ $mode == check ]]; then "$launcher" check client/src/; exit 0; fi
[[ ! -L $project/dist && ! -L $project/dist/$binary ]] || fail "Refusing to follow an output symlink."
mkdir -p "$project/dist"
output="$project/dist/$binary"

# Reuse an unchanged executable only within this private workspace. Hash the
# exact staged sources, build flags, tool identities and published binary.
# The dependency stamp is replaced on every std or pkg source-tree change.
receipt="$cache/$binary.receipt"
tools=("$launcher" "$sdk/blood")
if [[ -x $sdk/blood-m4 ]]; then tools+=("$sdk/blood-m4"); fi
build_key() {
    {
        printf '%s\0' "$project" "$sdk" "$SDKROOT" "$BLOOD_CC" "$mode" "${flags[@]}"
        env | LC_ALL=C sort | grep -E '^(BLOOD_|DEVELOPER_DIR=|MACOSX_DEPLOYMENT_TARGET=|PATH=|CPATH=|CFLAGS=|LDFLAGS=|LIBRARY_PATH=)'
        stat -Lf '%N:%i:%.9Fm:%.9Fc:%z' "$stamp" "${tools[@]}" "$sdk"/{libblood_macho.dylib,system.tbd} "$BLOOD_CC" "$SDKROOT/SDKSettings.plist"
        cat "$project/scripts/build.sh" workspace.blood
        COPYFILE_DISABLE=1 /usr/bin/tar -cf - client/package.blood client/src client/native
    } | /usr/bin/openssl dgst -sha256
}
artifact_key() {
    local lib provider
    lib=()
    if [[ $mode == dev ]]; then
        provider=$(otool -l "$output" | awk '/cmd LC_RPATH/{getline; getline; sub(/^ *path /,""); sub(/ \(offset [0-9]+\)$/,""); print}')
        [[ $provider == "$BLOOD_OBJ_CACHE/"* && -f $provider/libblood_rt_dev.dylib ]] || return 1
        lib=("$provider/libblood_rt_dev.dylib")
        /usr/bin/openssl dgst -sha256 "$output" "${lib[@]}"
    else
        /usr/bin/openssl dgst -sha256 "$output"
    fi
}
inputs=$(build_key)
reuse=0
if [[ ${BLOOD_FORCE:-${DUNE_FORCE:-0}} != 1 && -x $output && -f $receipt && ! -L $receipt ]] &&
   digest=$(artifact_key) && [[ $(<"$receipt") == "$inputs"$'\n'"$digest" ]]; then
    reuse=1
fi
if [[ $reuse == 0 ]]; then
    BLOOD_DEV_BACKEND=arm64 BLOOD_DEV_STRICT=1 "$launcher" build letter.main "${flags[@]}" --lto off -o "$output"
    if digest=$(artifact_key); then
        tmp_receipt=$(mktemp "$cache/receipt.XXXXXXXX")
        printf '%s\n%s\n' "$inputs" "$digest" > "$tmp_receipt"
        mv -f "$tmp_receipt" "$receipt"
    fi
else
    printf 'unchanged: %s\n' "$mode"
fi
printf '%s\n' "$output"
if [[ ${2:-} == --app ]]; then "$project/scripts/package.sh" "$output"; fi
