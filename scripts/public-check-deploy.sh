#!/bin/sh
# Deploy the public check to Vercel (docs/public-check.md). The first deploy and the daily refresh are this command:
#
#   VERCEL_PROJECT=blast-radius-check sh scripts/public-check-deploy.sh [--domain check.example.org]
#
# Steps, each of which stops the script when it fails (the live deployment keeps serving the previous snapshot):
#   1. refuse a checkout with uncommitted changes, or whose HEAD is on no remote branch (the page links that commit);
#      record HEAD's commit and the tag pointing at it, if any (git describe --tags --exact-match)
#   2. build the index from the live database through a safe copy (`public-check build`: VACUUM INTO from a read-only
#      connection; the database is never written to). The build stops when the newest contract read is more than 7 days
#      older than the copy: a stalled ingest is not republished as a fresh snapshot
#   3. stage it into a temporary directory and check it against the allow-list (`public-check stage`, `verify`)
#   4. `vercel deploy --prebuilt --prod --skip-domain`: a production deployment, not yet on the domains
#   5. smoke-test that deployment by POST: a known match and an unindexed address (`public-check smoke`)
#   6. `vercel promote` it to the production domains, then, with --domain, `vercel domains add` the domain
#
# Needs a clean git checkout, Node 24, the Vercel CLI (logged in with `vercel login`, or VERCEL_TOKEN set) and the
# project (`vercel project create <name>`). Settings, all optional but the first:
#   VERCEL_PROJECT     the project's name or id (passed as --project: no `vercel link` needed)
#   VERCEL_SCOPE       the team's slug or id (--scope), when the project is not in your personal account
#   VERCEL_AUTOMATION_BYPASS_SECRET  sent by the smoke test as x-vercel-protection-bypass: Standard Protection guards
#                      the new deployment's own URL until it is promoted
#   PUBLIC_CHECK_DB    the database to read (default: the app's own, as `npm run serve` opens it)
#   VERCEL, NODE, GIT  the commands to run (default: vercel, node, git)
#   ALLOW_UNPUSHED=1   deploy a HEAD that no remote branch contains (its commit link on the page will not resolve)
#   ALLOW_STALE=1      deploy even when the newest contract read is more than 7 days old (the page then warns)
set -eu

usage() {
  echo 'usage: VERCEL_PROJECT=<name> sh scripts/public-check-deploy.sh [--domain <domain>]' >&2
  exit 2
}
fail() {
  echo "public-check deploy: $1" >&2
  exit 1
}
# true when $1 matches the extended regular expression $2 as one whole line (a newline in $1 never matches)
matches() {
  [ "$(printf '%s' "$1" | wc -l | tr -d ' ')" = 0 ] && printf '%s\n' "$1" | grep -Eq -- "$2"
}

REPO=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
VERCEL=${VERCEL:-vercel}
NODE=${NODE:-node}
GIT=${GIT:-git}
DOMAIN=''

while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain)
      [ "$#" -ge 2 ] || usage
      DOMAIN=$2
      shift 2
      ;;
    --domain=*)
      DOMAIN=${1#--domain=}
      shift
      ;;
    *) usage ;;
  esac
done

# 0. settings and tools
: "${VERCEL_PROJECT:?set VERCEL_PROJECT to the Vercel project name (vercel project create <name>)}"
matches "$VERCEL_PROJECT" '^[a-z0-9][a-z0-9._-]{0,99}$|^prj_[A-Za-z0-9]{1,64}$' || fail 'VERCEL_PROJECT must be a project name (lower-case letters, digits, . _ -) or a prj_ id'
VERCEL_SCOPE=${VERCEL_SCOPE:-}
if [ -n "$VERCEL_SCOPE" ]; then
  matches "$VERCEL_SCOPE" '^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$' || fail 'VERCEL_SCOPE must be a team slug or id'
fi
if [ -n "$DOMAIN" ]; then
  # a lower-case host name with a dot, labels of 1-63 letters, digits and inner hyphens, a top-level label that starts
  # with a letter (so never an IP address), at most 253 characters, and not one of Vercel's own names
  [ "${#DOMAIN}" -le 253 ] || fail 'the domain is longer than 253 characters'
  matches "$DOMAIN" '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$' || fail 'the domain must be a lower-case host name such as check.example.org'
  case "$DOMAIN" in
    *.vercel.app | vercel.app | *.vercel.com | vercel.com) fail 'the domain must be your own, not a Vercel name' ;;
  esac
