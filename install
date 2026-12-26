#!/usr/bin/env bash
set -euo pipefail

APP=openmi
REPO="LOWENDLAGANI/Openmi-cli"
PACKAGE="@minetallestmc/openmi"
DEFAULT_NPM_REGISTRY="https://registry.npmjs.org"
INSTALL_DIR="$HOME/.openmi/bin"

MUTED='\033[0;2m'
RED='\033[0;31m'
ORANGE='\033[38;5;214m'
NC='\033[0m'

usage() {
    cat <<EOF
Openmi Installer

Usage: install [options]

Options:
    -h, --help              Display this help message
    -v, --version <version> Install a specific version (e.g., 2.6.7)
    -b, --binary <path>     Install from a local binary instead of downloading
        --no-modify-path    Don't modify shell config files (.zshrc, .bashrc, etc.)

Examples:
    curl -fsSL https://raw.githubusercontent.com/$REPO/main/install | bash
    curl -fsSL https://raw.githubusercontent.com/$REPO/main/install | bash -s -- --version 2.6.7
    ./install --binary /path/to/openmi
EOF
}

requested_version=${VERSION:-}
no_modify_path=false
binary_path=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        -h|--help)
            usage
            exit 0
            ;;
        -v|--version)
            if [[ -n "${2:-}" ]]; then
                requested_version="$2"
                shift 2
            else
                echo -e "${RED}Error: --version requires a version argument${NC}"
                exit 1
            fi
            ;;
        -b|--binary)
            if [[ -n "${2:-}" ]]; then
                binary_path="$2"
                shift 2
            else
                echo -e "${RED}Error: --binary requires a path argument${NC}"
                exit 1
            fi
            ;;
        --no-modify-path)
            no_modify_path=true
            shift
            ;;
        *)
            echo -e "${ORANGE}Warning: Unknown option '$1'${NC}" >&2
            shift
            ;;
    esac
done

if ! command -v curl >/dev/null 2>&1; then
    echo -e "${RED}Error: curl is required to install Openmi${NC}" >&2
    exit 1
fi

mkdir -p "$INSTALL_DIR"

# Resolve the latest published version from the npm dist-tags when none was requested.
resolve_latest_version() {
    local registry="${NPM_CONFIG_REGISTRY:-${npm_config_registry:-$DEFAULT_NPM_REGISTRY}}"
    registry="${registry%/}"
    local tags
    tags=$(curl -fsSL --connect-timeout 15 "$registry/-/package/@minetallestmc%2fopenmi/dist-tags" 2>/dev/null || true)
    local version
    version=$(printf '%s' "$tags" | sed -n 's/.*"latest"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
    if [ -n "$version" ]; then
        printf '%s' "$version"
        return
    fi
    curl -fsSL --connect-timeout 15 -H "Accept: application/vnd.github+json" "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null |
        sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\{0,1\}\([^"]*\)".*/\1/p'
}

detect_target() {
    local os arch
    os=$(uname -s | tr '[:upper:]' '[:lower:]')
    arch=$(uname -m)
    case "$os" in
        linux) os="linux" ;;
        darwin) os="darwin" ;;
        mingw*|msys*|cygwin*) os="windows" ;;
        *) echo -e "${RED}Unsupported operating system: $os${NC}" >&2; exit 1 ;;
    esac
    case "$arch" in
        x86_64|amd64) arch="x64" ;;
        aarch64|arm64) arch="arm64" ;;
        *) echo -e "${RED}Unsupported CPU architecture: $arch${NC}" >&2; exit 1 ;;
    esac
    if [ "$os" = "linux" ]; then
        if [ -f /etc/alpine-release ] || (ldd --version 2>&1 || true) | grep -qi musl; then
            echo "$os-$arch-musl"
            return
        fi
    fi
    echo "$os-$arch"
}

install_binary() {
    local source="$1"
    local destination="$INSTALL_DIR/$APP"
    if [ "$(uname -s | tr '[:upper:]' '[:lower:]')" = "darwin" ]; then
        destination="$INSTALL_DIR/$APP"
    fi
    local temp="$destination.install.$$"
    cp "$source" "$temp"
    chmod +x "$temp"
    mv -f "$temp" "$destination"
}

if [ -n "$binary_path" ]; then
    if [ ! -f "$binary_path" ]; then
        echo -e "${RED}Error: Binary not found at ${binary_path}${NC}"
        exit 1
    fi
    echo -e "${MUTED}Installing local binary to $INSTALL_DIR/$APP${NC}"
    install_binary "$binary_path"
