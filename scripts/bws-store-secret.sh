#!/usr/bin/env bash
# Store one secret in Bitwarden Secrets Manager (BWS) from a hidden prompt, so the value is
# never pasted into a chat, a `!` command or a command line you type (argus#21).
#
#   BWS_SECRET_KEY=<key> BWS_PROJECT_ID=<id>      bash scripts/bws-store-secret.sh
#   BWS_SECRET_KEY=<key> BWS_SIBLING_KEY=<other>  bash scripts/bws-store-secret.sh [--dry-run]
#
# Environment (nothing is hardcoded):
#   BWS_SECRET_KEY    required: the key to store under.
#   BWS_PROJECT_ID    the project to create it in, or
#   BWS_SIBLING_KEY   an existing key whose project to use. One of the two is required;
#                     BWS_PROJECT_ID wins when both are set.
#   SECRET_NOTE       optional note.
#   SECRET_EXPIRES    optional YYYY-MM-DD. When set, the note ends "Expires <date>". With
#                     SECRET_PREFIX=github_pat_ it defaults to 12 months out (the standing
#                     rule for GitHub fine-grained tokens).
#   SECRET_PREFIX     optional: warn when the pasted value does not start with it.
#   BWS_TOKEN_FILE    file that sets BWS_ACCESS_TOKEN (default ~/.bws_token). A
#                     BWS_ACCESS_TOKEN already in the environment is used as it is.
#   BWS_ORGANIZATION_ID  optional: the organization; default is the one `bws secret list` reports.
#   BWS_SDK_PYTHON    optional: the Python that has bitwarden-sdk (default python3). The pinned
#                     install is in docs/runbooks/bws-store-secret.md.
#
# The write goes through the Bitwarden Python SDK (scripts/bws-store-secret-sdk.py), not through
# `bws secret create|edit`: `bws` takes the value as a positional argument, which shows in the
# process list. The value travels only on the helper's stdin; `bws` is called for listing only.
#
# Creates the secret, or replaces its value when the key already exists in that project; an
# existing note is kept unless SECRET_NOTE or an expiry is given. Prints lengths and the key,
# never the value. `--dry-run` says what it would do and changes nothing (it reads the secret
# list, never prompts, never calls the SDK).
#
# Exit: 0 stored (or dry run), 1 failed or nothing pasted, 2 a malformed call.
set -euo pipefail

usage="usage: $0 [--dry-run]   (set BWS_SECRET_KEY and BWS_PROJECT_ID or BWS_SIBLING_KEY; see the header)"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sdk_helper="$script_dir/bws-store-secret-sdk.py"
python_bin="${BWS_SDK_PYTHON:-python3}"

dry_run=false
case "$#:${1:-}" in
  0:) ;;
  1:--dry-run) dry_run=true ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac

if [ -z "${BWS_SECRET_KEY:-}" ]; then
  echo "bws-store-secret: BWS_SECRET_KEY is required. $usage" >&2
  exit 2
fi
if [ -z "${BWS_PROJECT_ID:-}" ] && [ -z "${BWS_SIBLING_KEY:-}" ]; then
  echo "bws-store-secret: BWS_PROJECT_ID or BWS_SIBLING_KEY is required. $usage" >&2
  exit 2
fi

key="$BWS_SECRET_KEY"
prefix="${SECRET_PREFIX:-}"
expires="${SECRET_EXPIRES:-}"

