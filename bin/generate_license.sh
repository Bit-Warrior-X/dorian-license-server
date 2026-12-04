#!/usr/bin/env bash
# generate_license.sh — obtain machine_id (or accept one), create a per-id folder, generate RSA keys, run mklicense.
#
# Required: --license_type trial|l4|l7|unified
# If --machine_id is omitted, also required: --ip --user --ssh_port and --pass and/or --key_file
#   (--key_file is a private key file for ssh -i; when both are given the key is tried first)
#
# Optional:
#   --feature N   override the feature bitmask. Default by license_type:
#                   trial   = 7
#                   l4      = 1
#                   l7      = 2
#                   unified = 3
#   --duration N  override the duration in days. Default by license_type:
#                   trial   = 30
#                   l4/l7/unified = 365
#
# Output layout: <this_dir>/licenses/<machine_id>/<UTC_timestamp>/
#   secrets/server_private_key.pem, secrets/server_public_key.pem, license.lic, info.txt
#
# Requires: built get_remote_machine_id.sh deps, gen_server_keys.sh, mklicense (see mklicense.c header).
# Writes info.txt in the timestamp folder (SSH password is never stored there).
#
# Terminal: exactly one line — "success: <absolute path to license.lic>" or "error: <message>".

set -euo pipefail

fail() {
  local msg="$*"
  msg="${msg//$'\n'/ }"
  msg="${msg//$'\r'/}"
  msg="${msg//  / }"
  echo "error: ${msg}"
  exit 1
}

BIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GET_REMOTE="${BIN_DIR}/get_remote_machine_id.sh"
GEN_KEYS="${BIN_DIR}/gen_server_keys.sh"
MKLICENSE="${BIN_DIR}/mklicense"
LICENSE_ROOT="${BIN_DIR}/licenses"

IP=""
USER=""
PASS=""
KEY_FILE=""
SSH_PORT=""
LICENSE_TYPE=""
FEATURE=""
DURATION=""
MACHINE_ID_ARG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ip) IP="${2:-}"; shift 2 ;;
    --user) USER="${2:-}"; shift 2 ;;
    --pass) PASS="${2:-}"; shift 2 ;;
    --key_file) KEY_FILE="${2:-}"; shift 2 ;;
    --ssh_port) SSH_PORT="${2:-}"; shift 2 ;;
    --license_type) LICENSE_TYPE="${2:-}"; shift 2 ;;
    --feature) FEATURE="${2:-}"; shift 2 ;;
    --duration) DURATION="${2:-}"; shift 2 ;;
    --machine_id) MACHINE_ID_ARG="${2:-}"; shift 2 ;;
    -h|--help) fail "invalid arguments (see script header for flags)" ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

[[ -n "$LICENSE_TYPE" ]] || fail "--license_type is required (trial, l4, l7, or unified)"

LICENSE_TYPE="${LICENSE_TYPE,,}"
case "$LICENSE_TYPE" in
  trial|l4|l7|unified) ;;
  *) fail "--license_type must be one of: trial, l4, l7, unified" ;;
esac

# Per-type defaults (only used when the caller did not explicitly pass --feature / --duration).
case "$LICENSE_TYPE" in
  trial)   DEFAULT_FEATURE=7; DEFAULT_DURATION=30 ;;
  l4)      DEFAULT_FEATURE=1; DEFAULT_DURATION=365 ;;
  l7)      DEFAULT_FEATURE=2; DEFAULT_DURATION=365 ;;
  unified) DEFAULT_FEATURE=3; DEFAULT_DURATION=365 ;;
esac

if [[ -n "$FEATURE" ]]; then
  [[ "$FEATURE" =~ ^[0-9]+$ ]] || fail "--feature must be a non-negative integer"
else
  FEATURE="$DEFAULT_FEATURE"
fi

if [[ -n "$DURATION" ]]; then
  [[ "$DURATION" =~ ^[0-9]+$ ]] || fail "--duration must be a non-negative integer (days)"
else
  DURATION="$DEFAULT_DURATION"
fi

FETCHED_REMOTE=0
if [[ -n "$MACHINE_ID_ARG" ]]; then
  MACHINE_ID="$MACHINE_ID_ARG"
