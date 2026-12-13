#!/bin/sh
# Restrict outbound egress from the isolated Nomsod Mini Docker bridge (`br-nomsod-mini`).
# Pure POSIX sh (no bashisms) for Synology DSM / Linux iptables hosts.
set -eu

CHAIN="NOMSOD_MINI_EGRESS"
BRIDGE="br-nomsod-mini"
ACTION=""
DNS_SERVERS=""
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: egress-firewall.sh <--apply | --remove | --status> [--dry-run] [--bridge <iface>] [--allow-dns <ip>]...

Options:
  --apply            Install/replace NOMSOD_MINI_EGRESS chain and jump from DOCKER-USER
  --remove           Remove DOCKER-USER jump and delete NOMSOD_MINI_EGRESS chain
  --status           Display current DOCKER-USER hook and NOMSOD_MINI_EGRESS rules
  --dry-run          Print iptables commands without executing them
  --bridge <iface>   Docker bridge interface name (default: br-nomsod-mini)
  --allow-dns <ip>   Restrict DNS egress (UDP/TCP 53) to specific IPv4 resolver(s); repeatable
  -h, --help         Show this help text
EOF
}

is_valid_iface() {
  case "$1" in
    ''|*[!A-Za-z0-9._-]*) return 1 ;;
    *) return 0 ;;
  esac
}

is_valid_ipv4() {
  case "$1" in
    ''|*[!0-9.]*) return 1 ;;
  esac
  OLD_IFS="$IFS"
  IFS='.'
  set -- $1
  IFS="$OLD_IFS"
  [ $# -eq 4 ] || return 1
  for OCTET in "$@"; do
    case "$OCTET" in
      ''|*[!0-9]*) return 1 ;;
    esac
    [ "$OCTET" -ge 0 ] && [ "$OCTET" -le 255 ] || return 1
  done
  return 0
}

run_ipt() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'iptables'
    for ARG in "$@"; do
      printf ' %s' "$ARG"
    done
    printf '\n'
  else
    iptables "$@"
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --apply)
      ACTION="apply"
      shift
      ;;
    --remove)
      ACTION="remove"
      shift
      ;;
    --status)
      ACTION="status"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --bridge)
      [ $# -ge 2 ] || { echo "Error: --bridge requires an interface name" >&2; exit 2; }
      is_valid_iface "$2" || { echo "Error: invalid bridge name: $2" >&2; exit 2; }
      BRIDGE="$2"
      shift 2
      ;;
    --allow-dns)
      [ $# -ge 2 ] || { echo "Error: --allow-dns requires an IPv4 address" >&2; exit 2; }
      is_valid_ipv4 "$2" || { echo "Error: invalid IPv4 address: $2" >&2; exit 2; }
      if [ -z "$DNS_SERVERS" ]; then
        DNS_SERVERS="$2"
      else
        DNS_SERVERS="$DNS_SERVERS $2"
      fi
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$ACTION" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    ACTION="apply"
  else
    echo "Error: specify one of --apply, --remove, or --status" >&2
    usage >&2
    exit 2
  fi
fi

if [ "$DRY_RUN" -eq 0 ]; then
  command -v iptables >/dev/null 2>&1 || { echo "Error: iptables not found" >&2; exit 1; }
  if [ "$(id -u)" -ne 0 ]; then
    echo "Error: must run as root (or pass --dry-run to preview rules)" >&2
    exit 1
  fi
fi

apply_rules() {
  if [ "$DRY_RUN" -eq 1 ]; then
    run_ipt -N "$CHAIN"
    run_ipt -F "$CHAIN"
  else
    iptables -N "$CHAIN" 2>/dev/null || iptables -F "$CHAIN"
  fi

  # 1. Keep established return flows and intra-bridge (nomsod-mini <-> cloudflared) traffic alive.
  run_ipt -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  run_ipt -A "$CHAIN" -i "$BRIDGE" -o "$BRIDGE" -j RETURN

  # 2. Permit outbound DNS before private-range blocks only for explicitly listed resolvers.
  if [ -n "$DNS_SERVERS" ]; then
    for DNS_IP in $DNS_SERVERS; do
      run_ipt -A "$CHAIN" -d "$DNS_IP" -p udp --dport 53 -j RETURN
      run_ipt -A "$CHAIN" -d "$DNS_IP" -p tcp --dport 53 -j RETURN
    done
  fi

  # 3. Drop private LAN, Tailscale CGNAT, loopback, link-local/metadata, multicast, and reserved ranges.
  for CIDR in 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4 240.0.0.0/4; do
    run_ipt -A "$CHAIN" -d "$CIDR" -j DROP
  done

  # 4. If no specific resolvers were pinned, allow public UDP/TCP 53 only (private CIDRs already dropped).
  if [ -z "$DNS_SERVERS" ]; then
    run_ipt -A "$CHAIN" -p udp --dport 53 -j RETURN
    run_ipt -A "$CHAIN" -p tcp --dport 53 -j RETURN
  fi

  # 5. Allow outbound HTTPS (443) and Cloudflare Tunnel edge transports (UDP/TCP 7844).
  run_ipt -A "$CHAIN" -p tcp --dport 443 -j RETURN
  run_ipt -A "$CHAIN" -p udp --dport 7844 -j RETURN
  run_ipt -A "$CHAIN" -p tcp --dport 7844 -j RETURN

  # 6. Fail closed on everything else.
  run_ipt -A "$CHAIN" -j DROP

  if [ "$DRY_RUN" -eq 1 ]; then
    run_ipt -I DOCKER-USER 1 -i "$BRIDGE" -j "$CHAIN"
  else
    if ! iptables -C DOCKER-USER -i "$BRIDGE" -j "$CHAIN" 2>/dev/null; then
      iptables -I DOCKER-USER 1 -i "$BRIDGE" -j "$CHAIN"
    fi
  fi
}

remove_rules() {
  if [ "$DRY_RUN" -eq 1 ]; then
    run_ipt -D DOCKER-USER -i "$BRIDGE" -j "$CHAIN"
    run_ipt -F "$CHAIN"
    run_ipt -X "$CHAIN"
  else
    while iptables -C DOCKER-USER -i "$BRIDGE" -j "$CHAIN" 2>/dev/null; do
      iptables -D DOCKER-USER -i "$BRIDGE" -j "$CHAIN"
    done
    if iptables -L "$CHAIN" -n >/dev/null 2>&1; then
      iptables -F "$CHAIN"
      iptables -X "$CHAIN"
    fi
  fi
}

show_status() {
  run_ipt -L DOCKER-USER -n -v --line-numbers
  if [ "$DRY_RUN" -eq 1 ]; then
    run_ipt -L "$CHAIN" -n -v --line-numbers
  elif iptables -L "$CHAIN" -n >/dev/null 2>&1; then
    iptables -L "$CHAIN" -n -v --line-numbers
  else
    echo "Chain $CHAIN is not installed."
  fi
}

case "$ACTION" in
  apply) apply_rules ;;
  remove) remove_rules ;;
  status) show_status ;;
esac
