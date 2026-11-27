#!/bin/sh
# Build the disassembler Blast Radius prefers: bin/evm of wjmelements/evm (William Morriss's EVM toolkit in C, public
# domain under the Unlicense), at one pinned commit, into vendor/evm/ (the binary is vendor/evm/bin/evm).
#
#   npm run evm:build              (or: sh scripts/build-evm.sh)
#   npm run evm:build -- --force   (fetch and build again, even when vendor/evm is current)
#
# Needs git, GNU make, a C compiler (gcc, else cc; or set CC), ar, perl and bash (the upstream Makefile's shell), and
# network to github.com for two fetches: wjmelements/evm at EVM_COMMIT, and the secp256k1 commit its tree pins as a
# submodule (bin/evm links it for the ECRECOVER precompile). Installs never run this (npm install --ignore-scripts):
# only this command builds it. Without it the bytecode feature uses its TypeScript port of `evm -d`.
#
# vendor/evm holds the binary and nothing else: bin/evm and .blast-commit (the commit it was built from). The checkout
# it is built in (the sources, .git, the secp256k1 tree, the objects, a macOS bin/evm.dSYM, upstream's own docs and
# its CLAUDE.md, which a coding agent reading files under vendor/evm would load as instructions) is deleted once the
# binary is out of it. bin/evm needs nothing from it at runtime (libsecp256k1 is linked in statically; only the C
# library is dynamic: otool -L, ldd), and the installed copy must answer the probe with the checkout already gone.
#
# A no-op when vendor/evm is current: .blast-commit is EVM_COMMIT, bin/evm answers the probe and nothing else is
# there. A current build that still holds its checkout (made before the checkout was pruned) is pruned without a
# fetch. Otherwise it fetches and builds in a fresh directory next to vendor/evm and swaps the new vendor/evm in only
# once its binary answers the probe, so a failed build leaves the previous one in place.
#
# To move the pin: set EVM_COMMIT to the new upstream commit (a full sha), SECP_COMMIT to the secp256k1 commit that
# tree pins (`git ls-tree <commit> secp256k1`; the build stops with both values when they disagree), and the same
# EVM_COMMIT in src/features/bytecode/evm-native.ts (test/evm-native.test.ts checks they match); then build, and
# regenerate test/fixtures/evm-native/codes.json with scripts/evm-fixtures.ts (docs/features/bytecode.md).
set -eu
umask 022

EVM_URL=https://github.com/wjmelements/evm.git
EVM_COMMIT=4c832fe5b45e13eb2f978ffa5c6822b2a2e03057
SECP_URL=https://github.com/bitcoin-core/secp256k1.git
SECP_COMMIT=6e2c8bc4ecdc6e71dbe7a368f360d8d453ce435d
# What the pinned tool prints for 33ff: one line. go-ethereum's `evm` (another program with the same name) does not.
PROBE_IN=33ff
PROBE_OUT='SELFDESTRUCT(CALLER)'

NL='
'
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd -P)
vendor=$root/vendor
dest=$vendor/evm

say() { printf 'evm: %s\n' "$*"; }
said=
die() {
  printf 'evm: error: %s\n' "$*" >&2
  said=1
  exit 1
}

force=
for arg in "$@"; do
  case $arg in
    --force) force=1 ;;
    *) die "unknown argument: $arg (usage: sh scripts/build-evm.sh [--force])" ;;
  esac
done

# Exactly the pinned tool's answer to the probe, trailing newline included (the dot keeps $(...) from eating it).
probe_ok() {
  [ -f "$1" ] && [ -x "$1" ] || return 1
  out=$(printf '%s' "$PROBE_IN" | "$1" -d 2>/dev/null; printf .)
  [ "$out" = "$PROBE_OUT$NL." ]
}

# vendor/evm as this script installs it: bin/evm and .blast-commit, nothing else (C collation: dot files first).
pruned() {
  [ "$(cd "$1" 2>/dev/null && LC_ALL=C ls -A)" = ".blast-commit${NL}bin" ] && [ "$(cd "$1/bin" 2>/dev/null && LC_ALL=C ls -A)" = evm ]
}

