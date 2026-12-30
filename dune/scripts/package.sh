#!/bin/bash
# Bundle a built Blood executable without changing the executable or its cache.
set -euo pipefail
fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 1 && -f $1 && -x $1 ]] || fail "Usage: $0 /path/to/built-executable"
project=$(cd "$(dirname "$0")/.." && pwd -P)
identity="${MAIL_CODESIGN_IDENTITY:-Developer ID Application: Erlin Hoxha (T29NU9NCA2)}"
[[ $identity != "-" || ${MAIL_DUNE_FIXTURE:-} == 1 ]] || fail "Use a stable code signing identity for Keychain access."
sdk=${BLOOD_ROOT:-${DUNE_ROOT:-$HOME/.local/share/blood}}
name='Mail'
bundle_id=org.erlin.mail
dist="$project/dist"
target="$dist/$name.app"
[[ ! -L $dist && ! -L $target ]] || fail "Refusing to follow an output symlink."
if [[ -e $target ]]; then
    prior=$(plutil -extract CFBundleIdentifier raw -o - "$target/Contents/Info.plist")
    [[ $prior == "$bundle_id" ]] || fail "Refusing to replace $prior"
fi

mkdir -p "$dist"
scratch=$(mktemp -d "$dist/.package.XXXXXXXX")
trap 'rm -r "$scratch"' EXIT
bundle="$scratch/$name.app"
contents="$bundle/Contents"
exe="$contents/MacOS/mail"
resources="$contents/Resources"
notices="$resources/Notices"
mkdir -p "$contents/MacOS" "$notices"/{Blood,Desktop}
cp -X "$1" "$exe"
chmod 755 "$exe"
lipo "$exe" -verify_arch arm64
iconset="$scratch/Mail.iconset"
mkdir -p "$iconset"
for size in 16 32 128 256 512; do
    sips -z "$size" "$size" "$project/resources/icon-1024.png" --out "$iconset/icon_${size}x${size}.png" >/dev/null
    double=$((2*size))
    sips -z "$double" "$double" "$project/resources/icon-1024.png" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$resources/Mail.icns"
license="$project/../LICENSE"
if [[ -f $project/LICENSE ]]; then license="$project/LICENSE"; fi
cp -X "$license" "$notices/Desktop/"
cp -X "$sdk"/{LICENSE,THIRD-PARTY-NOTICES.md,UNICODE-LICENSE.txt} "$notices/Blood/"

# The direct backend uses a runtime provider from a content-addressed directory.
# Copy exactly the one linked into this build. LLVM builds may be self-contained.
dependencies() { otool -L "$1" | sed -n '2,$s/^[[:space:]]*\(.*\) (compatibility version .*/\1/p'; }
rpaths() { otool -l "$1" | sed -n '/cmd LC_RPATH/{n;n;s/^[[:space:]]*path //;s/ (offset [0-9]*).*$//;p;}'; }
runtime=libblood_rt_dev.dylib
check_dependencies() {
    local dep
    dependencies "$1" | while IFS= read -r dep; do
        case "$dep" in
            /usr/lib/*|/System/Library/*|@rpath/"$runtime") ;;
            *) fail "Unexpected external library $dep" ;;
        esac
    done
}
check_dependencies "$exe"
old_path=$(rpaths "$exe")
if dependencies "$exe" | grep -Fxq "@rpath/$runtime"; then
    [[ $old_path == /* && -f $old_path/$runtime ]] || fail "Missing Blood runtime. Rebuild before packaging."
    mkdir "$contents/Frameworks"
    lib="$contents/Frameworks/$runtime"
    cp -X "$old_path/$runtime" "$lib"
    check_dependencies "$lib"
    [[ -z $(rpaths "$lib") ]] || fail "Unexpected runtime search path."
    install_name_tool -rpath "$old_path" '@executable_path/../Frameworks' "$exe"
    [[ $(rpaths "$exe") == '@executable_path/../Frameworks' ]] || fail "Failed to relocate runtime."
    codesign --force --sign "$identity" --timestamp=none --identifier "$bundle_id.runtime" "$lib"
elif [[ -n $old_path ]]; then
    fail "Unexpected executable search path $old_path"
fi

minimum=$(xcrun vtool -show-build "$exe" | awk '$1 == "minos" { print $2 }')
[[ $minimum =~ ^[0-9]+([.][0-9]+)*$ ]] || fail "Unknown deployment target."
cat > "$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>$bundle_id</string>
    <key>CFBundleName</key><string>$name</string>
    <key>CFBundleDisplayName</key><string>$name</string>
    <key>CFBundleExecutable</key><string>mail</string>
    <key>CFBundleIconFile</key><string>Mail.icns</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>0.2.0</string>
    <key>CFBundleVersion</key><string>2</string>
    <key>LSApplicationCategoryType</key><string>public.app-category.productivity</string>
    <key>LSMinimumSystemVersion</key><string>$minimum</string>
    <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
plutil -lint -s "$contents/Info.plist"
chmod -R a+rX "$bundle"
timestamp=--timestamp=none
if [[ -n ${MAIL_NOTARY_PROFILE:-} ]]; then timestamp=--timestamp; fi
codesign --force --options runtime --sign "$identity" "$timestamp" --identifier "$bundle_id" "$bundle"
codesign --verify --deep --strict "$bundle"

# Publish on the same volume. A failed update leaves the previous app intact.
/usr/bin/python3 -I - "$bundle" "$target" <<'PY'
import ctypes, os, sys
source, target = map(os.fsencode, sys.argv[1:])
rename = ctypes.CDLL(None, use_errno=True).renamex_np
RENAME_SWAP, RENAME_EXCL = 2, 4
if rename(source, target, RENAME_SWAP if os.path.exists(target) else RENAME_EXCL):
    error = ctypes.get_errno()
    raise OSError(error, os.strerror(error), target)
PY
printf '%s\n' "$target"
