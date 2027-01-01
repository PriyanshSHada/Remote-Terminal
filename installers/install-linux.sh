#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
set -- "$script_dir"/RemoteTerminal-*-linux-amd64.deb
if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then
    echo "Place exactly one RemoteTerminal-*-linux-amd64.deb beside this script." >&2
    exit 1
fi

if [ "$(id -u)" -eq 0 ]; then
    echo "Run this script as your desktop user; it invokes sudo for package installation." >&2
    exit 1
fi

printf "Install Remote Terminal and start it minimized? It will enable login startup according to the agent's saved setting. [y/N] "
IFS= read -r answer
case "$answer" in
    [Yy]|[Yy][Ee][Ss]) ;;
    *) echo "Installation cancelled."; exit 1 ;;
esac

sudo apt-get install -y "$1"

launcher="/opt/Remote Terminal/run-linux.sh"
if [ ! -x "$launcher" ]; then
    echo "Installation completed, but the launcher is missing: $launcher" >&2
    exit 1
fi

if [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; then
    printf 'Installed. Start it in a desktop session with:\n  "%s" --start-minimized\n' "$launcher"
    exit 0
fi

state_home=${XDG_STATE_HOME:-"$HOME/.local/state"}
log_dir=$state_home/remote-terminal-agent
mkdir -p "$log_dir"
log_file=$log_dir/launcher.log
nohup "$launcher" --start-minimized >>"$log_file" 2>&1 </dev/null &
agent_pid=$!
sleep 2

if ! kill -0 "$agent_pid" 2>/dev/null; then
    echo "The agent did not stay running. Startup output:" >&2
    cat "$log_file" >&2
    exit 1
fi

printf 'Remote Terminal is running minimized (PID %s). Check the tray for its status; startup follows the saved setting.\nLogs: %s\n' "$agent_pid" "$log_file"
