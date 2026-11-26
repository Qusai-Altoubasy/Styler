#!/bin/bash
# First-boot script for the Lightsail server (Ubuntu 24.04), passed as the instance's
# user data by server.ts, which fills in the SSH key below. Runs once, as root.
#
# Never edit this after the server exists: a change to user data replaces the instance
# (the old one is kept, not deleted, but the static IP moves to an empty new one).
# Later changes to the server go through deploy/scripts/server/ and the deploy script.
set -euo pipefail
exec > >(tee -a /var/log/styler-init.log) 2>&1

# Only Qusai's key logs in (the firewall already limits port 22 to his IP).
SSH_PUBLIC_KEY='__SSH_PUBLIC_KEY__'
install -d -m 700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
touch /home/ubuntu/.ssh/authorized_keys
grep -qxF "$SSH_PUBLIC_KEY" /home/ubuntu/.ssh/authorized_keys ||
  echo "$SSH_PUBLIC_KEY" >>/home/ubuntu/.ssh/authorized_keys
chown ubuntu:ubuntu /home/ubuntu/.ssh/authorized_keys
chmod 600 /home/ubuntu/.ssh/authorized_keys
cat >/etc/ssh/sshd_config.d/60-styler.conf <<'SSHD'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
SSHD
# The ssh unit may be socket-activated and not running yet; the drop-in applies either way.
systemctl try-reload-or-restart ssh || true

# 1 GB of RAM: a swap file keeps a memory spike from killing PostgreSQL.
if [ ! -f /swapfile ]; then
  fallocate -l 1G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo '/swapfile none swap sw 0 0' >>/etc/fstab
fi

# The containers log to the journal (compose.prod.yaml), so their logs outlive each
# release. Kept on disk across reboots, at most 500 MB and 30 days.
install -d -m 755 /etc/systemd/journald.conf.d
cat >/etc/systemd/journald.conf.d/60-styler.conf <<'JOURNALD'
[Journal]
Storage=persistent
SystemMaxUse=500M
MaxRetentionSec=30day
JOURNALD
systemctl restart systemd-journald

# Docker Engine and the compose plugin, from Docker's own apt repository.
export DEBIAN_FRONTEND=noninteractive
# On first boot, Ubuntu's own apt jobs may hold the lock for a while.
apt_get() { apt-get -o DPkg::Lock::Timeout=600 "$@"; }
apt_get update
apt_get install -y ca-certificates curl
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
# shellcheck disable=SC1091  # present on every Ubuntu
. /etc/os-release
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
  >/etc/apt/sources.list.d/docker.list
apt_get update
apt_get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
usermod -aG docker ubuntu
systemctl enable --now docker

# The external network and database volume (see deploy/README.md). Compose never
# creates or deletes them.
docker network inspect styler-net >/dev/null 2>&1 || docker network create styler-net
docker volume inspect styler-db-data >/dev/null 2>&1 || docker volume create styler-db-data

# The deploy script copies the compose file, Caddyfile and server scripts here.
install -d -m 750 -o ubuntu -g ubuntu /opt/styler /opt/styler/backups

echo "styler-init: done"
