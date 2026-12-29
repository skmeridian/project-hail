#!/usr/bin/env bash
set -euo pipefail

if [[ "${HAIL_THROWAWAY_MACHINE:-}" != "1" ]]; then
  echo "refusing: set HAIL_THROWAWAY_MACHINE=1 only inside a throwaway Linux machine" >&2
  exit 2
fi
if [[ "$(id -u)" == "0" ]] || ! command -v sudo >/dev/null; then
  echo "run this as an unprivileged user with passwordless sudo available" >&2
  exit 2
fi

agent_user=hail-agent
worker_user=hail-run-as-worker
node_path="$(command -v node)"
pnpm build
if id "$agent_user" >/dev/null 2>&1 || id "$worker_user" >/dev/null 2>&1 || \
  getent group hailwork >/dev/null || sudo test -e /etc/sudoers.d/hail-run-as-test; then
  echo "refusing: throwaway account or group already exists" >&2
  exit 2
fi
# Stage under /opt so the new accounts can traverse the path even when this
# checkout lives below the invoking user's private home directory. Not /tmp:
# the service has one of its own (PrivateTmp).
test_root="$(sudo mktemp -d /opt/hail-run-as-throwaway.XXXXXX)"
sudo chown "$(id -u):$(id -g)" "$test_root"
chmod 0755 "$test_root"
cp -R dist src test node_modules "$test_root/"
chmod -R a+rX "$test_root"
launcher_path="$test_root/dist/runners/process/runAsLauncher.js"
cleanup() {
  sudo systemctl stop hail-run-as-test@agent.service >/dev/null 2>&1 || true
  sudo pkill -KILL -u "$agent_user" >/dev/null 2>&1 || true
  sudo pkill -KILL -u "$worker_user" >/dev/null 2>&1 || true
  sudo rm -rf "$test_root"
  sudo rm -f /etc/systemd/system/hail-run-as-test@.service
  sudo rm -f /etc/systemd/system/hail-run-as-test@agent.service.d/run-as.conf
  sudo rm -f /etc/systemd/system/hail-run-as-test@agent.service.d/test.conf
  sudo rmdir /etc/systemd/system/hail-run-as-test@agent.service.d >/dev/null 2>&1 || true
  sudo systemctl daemon-reload >/dev/null 2>&1 || true
  sudo rm -f /etc/sudoers.d/hail-run-as-test
  sudo userdel --remove "$agent_user" >/dev/null 2>&1 || true
  sudo userdel --remove "$worker_user" >/dev/null 2>&1 || true
  sudo groupdel hailwork >/dev/null 2>&1 || true
}
trap cleanup EXIT
sudo groupadd --system hailwork
sudo useradd --create-home --shell /bin/bash --gid hailwork "$worker_user"
sudo useradd --create-home --shell /usr/sbin/nologin --groups hailwork "$agent_user"
sudo install -d -m 0755 /etc/sudoers.d
printf '%s ALL=(%s) NOPASSWD: %s %s\n' "$worker_user" "$agent_user" "$node_path" "$launcher_path" | sudo tee /etc/sudoers.d/hail-run-as-test >/dev/null
sudo chmod 0440 /etc/sudoers.d/hail-run-as-test
sudo visudo -cf /etc/sudoers.d/hail-run-as-test
test_log="$test_root/test.tap"
if ! (cd "$test_root" && timeout 240 sudo -u "$worker_user" -- env HOME="/home/$worker_user" \
  HAIL_TEST_RUN_AS="$agent_user" "$node_path" --import tsx --test --test-timeout=60000 \
  --test-force-exit --test-reporter=tap "$test_root/test/runners/process/runAs.integration.test.ts") >"$test_log" 2>&1; then
  cat "$test_log" >&2
  exit 1
fi
cat "$test_log"
if ! grep -Eq '^# pass [1-9][0-9]*$' "$test_log" || ! grep -Eq '^# skipped 0$' "$test_log"; then
  echo "throwaway run-as integration test was skipped or did not pass" >&2
  exit 1
fi

system_state=""
if command -v systemctl >/dev/null; then
  system_state="$(systemctl is-system-running 2>/dev/null || true)"
fi
if [[ "$system_state" != "running" && "$system_state" != "degraded" && "$system_state" != "starting" ]]; then
  echo "systemd integration: skipped (systemd is not running)"
else
  unit_dir=/etc/systemd/system/hail-run-as-test@agent.service.d
  sudo install -d -m 0755 "$unit_dir"
  sudo install -m 0644 deploy/systemd/hail-worker@.service /etc/systemd/system/hail-run-as-test@.service
  sudo install -m 0644 deploy/systemd/hail-worker-run-as.conf "$unit_dir/run-as.conf"
  printf 'HAIL_TEST_RUN_AS=%s\nHOME=/home/%s\n' "$agent_user" "$worker_user" >"$test_root/worker.env"
  # Drop-ins are read in the order of their names: this one comes after run-as.conf.
  sudo tee "$unit_dir/test.conf" >/dev/null <<EOF
[Service]
Type=oneshot
Restart=no
User=$worker_user
Group=hailwork
WorkingDirectory=$test_root
EnvironmentFile=
EnvironmentFile=$test_root/worker.env
ExecStart=
ExecStart=$node_path --import tsx --test --test-reporter=tap $test_root/test/runners/process/runAs.integration.test.ts
ReadWritePaths=
ReadWritePaths=/home/$agent_user $test_root
EOF
  sudo systemctl daemon-reload
  if ! sudo systemctl start hail-run-as-test@agent.service; then
    sudo journalctl -u hail-run-as-test@agent.service --no-pager >&2
    exit 1
  fi
  sudo journalctl -u hail-run-as-test@agent.service --no-pager
  result="$(sudo systemctl show hail-run-as-test@agent.service --property=Result --value)"
  status="$(sudo systemctl show hail-run-as-test@agent.service --property=ExecMainStatus --value)"
  if [[ "$result" != "success" || "$status" != "0" ]]; then
    echo "systemd run_as integration failed: Result=$result ExecMainStatus=$status" >&2
    exit 1
  fi
fi
