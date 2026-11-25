#!/bin/sh
# OpenSSH refuses to start when the current uid has no passwd entry
# ("No user exists for uid 501") — and the container runs as the host uid,
# which the image doesn't know. nss_wrapper fakes the entry for these tools
# only, without making /etc/passwd writable. Installed as ssh, scp, sftp,
# ssh-keygen and ssh-add in /usr/local/bin, ahead of /usr/bin on PATH.
if ! getent passwd "$(id -u)" >/dev/null 2>&1; then
  passwd_file="/tmp/nss-passwd-$(id -u)"
  if [ ! -f "$passwd_file" ]; then
    tmp="$passwd_file.$$"
    { cat /etc/passwd; echo "agent:x:$(id -u):$(id -g)::${HOME:-/home/node}:/bin/bash"; } > "$tmp"
    mv -f "$tmp" "$passwd_file"
  fi
  export LD_PRELOAD=libnss_wrapper.so NSS_WRAPPER_PASSWD="$passwd_file" NSS_WRAPPER_GROUP=/etc/group
fi
exec "/usr/bin/$(basename "$0")" "$@"