# What a run killed outright (SIGKILL, a power cut) left next to vendor/evm: a half-made build holds upstream's
# checkout, its CLAUDE.md included; .evm-old.* holds the previous build when the run stopped in the middle of the swap
# (or could not move it back), and is put back first when nothing took vendor/evm's place. Swept before the no-op check,
# so an up-to-date run clears it too. A run names its directories after its pid (.evm-build.<pid>.XXXXXX), so those of
# a run still going (a build started meanwhile) are left alone; one that cannot be removed (a root-owned leftover of a
# killed sudo run, say) is reported, and the run goes on.
for leftover in "$vendor"/.evm-build.* "$vendor"/.evm-old.*; do
  [ -d "$leftover" ] || continue
  name=${leftover##*/}
  pid=${name#.evm-build.}
  pid=${pid#.evm-old.}
  pid=${pid%%.*}
  case $pid in
    '' | *[!0-9]*) ;;
    *) if kill -0 "$pid" 2>/dev/null; then continue; fi ;;
  esac
  case $name in
    .evm-old.*)
      if [ ! -e "$dest" ] && [ ! -L "$dest" ] && [ -d "$leftover/evm" ]; then
        if ! mv "$leftover/evm" "$dest"; then
          say "could not put back the previous build from vendor/$name/evm: move it to vendor/evm by hand" >&2
          continue
        fi
        say "put back the previous vendor/evm from vendor/$name (a run stopped in the middle of the swap)"
      fi
      ;;
  esac
  rm -rf "$leftover" 2>/dev/null || say "could not remove vendor/$name (a killed run's leftover): remove it by hand" >&2
done
stamp=$(cat "$dest/.blast-commit" 2>/dev/null || true)
current=
if [ "$stamp" = "$EVM_COMMIT" ] && probe_ok "$dest/bin/evm"; then current=1; fi
if [ -n "$current" ] && [ -z "$force" ] && pruned "$dest"; then
  say "up to date: vendor/evm/bin/evm is wjmelements/evm $EVM_COMMIT"
  exit 0
fi

