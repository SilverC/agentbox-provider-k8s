#!/usr/bin/env bash
set -euo pipefail

if [[ "$(id -u)" != 0 ]]; then
  echo 'agentbox-k8s-entrypoint must start as root to initialize mounted storage.' >&2
  exit 1
fi

data=/var/lib/agentbox-data
box_home=/home/vscode
defaults=/usr/local/share/agentbox-k8s/home
rm -f /run/agentbox-k8s-ready

# The Pod's initContainer creates the subPath roots before this container
# starts. These mkdir calls also permit a plain `docker run` smoke test.
install -d -m 0755 -o vscode -g vscode "$box_home" /workspace /run/agentbox /var/log/agentbox
mkdir -p "$data"
for directory in "$box_home/.local" "$box_home/.local/bin" "$box_home/.local/share" \
                 "$box_home/.local/share/npm" "$box_home/.cache" "$data/state" "$data/config"; do
  if [[ ! -e "$directory" ]]; then
    install -d -m 0755 -o vscode -g vscode "$directory"
  fi
done

# /run/agentbox is a PVC subPath directory, so the SDK can atomically replace
# agent.env in place. Preserve only that regular file, including its owner and
# mode; sockets, relay.env, temporary files and subdirectories are regenerated.
# find does not follow symlinks, including a stale symlink named agent.env.
find /run/agentbox -mindepth 1 -maxdepth 1 \
  ! \( -name agent.env -type f \) -exec rm -rf -- {} +

# Never replace a user's dotfiles or recursively chown their home/workspace.
# The marker records completion, so later boots do not re-seed an existing home.
if [[ ! -e "$box_home/.agentbox-k8s-home-initialized" ]]; then
  sudo -n -u vscode -H -- cp -R -n "$defaults/." "$box_home/"
  sudo -n -u vscode -H -- touch "$box_home/.agentbox-k8s-home-initialized"
fi

# Keep supervisor state and generated box.env across Pod recreation as well.
# A stopped Pod still loses all processes; its runtime files were cleared above.
for pair in "state:/var/lib/agentbox" "config:/etc/agentbox"; do
  subdir=${pair%%:*}
  target=${pair#*:}
  if [[ ! -L "$target" ]]; then
    if [[ -d "$target" ]]; then
      cp -R -n "$target/." "$data/$subdir/"
      rm -rf "$target"
    fi
    ln -s "$data/$subdir" "$target"
  fi
done

# Kubernetes may recreate a Pod without a provider.start call. Once the host
# has bootstrapped this box, re-create the supervisor on every later boot. The
# Pod specification retains its provision-time relay/bridge env; sudo -E keeps
# that environment while the login shell loads the persisted identity file.
if [[ -s /etc/agentbox/box.env ]]; then
  sudo -n -E -u vscode -H -- bash -lc \
    'export AGENTBOX_LAUNCH_DOCKERD=0 AGENTBOX_VNC_ENABLED=0; exec /usr/local/bin/agentbox-ctl bootstrap'
fi

touch /run/agentbox-k8s-ready
if [[ "$#" == 0 ]]; then set -- sleep infinity; fi
exec sudo -n -u vscode -H -- "$@"