if [ -n "$expires" ] && ! [[ "$expires" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
  echo "bws-store-secret: SECRET_EXPIRES must be YYYY-MM-DD" >&2
  exit 2
fi

command -v bws > /dev/null || { echo "bws-store-secret: bws is not on PATH" >&2; exit 1; }
command -v jq > /dev/null || { echo "bws-store-secret: jq is not on PATH" >&2; exit 1; }

if [ -z "${BWS_ACCESS_TOKEN:-}" ]; then
  token_file="${BWS_TOKEN_FILE:-${HOME:-/nonexistent}/.bws_token}"
  if [ ! -r "$token_file" ]; then
    echo "bws-store-secret: cannot read the Secrets Manager token file $token_file" >&2
    exit 1
  fi
  # shellcheck source=/dev/null
  . "$token_file"
fi
export BWS_ACCESS_TOKEN

# A GitHub fine-grained token expires in 12 months, by the owner's standing rule.
if [ -z "$expires" ] && [ "$prefix" = "github_pat_" ]; then
  expires="$(date -d "+12 months" +%F)"
fi

note="${SECRET_NOTE:-}"
if [ -n "$expires" ]; then
  note="${note:+$note }Expires $expires"
fi

listing="$(bws secret list -o json)"

project="${BWS_PROJECT_ID:-}"
if [ -z "$project" ]; then
  project="$(jq -r --arg k "$BWS_SIBLING_KEY" '[.[] | select(.key == $k)][0].projectId // empty' <<< "$listing")"
  if [ -z "$project" ]; then
    echo "bws-store-secret: could not find the project of $BWS_SIBLING_KEY" >&2
    exit 1
  fi
fi
echo "Project: $project"

organization="${BWS_ORGANIZATION_ID:-$(jq -r '[.[] | .organizationId // empty][0] // empty' <<< "$listing")}"

existing_id="$(jq -r --arg k "$key" --arg p "$project" '[.[] | select(.key == $k and .projectId == $p)][0].id // empty' <<< "$listing")"
existing_note="$(jq -r --arg k "$key" --arg p "$project" '[.[] | select(.key == $k and .projectId == $p)][0].note // empty' <<< "$listing")"
unset listing

if [ "$dry_run" = true ]; then
  if [ -n "$existing_id" ]; then
    echo "dry-run: would replace the value of $key ($existing_id) in project $project"
  else
    echo "dry-run: would create $key in project $project"
  fi
  [ -z "$note" ] || echo "dry-run: note would be: $note"
  [ -z "$prefix" ] || echo "dry-run: would warn if the value does not start with $prefix"
  echo "dry-run: done, nothing was changed"
  exit 0
fi

if [ -z "$organization" ]; then
  echo "bws-store-secret: could not tell the organization; set BWS_ORGANIZATION_ID" >&2
  exit 1
fi
if ! "$python_bin" -c 'import bitwarden_sdk' > /dev/null 2>&1; then
  echo "bws-store-secret: $python_bin cannot import the Python SDK (bitwarden-sdk). Install the pinned version (runbook), or set BWS_SDK_PYTHON." >&2
  exit 1
fi

if [ -t 0 ]; then
  read -rsp "Paste the value for $key, then Enter: " value || true
  echo
else
  IFS= read -r value || true
fi
if [ -z "$value" ]; then
  echo "Nothing pasted, nothing stored."
  exit 1
fi
if [ -z "$prefix" ]; then
  echo "Value read (${#value} chars)."
elif [[ "$value" == "$prefix"* ]]; then
  echo "Value read (${#value} chars, prefix OK)."
else
  echo "Warning: value does not start with $prefix (${#value} chars)." >&2
fi

# On a replace, keep the existing note unless a new one was given.
store_note="$note"
if [ -n "$existing_id" ] && [ -z "$store_note" ]; then
  store_note="$existing_note"
fi

if [ -n "$existing_id" ]; then
  echo "Key exists; replacing its value."
else
  echo "Creating $key."
fi

write_ok=true
printf '%s' "$value" | BWS_ORGANIZATION_ID="$organization" BWS_STORE_KEY="$key" \
  BWS_STORE_PROJECT="$project" BWS_STORE_NOTE="$store_note" BWS_STORE_EXISTING_ID="$existing_id" \
  "$python_bin" "$sdk_helper" || write_ok=false
unset value
if [ "$write_ok" = false ]; then
  echo "Store FAILED: the SDK refused the write for $key" >&2
  exit 1
fi

if bws secret list -o json | jq -e --arg k "$key" --arg p "$project" 'any(.[]; .key == $k and .projectId == $p)' > /dev/null; then
  echo "Stored: $key"
else
  echo "Store FAILED: $key not visible after the write" >&2
  exit 1
fi
