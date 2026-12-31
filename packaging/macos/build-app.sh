#!/bin/bash
# Build the desktop and CLI together, with one Keychain identity.
set -euo pipefail
cd "$(dirname "$0")/../.."
install=false
link_cli=false
launch=false
export MAIL_NOTARY_PROFILE=""
while (( $# )); do
    case "$1" in
        --install) install=true ;;
        --link-cli) link_cli=true ;;
        --open) launch=true ;;
        --notarize) export MAIL_NOTARY_PROFILE="${2:?Pass a notarytool profile}"; shift ;;
        *) echo "usage: $0 [--install] [--link-cli] [--open] [--notarize PROFILE]" >&2; exit 2 ;;
    esac
    shift
done
if [[ -n ${CODESIGN_IDENTITY:-} ]]; then export MAIL_CODESIGN_IDENTITY="$CODESIGN_IDENTITY"; fi
if [[ -z ${MAIL_CODESIGN_IDENTITY:-} ]]; then
    MAIL_CODESIGN_IDENTITY=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | sed -n '1p')
    if [[ -z "$MAIL_CODESIGN_IDENTITY" ]]; then
        echo "No Developer ID identity found. Choose MAIL_CODESIGN_IDENTITY for a stable Keychain identity." >&2
        exit 1
    fi
    export MAIL_CODESIGN_IDENTITY
fi
if [[ $MAIL_CODESIGN_IDENTITY == - ]] && { "$install" || [[ -n $MAIL_NOTARY_PROFILE ]]; }; then
    echo "A stable signature is required for installation or notarization." >&2
    exit 1
fi
blood/scripts/build.sh release --app
app="$PWD/blood/dist/Mail.app"
if [[ -n $MAIL_NOTARY_PROFILE ]]; then
    tmp=$(mktemp -d)
    trap 'rm -f "$tmp/Mail.zip"; rmdir "$tmp"' EXIT
    ditto -c -k --keepParent "$app" "$tmp/Mail.zip"
    xcrun notarytool submit "$tmp/Mail.zip" --keychain-profile "$MAIL_NOTARY_PROFILE" --wait
    xcrun stapler staple "$app"
    spctl --assess --type execute --verbose "$app"
fi
target="$PWD/dist/Mail.app"
publish=(--dist)
if "$install"; then
    publish+=(--install)
    target=/Applications/Mail.app
fi
/usr/bin/python3 -IB scripts/install-blood.py "${publish[@]}"
if "$link_cli"; then
    cli="$HOME/.cargo/bin/mail"
    mkdir -p "$(dirname "$cli")"
    if [[ -L "$cli" ]]; then
        previous=$(readlink "$cli")
        if [[ $previous != /Applications/Mail.app/Contents/MacOS/mail && $previous != "$PWD/dist/Mail.app/Contents/MacOS/mail" ]]; then
            echo "Refusing to replace $cli pointing to an unrelated command" >&2
            exit 1
        fi
        ln -sfn "$target/Contents/MacOS/mail" "$cli"
    else
        ln -s "$target/Contents/MacOS/mail" "$cli"
    fi
fi
if "$launch"; then open "$target"; fi
