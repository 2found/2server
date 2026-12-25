# A VM stand-in for tests: systemd, sshd and Docker CE as scripts/bootstrap.sh
# installs them. BASE: debian:12, debian:13, ubuntu:22.04 or ubuntu:24.04.
# Run privileged; hosts.ts holds the run flags.
ARG BASE
FROM ${BASE}
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus openssh-server python3 sudo ca-certificates curl gnupg unattended-upgrades fail2ban python3-systemd jq openssl e2fsprogs xfsprogs util-linux iptables iproute2 rsync wireguard-tools >/dev/null \
 && . /etc/os-release && install -m 0755 -d /etc/apt/keyrings && curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc && chmod 0644 /etc/apt/keyrings/docker.asc \
 && printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' "$(dpkg --print-architecture)" "$ID" "$VERSION_CODENAME" > /etc/apt/sources.list.d/docker.list \
 && apt-get update -qq && apt-get install -y -qq --no-install-recommends docker-ce docker-ce-cli containerd.io docker-compose-plugin >/dev/null \
 && install -d /etc/docker && printf '{"live-restore":true,"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"3"}}\n' > /etc/docker/daemon.json \
 && systemctl enable ssh docker fail2ban >/dev/null 2>&1; mkdir -p /root/.ssh && chmod 700 /root/.ssh
# Without volumes Docker inside the container cannot use overlayfs.
VOLUME /var/lib/docker
VOLUME /var/lib/containerd
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
