---
name: store-os-review
description: Review Store OS standards in independent Testing, including design-system adherence, Spanish-only UI, mobile-first behavior and multistore isolation. Use as additional review when the change's risk warrants it.
---

# Store OS Review

Use this lens for product work or operational-tool code when the risk warrants it. It is the independent UX/operability lens and must be performed by a reviewer separate from Development and the Code reviewer. Start from the issue or operational objective, exact candidate SHA, diff and relevant guidance. Keep the review read-only; receive a separate handoff without author conclusions or Code findings, and report reproducible findings to Testing or the operational owner. Do not make policy or incident recovery wait for an app release, and do not let an administrative classification bypass product controls when product behavior changes.

- **Design system.** Feature and app files use the design-system barrel, tokens and existing primitives. Check for raw button/select/input elements, layout bypasses, and duplication the automated design-system gate misses.
- **Language and accessibility.** Use Mexican Spanish for visible UI and English for code. Check mobile-first layout, comfortable touch targets, keyboard operation, and clear feedback. For affected flows, use the operator's objective from the issue, representative synthetic data and the [design guide](../../../docs/DESIGN.md).
- **Data and behavior.** Check for authenticated Firestore administration, explicit Firebase errors, store-scoped reads and writes, public projection boundaries, privacy and zero costs. Review money, inventory, concurrency and idempotency when touched.
- **Financial integrity.** When the change touches money or its traceability, directly or indirectly, use [the financial invariants](../../../docs/FINANCIAL-INTEGRITY.md) as the checklist: unknown is never zero, completeness travels with every figure, visible identifiers are canonical across screens, and effective dates are distinct. A warning label is not a guard: report whether the forbidden outcome is unreachable. An approved UX verdict never offsets a financial defect; record financial findings separately for the Financial Integrity verdict.
- **Evidence.** Check affected regressions and existing CI results. Run focused checks as needed for the assigned risk. Record findings with severity, location and reproducible evidence. Distinguish checks executed, checks pending and justified non-applicability.

Testing owns the consolidated verdict and returns blockers to Development under [LOOPS.md](../../../LOOPS.md).

For visual changes, independently run the complete affected journey on the candidate SHA and capture your own evidence under [Product Design](../../../docs/DESIGN.md#product-design). Check hierarchy, consistency, legibility, density and space across related changes. Report the visible effect and reproduction. Missing required evidence leaves review pending. Never infer rendering from CSS or tests alone.

All reviewers and any nested delegation follow the model, reasoning, speed, and credit limits in [AGENTS.md](../../../AGENTS.md). Do not create a reviewer session if an equal-or-lower configuration cannot be guaranteed; preserve independent Testing without changing its active session or elevating resources.
