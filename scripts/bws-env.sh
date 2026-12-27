#!/usr/bin/env bash
# Runs one command with values read on the host from Bitwarden Secrets Manager (BWS), so a deploy
# workflow is handed no token (argus#325; the pattern of deanjstone/agent-memory's memory-mcp#156, now in deanjstone/agent-memory).
#
#   bash scripts/bws-env.sh KEY[=VARIABLE] ... -- command [args...]
#   bash scripts/bws-env.sh --check KEY ...      # "KEY set" or "KEY not set", never a value
#
# KEY is a BWS key; VARIABLE is the name the command sees (default: KEY). The token comes from
# BWS_ACCESS_TOKEN, or the host's ~/.bws_token, and is not passed on to the command. A key held
# twice with one value counts as one: the host token reads both the `actions` key and its host copy.
#
# Fails closed: a key that is missing, empty or holds two different values, or a bws failure, exits 1
# before the command runs, naming the key and never a value. Under GitHub Actions each value is
# registered with ::add-mask:: first. Exit: the command's own status; 1 a value could not be read;
# 2 a malformed call.
set -euo pipefail

export PATH="${PATH}:${HOME:-/nonexistent}/.local/bin"

die() { echo "bws-env: $*" >&2; exit 1; }
usage() { echo "usage: $0 KEY[=VARIABLE] ... -- command [args...] | $0 --check KEY ..." >&2; exit 2; }

check=false
if [ "${1:-}" = "--check" ]; then
  check=true
  shift
fi

keys=()
variables=()
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  key="${1%%=*}"
  variable="${1#*=}"
  [[ "$variable" =~ ^[A-Z][A-Z0-9_]*$ ]] || usage
  [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || usage
  keys+=("$key")
  variables+=("$variable")
  shift
done
[ "${#keys[@]}" -gt 0 ] || usage
if [ "$check" = true ]; then
  [ "$#" -eq 0 ] || usage
else
  [ "$#" -ge 2 ] && [ "$1" = "--" ] || usage
  shift
fi

command -v bws > /dev/null 2>&1 || die "bws is not installed"
command -v jq > /dev/null 2>&1 || die "jq is not installed"

if [ -z "${BWS_ACCESS_TOKEN:-}" ]; then
  token_file="${HOME:-/nonexistent}/.bws_token"
  if [ -r "$token_file" ]; then
    # A dotenv file (BWS_ACCESS_TOKEN=..., with or without export): load it, never read it as a token.
    # shellcheck source=/dev/null
    BWS_ACCESS_TOKEN=$(. "$token_file" > /dev/null 2>&1 && printf '%s' "${BWS_ACCESS_TOKEN:-}") || BWS_ACCESS_TOKEN=""
  fi
fi
[ -n "${BWS_ACCESS_TOKEN:-}" ] || die "BWS_ACCESS_TOKEN is not set and ~/.bws_token has none"
export BWS_ACCESS_TOKEN

listing=$(bws secret list -o json 2> /dev/null) || die "could not read Secrets Manager (bws secret list failed)"
jq -e 'type == "array"' <<< "$listing" > /dev/null 2>&1 || die "bws did not return a JSON array of secrets"

# The distinct non-blank values of one key, as a JSON array.
values_of() { jq -c --arg k "$1" '[.[] | select(.key == $k) | .value // "" | select(test("\\S"))] | unique' <<< "$listing"; }

if [ "$check" = true ]; then
  missing=0
  for key in "${keys[@]}"; do
    if [ "$(values_of "$key" | jq length)" -eq 1 ]; then
      echo "$key set"
    else
      echo "$key not set"
      missing=1
    fi
  done
  exit "$missing"
fi

values=()
for key in "${keys[@]}"; do
  held=$(jq --arg k "$key" '[.[] | select(.key == $k)] | length' <<< "$listing")
  [ "$held" -ne 0 ] || die "no Secrets Manager secret named $key"
  found=$(values_of "$key")
  count=$(jq length <<< "$found")
  [ "$count" -ne 0 ] || die "the Secrets Manager key $key is empty"
  [ "$count" -eq 1 ] || die "the Secrets Manager key $key has more than one value"
  value=$(jq -r '.[0]' <<< "$found")
  [[ "$value" != *$'\n'* ]] || die "the Secrets Manager key $key spans more than one line"
  [ "${GITHUB_ACTIONS:-}" != true ] || echo "::add-mask::$value"
  values+=("$value")
done

# Exported in this shell, not passed as arguments, so no value shows in the process list.
unset BWS_ACCESS_TOKEN
for i in "${!keys[@]}"; do
  export "${variables[$i]}=${values[$i]}"
done
unset listing value values found
exec "$@"
