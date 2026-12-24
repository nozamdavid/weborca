# Shared by the dependency recipes, which wasm/scripts/build_deps.sh runs. Every recipe starts from a new copy of
# the pinned source, so nothing left by an interrupted or older build is ever used.
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
source wasm/scripts/env.sh

# prepare NAME    new folders for one dependency. build_deps.sh empties the place before; here a leftover is an error
prepare() {
    SRC_DIR="$WASM_PREFIX-work/$1/source"
    BUILD_DIR="$WASM_PREFIX-work/$1/build"
    mkdir -p "$WASM_PREFIX-work"
    mkdir "$WASM_PREFIX-work/$1" "$SRC_DIR" "$BUILD_DIR"
}

# unpack ARCHIVE SHA256 URL...    fills SRC_DIR from wasm/build/src/ARCHIVE, which is downloaded when missing or damaged
unpack() {
    local archive="wasm/build/src/$1" checksum="$2" url
    shift 2
    mkdir -p wasm/build/src
    if ! sha256sum --check --status <<< "$checksum  $archive" 2>/dev/null; then
        for url in "$@"; do
            echo "Downloading $url"
            # Another build may download the same archive, so it only gets its name when it is complete.
            if curl -fsSL "$url" -o "$archive.$$" && sha256sum --check <<< "$checksum  $archive.$$"; then
                mv "$archive.$$" "$archive"
                break
            fi
            rm -f "$archive.$$"
        done
    fi
    sha256sum --check <<< "$checksum  $archive"
    case "$archive" in
        *.zip) unzip -q "$archive" -d "$SRC_DIR" ;;
        *) tar -xf "$archive" -C "$SRC_DIR" ;;
    esac
    # Every archive holds a single folder.
    SRC_DIR="$(echo "$SRC_DIR"/*)"
}

# apply_patch FILE    the source is new, so a patch that is missing or does not fit is an error
apply_patch() {
    patch -d "$SRC_DIR" -p1 --batch --forward --fuzz=0 < "$1"
}
