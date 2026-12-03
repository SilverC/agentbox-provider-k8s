#!/usr/bin/env bash
set -euo pipefail

repository_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
temporary="$(mktemp -d "${TMPDIR:-/tmp}/agentbox-build-context.XXXXXX")"
probe_files=()
trap 'rm -f -- "${probe_files[@]}"; rm -rf -- "$temporary"' EXIT

# A directory exception in .dockerignore can silently include all its children.
# Use Docker's actual context filtering, with harmless untracked probes at each
# allowed directory depth, instead of reimplementing its pattern matcher.
for directory in "$repository_root" "$repository_root/runtime" "$repository_root/runtime/home"; do
  probe="$(mktemp "$directory/.agentbox-build-context-probe.XXXXXX")"
  probe_files+=("$probe")
  printf '%s\n' 'Harmless build-context exclusion probe; must not enter the image.' >"$probe"
done

DOCKER_BUILDKIT=1 docker build --no-cache --progress=plain --file - \
  --output "type=local,dest=$temporary/context" "$repository_root" <<'DOCKERFILE'
FROM scratch
COPY . /
DOCKERFILE

cat >"$temporary/expected" <<'FILES'
LICENSE
runtime/Dockerfile
runtime/LICENSE.agentbox
runtime/entrypoint.sh
runtime/fetch-runtime.mjs
runtime/home/.bashrc
runtime/home/.profile
runtime/profile.sh
runtime/system-CLAUDE.md
runtime/tmux.conf
FILES
LC_ALL=C sort -o "$temporary/expected" "$temporary/expected"
find "$temporary/context" -mindepth 1 ! -type d -printf '%P\n' |
  LC_ALL=C sort >"$temporary/actual"
if ! cmp -s "$temporary/expected" "$temporary/actual"; then
  echo 'Runtime build context must contain exactly the 10 reviewed source files.' >&2
  exit 1
fi
echo 'Docker exported exactly the 10 allowed runtime source files; all probes excluded.'
