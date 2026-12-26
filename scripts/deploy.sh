#!/bin/sh
# Deploy the latest main on the VPS. Run by GitHub Actions over SSH on every push (forced command), or by hand.
# Wrapped in a function so the whole script is read before `git reset` can replace this file mid-run.
main() {
  set -eu
  cd "$(dirname "$0")/.."
  git fetch --quiet origin main
  git reset --hard --quiet origin/main
  # The last commit that changed the app itself, so a docs-only push doesn't restart it.
  RELEASE=$(git log -1 --format=%h -- server shared src public index.html package-lock.json Dockerfile)
  export RELEASE
  docker compose up -d --build --pull always --remove-orphans # if the build or tests fail, the running version stays up
  docker image prune -f >/dev/null
  docker builder prune -f --filter until=168h >/dev/null || true # the build cache grew to 36 GB; a week's worth keeps builds fast
  echo "deployed $(git rev-parse --short HEAD)"
}
main "$@"
exit