else
    if [ -z "$requested_version" ]; then
        requested_version=$(resolve_latest_version)
    fi
    if [ -z "$requested_version" ]; then
        echo -e "${RED}Error: Could not determine the latest Openmi version. Pass --version explicitly.${NC}" >&2
        exit 1
    fi
    requested_version="${requested_version#v}"

    target=$(detect_target)
    extension="tar.gz"
    executable="$APP"
    if [[ "$target" == windows-* ]]; then
        extension="zip"
        executable="$APP.exe"
    fi
    url="https://github.com/$REPO/releases/download/v$requested_version/$APP-$target.$extension"

    tmpdir=$(mktemp -d 2>/dev/null || mktemp -d -t openmi-install)
    trap 'rm -rf "$tmpdir"' EXIT
    archive="$tmpdir/$APP-$target.$extension"

    echo -e "${MUTED}Downloading Openmi v$requested_version for $target...${NC}"
    if ! curl -fsSL --retry 3 --connect-timeout 15 -o "$archive" "$url"; then
        # Fall back to the baseline x64 build for older CPUs.
        if [[ "$target" == *-x64 || "$target" == *-x64-musl ]]; then
            if [[ "$target" == *-x64-musl ]]; then
                target="${target%-musl}-baseline-musl"
            else
                target="$target-baseline"
            fi
            url="https://github.com/$REPO/releases/download/v$requested_version/$APP-$target.$extension"
            archive="$tmpdir/$APP-$target.$extension"
            echo -e "${MUTED}Retrying with baseline build for older CPUs...${NC}"
            if ! curl -fsSL --retry 3 --connect-timeout 15 -o "$archive" "$url"; then
                echo -e "${RED}Error: Could not download Openmi v$requested_version from GitHub Releases.${NC}" >&2
                exit 1
            fi
        else
            echo -e "${RED}Error: Could not download Openmi v$requested_version from GitHub Releases.${NC}" >&2
            exit 1
        fi
    fi

    if [ "$extension" = "zip" ]; then
        if command -v unzip >/dev/null 2>&1; then
            unzip -q "$archive" -d "$tmpdir/extracted"
        else
            mkdir -p "$tmpdir/extracted"
            tar -xf "$archive" -C "$tmpdir/extracted"
        fi
    else
        mkdir -p "$tmpdir/extracted"
        tar -xzf "$archive" -C "$tmpdir/extracted"
    fi

    if [ ! -f "$tmpdir/extracted/$executable" ]; then
        echo -e "${RED}Error: The downloaded archive did not contain $executable${NC}" >&2
        exit 1
    fi
    install_binary "$tmpdir/extracted/$executable"
fi

add_to_path() {
    local bin_dir="$INSTALL_DIR"
    case ":$PATH:" in
        *":$bin_dir:"*) ;;
        *) echo -e "${ORANGE}Warning: $bin_dir is not on your PATH${NC}" >&2 ;;
    esac
    if [ "$no_modify_path" = true ]; then
        echo -e "${MUTED}Add this to your shell config: export PATH=\"$bin_dir:\$PATH\"${NC}"
        return
    fi
    local shell_name=""
    shell_name=$(basename "${SHELL:-}")
    local config_file=""
    case "$shell_name" in
        zsh) config_file="$HOME/.zshrc" ;;
        bash) config_file="$HOME/.bashrc" ;;
        fish) config_file="$HOME/.config/fish/config.fish" ;;
        *) config_file="$HOME/.profile" ;;
    esac
    mkdir -p "$(dirname "$config_file")"
    if [ "$shell_name" = "fish" ]; then
        if ! grep -qs "$bin_dir" "$config_file" 2>/dev/null; then
            echo "fish_add_path $bin_dir" >> "$config_file"
            echo -e "${MUTED}Added $bin_dir to PATH in $config_file${NC}"
        fi
        return
    fi
    if ! grep -qs "$bin_dir" "$config_file" 2>/dev/null; then
        {
            echo ""
            echo "# Openmi"
            echo "export PATH=\"$bin_dir:\$PATH\""
        } >> "$config_file"
        echo -e "${MUTED}Added $bin_dir to PATH in $config_file${NC}"
    fi
}

add_to_path

echo -e "${NC}Openmi was installed to $INSTALL_DIR/$APP${NC}"
if [ -z "$binary_path" ] || [ -x "$binary_path" ]; then
    "$INSTALL_DIR/$APP" --version || true
fi
echo -e "${MUTED}Restart your shell or run: export PATH=\"$INSTALL_DIR:\$PATH\"${NC}"
echo -e "${MUTED}Next: openmi login && openmi${NC}"