mkdir -p "$vendor"
stage=$(mktemp -d "$vendor/.evm-build.$$.XXXXXX")
old=
cleanup() {
  status=$?
  if [ -n "$stage" ]; then rm -rf "$stage"; fi
  if [ -n "$old" ]; then rm -rf "$old"; fi
  # A step that failed by itself (the compiler, make, git) has said why above; say what it leaves.
  if [ "$status" -ne 0 ] && [ -z "$said" ]; then printf 'evm: error: the build stopped (status %s); vendor/evm is as it was\n' "$status" >&2; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

src=
if [ -n "$current" ] && [ -z "$force" ]; then
  # Current, but with the checkout it was built in: install its binary alone, as a build would.
  say "pruning vendor/evm: keeping bin/evm and .blast-commit (wjmelements/evm $EVM_COMMIT), removing the checkout"
  built=$dest/bin/evm
else
  for tool in git make ar perl bash; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is needed to build bin/evm (and was not found on PATH)"
  done
  cc=${CC:-}
  if [ -z "$cc" ]; then
    if command -v gcc >/dev/null 2>&1; then cc=gcc; elif command -v cc >/dev/null 2>&1; then cc=cc; else die 'a C compiler is needed (gcc or cc; or set CC)'; fi
  fi
  jobs=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)
  src=$stage/src

  # Fetch one commit by its full sha into $1, and stop unless HEAD is exactly that commit.
  fetch_commit() {
    git -c init.defaultBranch=main init -q "$1"
    git -C "$1" fetch -q --depth 1 --no-tags "$2" "$3" || die "could not fetch $3 from $2"
    git -C "$1" -c advice.detachedHead=false checkout -q --detach FETCH_HEAD
    got=$(git -C "$1" rev-parse HEAD)
    [ "$got" = "$3" ] || die "fetched $got from $2, not the pinned $3: not building it"
  }

  say "fetching wjmelements/evm at $EVM_COMMIT"
  fetch_commit "$src" "$EVM_URL" "$EVM_COMMIT"

  # The secp256k1 commit the evm tree pins: its gitlink ("160000 commit <sha>", then the path) must be this script's.
  # Unquoted on purpose: split into mode, type, sha and path.
  set -- $(git -C "$src" ls-tree HEAD secp256k1)
  if [ "${1:-}" != 160000 ] || [ "${2:-}" != commit ] || [ "${3:-}" != "$SECP_COMMIT" ]; then
    die "wjmelements/evm $EVM_COMMIT pins secp256k1 at ${3:-nothing}, this script at $SECP_COMMIT: set SECP_COMMIT to it"
  fi
  say "fetching bitcoin-core/secp256k1 at $SECP_COMMIT (the submodule wjmelements/evm pins)"
  rm -rf "$src/secp256k1"
  fetch_commit "$src/secp256k1" "$SECP_URL" "$SECP_COMMIT"

  # libsecp256k1, compiled directly from the three sources its own build compiles (src/secp256k1.c and the
  # precomputed tables), so no autotools are needed: with the recovery module (all bin/evm uses: ECRECOVER) and the
  # table sizes its configure defaults to. The Makefile's SECP256K1 variable then names this archive instead of the
  # autotools build (secp256k1/.libs/libsecp256k1.a, which the Makefile would make with autogen.sh and configure).
  say "building libsecp256k1 (recovery module)"
  lib=$src/.blast
  mkdir -p "$lib"
  for f in secp256k1 precomputed_ecmult precomputed_ecmult_gen; do
    "$cc" -O2 -DENABLE_MODULE_RECOVERY=1 -DECMULT_WINDOW_SIZE=15 -DCOMB_BLOCKS=43 -DCOMB_TEETH=6 \
      -I"$src/secp256k1/include" -I"$src/secp256k1/src" -c "$src/secp256k1/src/$f.c" -o "$lib/$f.o"
  done
  ar rcs "$lib/libsecp256k1.a" "$lib/secp256k1.o" "$lib/precomputed_ecmult.o" "$lib/precomputed_ecmult_gen.o"

  # bin/evm alone. MAKES=.make/bin/evm.d: the Makefile includes a dependency file for every program and test it can
  # build, and making those runs the compiler on dio.c and the websocket code, which need libcurl's headers; bin/evm
  # needs neither (its own dependency file lists everything it links).
  say "building bin/evm"
  make -C "$src" -j "$jobs" bin/evm CC="$cc" SECP256K1=.blast/libsecp256k1.a MAKES=.make/bin/evm.d

  probe_ok "$src/bin/evm" || die "the new bin/evm does not answer the probe ($PROBE_IN -> $PROBE_OUT): not installing it"
  built=$src/bin/evm
fi

# The new vendor/evm: the binary alone, and the commit it was built from.
new=$stage/evm
mkdir -p "$new/bin"
cp "$built" "$new/bin/evm"
printf '%s\n' "$EVM_COMMIT" >"$new/.blast-commit"
chmod 755 "$new" "$new/bin" "$new/bin/evm" # the server's user must be able to enter and run it
chmod 644 "$new/.blast-commit"
# With the checkout gone, the copy must still answer: it needs nothing from the tree it was built in.
if [ -n "$src" ]; then rm -rf "$src"; fi
probe_ok "$new/bin/evm" || die "bin/evm does not answer the probe once out of the tree it was built in: not installing it"

if [ -e "$dest" ] || [ -L "$dest" ]; then
  old=$(mktemp -d "$vendor/.evm-old.$$.XXXXXX")
  mv "$dest" "$old/evm"
fi
if ! mv "$new" "$dest"; then
  if [ -n "$old" ] && ! mv "$old/evm" "$dest"; then
    kept=$old
    old= # not removed on exit: it holds the previous build
    die "could not move the new build to vendor/evm, nor the previous one back: it is in $kept/evm (the next run puts it back)"
  fi
  die "could not move the new build to vendor/evm (the previous one, if any, is back in place)"
fi
say "installed vendor/evm/bin/evm: wjmelements/evm $EVM_COMMIT (vendor/evm holds bin/evm and .blast-commit, nothing else)"