else
  FETCHED_REMOTE=1
  [[ -n "$IP" && -n "$USER" && -n "$SSH_PORT" ]] || fail "without --machine_id, --ip, --user, and --ssh_port are required"
  [[ "$IP" != -* && "$IP" =~ ^[A-Za-z0-9.:-]+$ ]] || fail "invalid --ip value"
  [[ "$USER" != -* && "$USER" =~ ^[A-Za-z_][A-Za-z0-9_.-]{0,31}$ ]] || fail "invalid --user value"
  [[ "$SSH_PORT" =~ ^[0-9]{1,5}$ ]] || fail "invalid --ssh_port value"
  [[ -n "$PASS" || -n "$KEY_FILE" ]] || fail "without --machine_id, --pass or --key_file is required"
  [[ -z "$KEY_FILE" || -f "$KEY_FILE" ]] || fail "SSH key file not found: ${KEY_FILE}"
  [[ -x "$GET_REMOTE" || -f "$GET_REMOTE" ]] || fail "missing get_remote script: ${GET_REMOTE}"
  remote_err_file="$(mktemp)"
  set +e
  remote_out=$(SSH_KEY_FILE="$KEY_FILE" "$GET_REMOTE" "$IP" "$USER" "$PASS" "$SSH_PORT" 2>"$remote_err_file")
  remote_rc=$?
  set -e
  remote_err="$(tr '\n\r' '  ' <"$remote_err_file" | sed 's/  */ /g; s/^[[:space:]]*//; s/[[:space:]]*$//')"
  rm -f "$remote_err_file"
  if [[ "$remote_rc" -ne 0 ]]; then
    detail="${remote_err:-SSH or machine_id probe failed}"
    detail="${detail#error: }"
    fail "could not obtain machine id from ${USER}@${IP}:${SSH_PORT}: ${detail}. Verify SSH access or try a different server"
  fi
  MACHINE_ID="$(printf '%s' "$remote_out" | sed -n 's/^machine_id:[[:space:]]*//p' | tail -n1 | tr -d '\r\n[:space:]')"
  [[ -n "$MACHINE_ID" ]] || fail "empty machine id from ${USER}@${IP}:${SSH_PORT}. The host may be unreachable or incompatible — try another server"
fi

MACHINE_ID="$(printf '%s' "$MACHINE_ID" | tr -d '\r\n[:space:]')"
[[ -n "$MACHINE_ID" ]] || fail "empty machine id"
[[ "$MACHINE_ID" != *"/"* && "$MACHINE_ID" != *".."* ]] || fail "machine_id must not contain '/' or '..'"

[[ -f "$MKLICENSE" ]] || fail "missing mklicense binary: ${MKLICENSE}"

MACHINE_DIR="${LICENSE_ROOT}/${MACHINE_ID}"
RUN_STAMP="$(date -u +"%Y-%m-%dT%H%M%SZ")_$$"
WORK_DIR="${MACHINE_DIR}/${RUN_STAMP}"
mkdir -p "$WORK_DIR" || fail "could not create directory: ${WORK_DIR}"

( cd "$WORK_DIR" && "$GEN_KEYS" >/dev/null 2>&1 ) || fail "failed to generate server private/public keys: ${GEN_KEYS}"

PRIV_KEY="${WORK_DIR}/secrets/server_private_key.pem"
PUB_KEY="${WORK_DIR}/secrets/server_public_key.pem"
LICENSE_FILE="${WORK_DIR}/license.lic"

[[ -f "$PRIV_KEY" ]] || fail "private key not created: ${PRIV_KEY}"

"$MKLICENSE" \
  --key "$PRIV_KEY" \
  --out "$LICENSE_FILE" \
  --machine-id "$MACHINE_ID" \
  --duration "$DURATION" \
  --feature "$FEATURE" \
  --license-type "$LICENSE_TYPE" >/dev/null 2>&1 || fail "failed to generate license: ${MKLICENSE}"

INFO_FILE="${WORK_DIR}/info.txt"
GENERATED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
{
  echo "generated_at_utc=${GENERATED_AT}"
  echo "machine_id=${MACHINE_ID}"
  echo "timestamp_folder=${RUN_STAMP}"
  echo "machine_id_directory=${MACHINE_DIR}"
  echo "generation_directory=${WORK_DIR}"
  if [[ "$FETCHED_REMOTE" -eq 1 ]]; then
    echo "machine_id_source=remote (get_remote_machine_id.sh)"
    echo "ssh_ip=${IP}"
    echo "ssh_user=${USER}"
    echo "ssh_port=${SSH_PORT}"
    echo "ssh_auth=$([[ -n "$KEY_FILE" ]] && echo key || echo password)"
    echo "ssh_password_stored=no (not written to this file)"
  else
    echo "machine_id_source=explicit (--machine_id)"
  fi
  echo "license_type=${LICENSE_TYPE}"
  echo "feature=${FEATURE}"
  echo "duration_days=${DURATION}"
  echo "private_key_path=${PRIV_KEY}"
  echo "public_key_path=${PUB_KEY}"
  echo "license_file_path=${LICENSE_FILE}"
  echo "info_file_path=${INFO_FILE}"
} >"$INFO_FILE" || fail "could not write info.txt: ${INFO_FILE}"

echo "success: ${LICENSE_FILE}"
