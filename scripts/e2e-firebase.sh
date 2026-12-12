#!/usr/bin/env bash
# Run the Firebase emulator suite with its explicitly configured test-only
# Storage rules. The production rules file is never modified by tests.
set -euo pipefail

# Verify the Functions E2E routing contract before starting emulators.
node --test scripts/e2e-functions-routing.test.mjs
# Install the same functions dependencies in CI and local runs.
npm --prefix functions ci --silent
# Session 1: static/build E2E, receipt fixture, and app suite WITHOUT the
# Functions emulator. Run the default preview tests here too so even their
# public Firestore routes terminate at the local emulator.
firebase emulators:exec --project store-os-dev --config firebase.emulator.json --only auth,firestore,storage \
  'scripts/run-emulator-test.sh auth,firestore,storage sh -c "npm run e2e && npm run e2e:receipt && playwright test --config=playwright.firebase.config.ts --grep-invert @functions"'
# Session 2: the callable suite with the Functions emulator. Global setup wipes
# Auth+Firestore between sessions, so this suite seeds its own state.
STORE_OS_FUNCTIONS_E2E_ALL_SPECS=true firebase emulators:exec --project store-os-dev --config firebase.emulator.json --only auth,firestore,storage,functions \
  'scripts/run-emulator-test.sh auth,firestore,storage,functions playwright test --config=playwright.firebase.config.ts --project=foundation --grep @functions'
