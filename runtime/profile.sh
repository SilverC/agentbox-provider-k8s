# Loaded by login shells. The backend also provides an explicit PATH for exec.
if [ -r /etc/agentbox/box.env ]; then
  set -a
  . /etc/agentbox/box.env
  set +a
fi
export PATH="/home/vscode/.local/bin:/home/vscode/.local/share/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"
export NPM_CONFIG_PREFIX=/home/vscode/.local/share/npm
export BROWSER=${BROWSER:-/usr/local/bin/agentbox-open}
export LANG=${LANG:-C.UTF-8}
export LC_ALL=${LC_ALL:-C.UTF-8}
export COLORTERM=${COLORTERM:-truecolor}
export DISABLE_AUTOUPDATER=${DISABLE_AUTOUPDATER:-1}