fi
for tool in "$NODE" "$VERCEL" "$GIT"; do
  command -v "$tool" > /dev/null 2>&1 || fail "$tool not found"
done
cli() {
  "$NODE" --disable-warning=ExperimentalWarning "$REPO/src/cli.ts" "$@"
}

# 1. the code: a clean checkout, its commit and tag
STATUS=$("$GIT" -C "$REPO" status --porcelain --untracked-files=normal)
[ -z "$STATUS" ] || fail 'the checkout has uncommitted changes or untracked files (git status): commit or stash them first'
COMMIT=$("$GIT" -C "$REPO" rev-parse --verify HEAD)
matches "$COMMIT" '^[0-9a-f]{40}([0-9a-f]{24})?$' || fail 'git rev-parse HEAD did not print a commit hash'
TAG=$("$GIT" -C "$REPO" describe --tags --exact-match HEAD 2> /dev/null || true)
if [ -n "$TAG" ]; then
  matches "$TAG" '^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$' || fail 'the tag at HEAD has characters the page cannot link to'
fi
REMOTE=$("$GIT" -C "$REPO" branch -r --contains "$COMMIT" 2> /dev/null || true)
if [ -z "$REMOTE" ] && [ "${ALLOW_UNPUSHED:-}" != 1 ]; then
  fail 'HEAD is on no remote branch: push it first (the page links this commit on GitHub), or set ALLOW_UNPUSHED=1'
fi
echo "1/6 code: commit $COMMIT${TAG:+, tag $TAG}"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/blast-public-check.XXXXXX")
cleanup() {
  rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
INDEX="$WORK/index/public-check-index.json"
STAGE="$WORK/stage"

# 2. the index, from a safe copy of the live database (the copy goes to $WORK and is deleted with it)
echo '2/6 build the index from a safe copy of the database'
set -- public-check build --out "$WORK/index" --commit "$COMMIT"
if [ -n "$TAG" ]; then set -- "$@" --tag "$TAG"; fi
if [ -n "${PUBLIC_CHECK_DB:-}" ]; then set -- "$@" --db "$PUBLIC_CHECK_DB"; fi
if [ "${ALLOW_STALE:-}" = 1 ]; then set -- "$@" --allow-stale; fi
TMPDIR="$WORK" cli "$@"

# 3. the staged directory: only .vercel/output, checked against the allow-list (twice: by stage, then on its own)
echo '3/6 stage and check it against the allow-list'
cli public-check stage --data "$INDEX" --out "$STAGE"
cli public-check verify "$STAGE"

# 4. a production deployment that is not on the domains yet
echo '4/6 deploy (prebuilt, production, not yet on the domains)'
set -- deploy --prebuilt --prod --skip-domain --yes --cwd "$STAGE" --project "$VERCEL_PROJECT"
if [ -n "$VERCEL_SCOPE" ]; then set -- "$@" --scope "$VERCEL_SCOPE"; fi
"$VERCEL" "$@" > "$WORK/deploy.out"
URL=$(cli public-check deployment-url "$WORK/deploy.out")
echo "    $URL"

# 5. the smoke test, on that deployment's own URL
echo '5/6 smoke test'
cli public-check smoke "$URL" --data "$INDEX"

# 6. live: promote, then the domain
echo '6/6 promote'
set -- promote "$URL" --yes
if [ -n "$VERCEL_SCOPE" ]; then set -- "$@" --scope "$VERCEL_SCOPE"; fi
"$VERCEL" "$@"
if [ -n "$DOMAIN" ]; then
  echo "    add $DOMAIN to $VERCEL_PROJECT"
  set -- domains add "$DOMAIN" "$VERCEL_PROJECT"
  if [ -n "$VERCEL_SCOPE" ]; then set -- "$@" --scope "$VERCEL_SCOPE"; fi
  "$VERCEL" "$@" || fail "the new deployment is live, but adding $DOMAIN failed: check the project's Settings, Domains (it may be there already)"
fi
echo "done: $URL is the production deployment (commit $COMMIT${TAG:+, tag $TAG})"
