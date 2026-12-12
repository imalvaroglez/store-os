#!/usr/bin/env bash
set -Eeuo pipefail

if (( $# < 2 )); then
  echo 'Usage: scripts/run-emulator-test.sh <auth,firestore,storage,functions> <command> [args...]' >&2
  exit 2
fi
services="$1"
shift
IFS=',' read -r -a required <<< "$services"
if (( ${#required[@]} == 0 )); then
  echo '[firebase-emulator-guard] required emulator list is empty.' >&2
  exit 2
fi

if [[ -n "${NODE_OPTIONS:-}" ]]; then
  echo '[firebase-emulator-guard] NODE_OPTIONS must be empty so an earlier preload cannot bypass the guard.' >&2
  exit 2
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
guard="$script_dir/firebase-emulator-guard.mjs"
export STORE_OS_TEST_EMULATOR_GUARD=1
export STORE_OS_TEST_REQUIRED_EMULATORS="$services"
export GCLOUD_PROJECT="${GCLOUD_PROJECT:-${GOOGLE_CLOUD_PROJECT:-}}"
if [[ ",$services," == *,functions,* && -z "${FIREBASE_FUNCTIONS_EMULATOR_HOST:-}" ]]; then
  functions_port="$(node -e 'const c=require("./firebase.json"); process.stdout.write(String(c.emulators?.functions?.port ?? ""))')"
  if [[ -z "$functions_port" ]]; then
    echo '[firebase-emulator-guard] functions emulator port must be explicit in firebase.json or FIREBASE_FUNCTIONS_EMULATOR_HOST.' >&2
    exit 2
  fi
  export FIREBASE_FUNCTIONS_EMULATOR_HOST="127.0.0.1:$functions_port"
fi

STORE_OS_TEST_CHECK_ONLY=1 node --import "$guard" -e ''
export NODE_OPTIONS="--import=$guard"
exec "$@"
