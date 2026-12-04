# Runtime image

Build from the repository root:

```sh
docker build -f runtime/Dockerfile -t agentbox-k8s-runtime:0.1.0 .
```

The image uses the official `node:24-bookworm-slim` base pinned by digest.
The build context includes only the runtime files and license explicitly listed
in `.dockerignore`. Debian apt packages still resolve at build time.
The AgentBox runtime artifact is pinned exactly to `@madarco/agentbox@0.34.0`.
`fetch-runtime.mjs` verifies its SHA-512 integrity before extracting an explicit
allowlist. It does not install or execute the downloaded npm package.

## Image contract

- A `vscode` user and group with UID/GID 1000, Bash and passwordless sudo.
- Default image user **root**, because Kubernetes exec does not select a user.
  The provider enters normal commands with `sudo -n -u vscode -H`.
- `/usr/local/bin/agentbox-ctl`, and upstream `git`, `gh`, host-tool and URL-open
  shims on PATH. Git itself remains at `/usr/bin/git`.
- Bash, Node.js, npm, curl, CA certificates, git/git-lfs, tar, rsync, tmux,
  Python, bubblewrap, and tini. No desktop or Docker daemon is installed.
- Python is also used by [exec forwarding](../README.md#forwarding-with-kata)
  to reach services inside a Kata guest without native CRI port forwarding.
- `tini` reaps child processes. The entrypoint initializes storage, then runs
  the default idle command as vscode. `/run/agentbox-k8s-ready` is written only
  after initialization and, on later boots, control-runtime recovery.

## Persistent layout

The provider's initContainer creates `home`, `workspace`, and `run` in the box's PVC.
The main container mounts the whole PVC at `/var/lib/agentbox-data`, its `home`
subdirectory at `/home/vscode`, its `workspace` subdirectory at `/workspace`, and
its `run` subdirectory at `/run/agentbox`.
`/var/lib/agentbox` and `/etc/agentbox` point at additional `state` and `config`
directories on that same volume. The rest of `/run`, including the readiness
marker, remains ephemeral.

At every boot, the entrypoint clears everything in `/run/agentbox` except a
regular `agent.env` file. It retains that file without changing its contents,
owner, or mode. AgentBox's existing SDK writes it with mode `0600` to carry
forwarded environment variables and named-account settings. Mounting the
directory lets the SDK continue replacing the file atomically. Sockets,
`relay.env`, staging files, and other transient contents are regenerated;
a directory or symlink named `agent.env` is removed rather than retained.

On an empty home, the entrypoint copies only missing skeleton files and records
completion. It does not overwrite existing dotfiles or recursively change
ownership of the workspace. Keep UID/GID 1000 when extending the image.

AgentBox installs the selected CLI when first needed. Claude's native installer
uses the persistent `~/.local` tree. npm global installs, including upstream
recipes that run as root, use `/home/vscode/.local/share/npm`; both that `bin`
directory and `~/.local/bin` are on the login and sudo PATH. System apt changes
belong in an extended image if they must survive Pod replacement.

An existing `/etc/agentbox/box.env` signals that initial AgentBox bootstrap has
completed. On a replacement Pod the entrypoint restarts `agentbox-ctl bootstrap`
as vscode, using the provision-time environment retained in the Pod template.
The VNC and Docker daemon flags are always off. This restores the control bridge
and configured services; it cannot restore a terminated agent process or tmux
session's memory.

## Extending the image

```dockerfile
FROM YOUR_REGISTRY/agentbox-k8s-runtime:0.1.0
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends make gcc \
    && rm -rf /var/lib/apt/lists/*
```

Keep the default root user, entrypoint, readiness marker and persistent paths.
Do not bake credentials into an image. Ordinary account credentials are
created/synchronized at runtime and retained in the user's PVC.

## Provenance

- Upstream source: https://github.com/madarco/agentbox
- Artifact: https://registry.npmjs.org/@madarco/agentbox/-/agentbox-0.34.0.tgz
- Integrity: `sha512-S+A/SaD2s5mAjMNUeLuqz9CwZ4XI2aEfE/Puzr8XeDmwidxHrPp8ESuQejnpnC3s14Lm+Tc/Hf/ASVPx1QsMXg==`
- Extracted files: `ctl.cjs`, git/gh/tool/open shims, activity hooks/extensions,
  and upstream setup/identity skill documents. VNC, browser and Docker helpers
  are not extracted.
- Upstream MIT notice: [LICENSE.agentbox](LICENSE.agentbox), copied into
  `/usr/local/share/licenses/agentbox/LICENSE`. This provider's GPL-3.0-only license
  is copied into `/usr/local/share/licenses/agentbox-provider-k8s/LICENSE`.

The image records the artifact metadata at
`/usr/local/share/agentbox/runtime-artifact.json`. When changing the AgentBox
version, update the artifact hash deliberately and re-run both integration and
real account/connector acceptance tests.
