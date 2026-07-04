#!/bin/bash
# Build every libretro core. A single flaky clone or compile should NOT abort
# the whole batch — so we deliberately do not `set -e`. Each core is attempted
# independently and a pass/fail summary is printed at the end; the script exits
# non-zero only if at least one core failed, so CI still catches regressions.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Fail fast with a clear message if the toolchain is missing, rather than
# failing once per core with cryptic output.
if [ -n "$EMSDK" ] && [ -f "$EMSDK/emsdk_env.sh" ]; then
  source "$EMSDK/emsdk_env.sh" > /dev/null 2>&1
fi
if ! command -v emcc &> /dev/null; then
  echo "Error: emcc not found. Install and activate the Emscripten SDK first:"
  echo "  git clone https://github.com/emscripten-core/emsdk.git"
  echo "  cd emsdk && ./emsdk install latest && ./emsdk activate latest"
  echo "  source ./emsdk_env.sh"
  exit 1
fi

echo "=== Building all libretro cores ==="

PASSED=()
FAILED=()

for core_script in "$SCRIPT_DIR/cores/"*.sh; do
  [ -f "$core_script" ] || continue
  name="$(basename "$core_script" .sh)"
  echo ""
  echo "--- Building $name ---"
  if bash "$core_script"; then
    PASSED+=("$name")
  else
    echo "!!! $name failed — continuing with the rest"
    FAILED+=("$name")
  fi
done

echo ""
echo "=== Build summary ==="
echo "Built ${#PASSED[@]} / $(( ${#PASSED[@]} + ${#FAILED[@]} )) cores."
if [ ${#FAILED[@]} -gt 0 ]; then
  echo "Failed: ${FAILED[*]}"
  echo "Re-run an individual core with: bash scripts/cores/<name>.sh"
  exit 1
fi
echo "All cores built successfully."
