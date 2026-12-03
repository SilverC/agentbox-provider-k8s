# Build from the repository root:
# docker build -f runtime/Dockerfile -t agentbox-k8s-runtime:0.1.0 .
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS agentbox-artifacts
WORKDIR /build
COPY runtime/fetch-runtime.mjs ./fetch-runtime.mjs
RUN node ./fetch-runtime.mjs /out

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

LABEL org.opencontainers.image.title="AgentBox Kubernetes runtime" \
      org.opencontainers.image.source="https://github.com/SilverC/agentbox-provider-k8s" \
      org.opencontainers.image.licenses="GPL-3.0-only AND MIT" \
      io.agentbox.cli.version="0.34.0"

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       bash bash-completion bubblewrap ca-certificates curl findutils git git-lfs \
       openssh-client procps python3 python3-venv ripgrep rsync sudo tar tini tmux \
    && rm -rf /var/lib/apt/lists/* \
    && groupmod --new-name vscode node \
    && usermod --login vscode --home /home/vscode --move-home --shell /bin/bash node \
    && install -d -m 0755 -o vscode -g vscode /home/vscode /workspace \
       /run/agentbox /var/log/agentbox \
    && install -d -m 0755 /etc/agentbox /etc/claude-code \
       /usr/local/share/agentbox /usr/local/share/agentbox-k8s/home \
       /usr/local/share/licenses/agentbox /usr/local/share/licenses/agentbox-provider-k8s \
    && printf '%s\n' \
       'vscode ALL=(ALL) NOPASSWD: ALL' \
       'Defaults env_keep += "NPM_CONFIG_PREFIX"' \
       'Defaults secure_path="/home/vscode/.local/bin:/home/vscode/.local/share/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"' \
       > /etc/sudoers.d/90-agentbox-vscode \
    && chmod 0440 /etc/sudoers.d/90-agentbox-vscode \
    && visudo -cf /etc/sudoers.d/90-agentbox-vscode \
    && /usr/bin/git config --system --add safe.directory /workspace \
    && /usr/bin/git lfs install --system --skip-repo

COPY --from=agentbox-artifacts /out/ /
COPY runtime/entrypoint.sh /usr/local/bin/agentbox-k8s-entrypoint
COPY runtime/profile.sh /etc/profile.d/agentbox.sh
COPY runtime/home/ /usr/local/share/agentbox-k8s/home/
COPY runtime/tmux.conf /etc/tmux.conf
COPY runtime/system-CLAUDE.md /etc/claude-code/CLAUDE.md
COPY runtime/LICENSE.agentbox /usr/local/share/licenses/agentbox/LICENSE
COPY LICENSE /usr/local/share/licenses/agentbox-provider-k8s/LICENSE

RUN chmod 0755 /usr/local/bin/agentbox-k8s-entrypoint \
    && chmod 0644 /etc/profile.d/agentbox.sh \
    && ln -s /usr/local/bin/agentbox-open /usr/local/bin/xdg-open

# npm-based agent recipes run as root upstream. Their binaries must land on the
# persistent home, not in the disposable image layer. Keep this separate from
# ~/.local/bin: Claude's npm fallback creates a link there after installation.
ENV NPM_CONFIG_PREFIX=/home/vscode/.local/share/npm \
    PATH=/home/vscode/.local/bin:/home/vscode/.local/share/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    BROWSER=/usr/local/bin/agentbox-open \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    COLORTERM=truecolor \
    DISABLE_AUTOUPDATER=1 \
    AGENTBOX_LAUNCH_DOCKERD=0 \
    AGENTBOX_VNC_ENABLED=0

# kubectl exec has no --user flag. The backend uses this root container identity
# only to enter the requested user with sudo; ordinary commands run as vscode.
USER root
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/agentbox-k8s-entrypoint"]
CMD ["sleep", "infinity"]
