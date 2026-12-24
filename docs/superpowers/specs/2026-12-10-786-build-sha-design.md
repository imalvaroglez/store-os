# #786 Development build SHA design

## Intent

Make events emitted by a local Development build identify the checkout SHA, so an authorized diagnostic timeline can be tied to the exact code without interviewing the operator.

## Goals and constraints

- Preserve the single resolver used by the HTML `x-build` marker and `__BUILD_SHA__`.
- Honor `STORE_OS_BUILD_SHA` overrides used by A/B and emulator checks.
- Resolve the checkout SHA in development and production; use `unknown` only when a production checkout cannot be read and `dev` only when no SHA is available in development.
- Add no service, network call, cloud capture, or runtime data collection.
- Keep #797 unchanged while Testing reviews its current SHA.

## Approaches

1. **Port only the build SHA resolver and regression test from #788 (chosen).** This fixes the real correlation gap with no added infrastructure or duplicate UI.
2. **Port #788's synthetic diagnostics page and exporter.** Rejected because it duplicates the real operational event path and query tooling in #797.
3. **Keep `dev` as the local marker.** Rejected because local Dev diagnostic events would not identify their exact source revision.

## Design

Use the existing `resolveBuildSha` function for both build markers. If no explicit override exists, resolve `git rev-parse --short HEAD` in either mode. Retain the existing production fallback `unknown`; retain the development fallback `dev` only if Git metadata is unavailable. Add tests for development checkout SHA, production checkout SHA, explicit override, missing Git metadata fallbacks, and equality between the HTML marker and Vite define.

## Costs and privacy

No runtime or cloud cost is added. No Firebase calls, events, identifiers, screens, or operator data are added. This change alone does not enable diagnostic capture or authorize a live validation.

## Review scope

Only `vite.config.ts`, `src/lib/buildIdentity.test.ts`, this design note, and its short implementation plan change. This is a stacked draft follow-up to #797; it is not a replacement for independent Testing or Release.
