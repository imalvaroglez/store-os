# Operational diagnostics in development

Operational capture is disabled by default. A Vite development build must explicitly set `VITE_STORE_OS_DIAGNOSTICS_ENABLED=true` and target `store-os-dev`; the callable independently requires the `STORE_OS_DIAGNOSTICS_ENABLED` Functions parameter to be true and rejects every other project. CI never deploys these endpoints. The client and server switches are independent; disabling either leaves commercial workflows available. No production deployment or event capture is enabled by this change.

## Operational journeys

Products record editor creation/edit, variant and size add/remove, product status, validation rejections, save attempts, image-upload failures, and save outcomes. Purchases record editor creation/edit, purchase lines, product/variant/size selections and removals, validation failures, draft-save attempts and outcomes. Receiving has a separate operation ID in the same editor session, with validation, attempt, success, duplicate/already-received outcome, and persistence rejection. Orders retain their detailed lifecycle and now share their diagnostic operation ID with the persistence error report.

Each event includes operation type, store ID, operator pseudonym, operation ID, session ID, app version, build SHA, sequence, and elapsed time. Save/receive outcome events also include operation duration. The server timestamp supplies the absolute date. The pseudonym is a truncated SHA-256 of the authenticated Firebase UID; the UID and email are never logged. Frontend validation, Firebase persistence, and Storage failures have normalized error codes; user-facing messages are never sent.

Product and variant references permit an authorized operator to resolve the catalog item in the selected store. No customer, supplier, product display name, free text, note, amount, quantity, form snapshot, keystroke, screen, or conversation is recorded. Reports are allowlisted and size-bounded by the callable (at most 25 events per request; sequence at most 1,000 per operation). The browser sends at most 40 diagnostic batches per session. Each function has `maxInstances: 1`, `concurrency: 1`, and `minInstances: 0`; this limits parallel capacity but is not a project-wide monthly spend cap. Diagnostics failure does not change the business operation. Retrying a save keeps the operation ID and increments the attempt number.

Product, Purchase, and Receiving event capture is connected to the actual editor handlers. The atomic bulk-create-products-from-purchase flow remains represented as a purchase operation because the persistence is one atomic purchase-linked operation.

## Query a development timeline

Use a developer identity that already has `logging.logEntries.list` on `store-os-dev`; this change grants no roles. Query all authorized activity for an opaque store and inclusive UTC date range:

```sh
node scripts/query-dev-operations.mjs --store=store_opaque_id --from=2026-12-10 --to=2026-12-10
```

Narrow with `--operator=<24-hex-pseudonym>` or `--operation-id=op_<hex>`. Events within an operation sort by sequence; separate operations sort by server timestamp. The query returns at most 10,000 records and reports `truncated: true` at that limit; narrow the interval before treating a truncated result as complete. The operator pseudonym must be resolved through an authorized mapping held outside logs before attributing it to a person.

Legacy normalized error-only events can be queried with `scripts/query-dev-incident.mjs`.

Find a failed or rejected operation by store, UTC date interval, and exact normalized code. The result includes the operation ID; use it to retrieve the full event chronology:

```sh
node scripts/query-dev-incident.mjs --store=store_opaque_id --from=2026-12-10 --to=2026-12-10 --code=firestore/permission-denied
node scripts/query-dev-operations.mjs --store=store_opaque_id --from=2026-12-10 --to=2026-12-10 --operation-id=op_0123456789abcdef
```

The incident query merges legacy error reports and operational rejection events, returns only allowlisted fields, and caps output at 1,000 entries with a truncation marker. The operational query also supports `--code` directly.

## Access, retention, transparency, and cost gate

The PO cost-governance decision sets incremental cost of zero as the operating target. Billing enabled, free allowances, budgets, and alerts do not authorize spend. This implementation creates no bucket, sink, metric, retention override, or third-party service. The verified `store-os-dev` `_Default` bucket retains entries for 30 days and `_Required` for 400 days; entries routed to `_Required` follow its mandatory retention. No custom retention is configured. The current month-to-date Cloud Logging metric was 18,778,365 bytes (~17.9 MiB) as of 2026-12-10 20:30 UTC, well under 50 GiB; reporting is delayed and this is not a guarantee of zero cost. The Functions execution metric returned 689 executions across 17 series in `store-os-dev` for Dec 1–10; the diagnostic callables are not deployed. Functions free invocation allowance is billing-account scoped, and this project measurement does not prove remaining billing-account allowance. The dev project has no accessible BigQuery billing-export dataset. Verify current usage and applicable pricing before capture. Existing effective caller permissions allow log create/list and metric reads; no IAM roles were added.

The call path adds one Firestore store-membership read per request and emits at most 25 log entries per request. Frequency is client-capped to 40 batches per browser session; a modified client can bypass that client-only cap. Server concurrency is one instance/one concurrent request, with zero minimum instances. There is no global monthly quota or spend cap; the switches must remain off until the PO authorizes a bounded validation with an explicit maximum amount, purpose, duration, and scope. Do not treat budget alerts as that authorization. Existing log buckets bound retention at 30/400 days; no additional storage is introduced.

Before enabling capture in dev, record the PO-approved maximum spend, purpose, duration, and scope, then set the client and Functions switches only for that window and monitor usage. The server parameter is configured in `functions/.env.store-os-dev`; deploy only the two named diagnostic callables with `--project=store-os-dev` after the authorization gate, and never through routine CI. Turn off either switch to stop capture without affecting saves, orders, or other commercial flows. Before production, complete privacy and security review, verify operator transparency with Fer, confirm access scope and retention, and receive separate explicit production authorization. No production data has been read and no production logging configuration is changed by this implementation.
