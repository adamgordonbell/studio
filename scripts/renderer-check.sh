#!/usr/bin/env bash
# renderer-check: a cargo command in renderer/ (the pre-commit hooks run `fmt --check` and `test`).
# It needs the toolchain renderer/rust-toolchain.toml pins, which a rustup-managed cargo picks by itself
# (`rustup component add rustfmt clippy` in renderer/ adds what `fmt` and `clippy` need). Without cargo, or with a
# cargo that is some other version (one not from rustup does not read the pin), the check is skipped with a line
# saying so, as every check that needs a tool that is not there.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../renderer"
pin="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' rust-toolchain.toml)"
command -v cargo >/dev/null || { echo "renderer $1: skipped, cargo is not installed (renderer/README.md)"; exit 0; }
have="$(cargo --version | awk '{ print $2 }')"
[ "$have" = "$pin" ] || { echo "renderer $1: skipped, cargo is $have and renderer/ is pinned to $pin (rustup's cargo first on PATH runs it)"; exit 0; }
exec cargo "$@"
