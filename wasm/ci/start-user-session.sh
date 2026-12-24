#!/usr/bin/env bash
# Starts the systemd user session of a GitHub runner, which wasm/scripts/memcap.sh needs for its memory limit.
# Fails when that does not work, so no job ever runs without the limit.
set -euo pipefail

sudo loginctl enable-linger "$USER" || true
sudo systemctl start "user@$(id -u).service" || true

export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
# systemd accepts a limit that it cannot set, so read back what the kernel enforces.
# shellcheck disable=SC2016 # expanded inside the limited scope
if ! MEMCAP=1G bash "$(dirname "$0")/../scripts/memcap.sh" \
    bash -c '[ "$(cat "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.max")" = 1073741824 ]'; then
    echo "::error::wasm/scripts/memcap.sh cannot limit memory here" >&2
    exit 1
fi

# For the later steps of the job.
echo "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" >> "$GITHUB_ENV"
echo "DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS" >> "$GITHUB_ENV"
