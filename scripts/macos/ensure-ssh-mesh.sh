#!/bin/sh
set -eu

SSH_DIR="${HOME}/.ssh"
KEY_PATH="${SSH_DIR}/nomsod_mesh_ed25519"
SSH_PORT="${NOMSOD_SSH_PORT:-22}"

mkdir -p "$SSH_DIR"
chmod 700 "$SSH_DIR"

if [ ! -f "$KEY_PATH" ] || [ ! -f "${KEY_PATH}.pub" ]; then
  if command -v ssh-keygen >/dev/null 2>&1; then
    HOST_LABEL=$(hostname -s 2>/dev/null || echo "mac")
    if [ -f "$KEY_PATH" ] && [ ! -f "${KEY_PATH}.pub" ]; then
      # Derive .pub from existing private key without risking an interactive overwrite prompt
      DERIVED_PUB=$(ssh-keygen -y -f "$KEY_PATH" 2>/dev/null || true)
      if [ -n "$DERIVED_PUB" ]; then
        printf '%s nomsod-mesh:%s\n' "$DERIVED_PUB" "$HOST_LABEL" > "${KEY_PATH}.pub"
        chmod 644 "${KEY_PATH}.pub"
        echo "SSH Mesh: derived missing public key ${KEY_PATH}.pub"
      else
        echo "SSH Mesh WARN: failed to derive public key from ${KEY_PATH}." >&2
      fi
    else
      ssh-keygen -t ed25519 -N "" -C "nomsod-mesh:${HOST_LABEL}" -f "$KEY_PATH" -q
      chmod 600 "$KEY_PATH"
      chmod 644 "${KEY_PATH}.pub"
      echo "SSH Mesh: generated keypair ${KEY_PATH}"
    fi
  else
    echo "SSH Mesh WARN: ssh-keygen not found." >&2
  fi
fi

if [ -f "${SSH_DIR}/authorized_keys" ]; then
  chmod 600 "${SSH_DIR}/authorized_keys" 2>/dev/null || true
fi

if /usr/bin/nc -z -w 1 127.0.0.1 "$SSH_PORT" >/dev/null 2>&1; then
  echo "SSH Mesh: ready (Remote Login listening on port ${SSH_PORT})."
  exit 0
fi

if [ "$(id -u)" -eq 0 ]; then
  if /usr/sbin/systemsetup -setremotelogin on >/dev/null 2>&1; then
    echo "SSH Mesh: enabled macOS Remote Login."
    exit 0
  fi
fi

echo "SSH Mesh NOTE: macOS Remote Login (port ${SSH_PORT}) is not listening yet. Enable it once in System Settings > General > Sharing > Remote Login."
exit 0
