# Project guidance

Use the installed, unmodified OMP through its public interfaces. Read the
affected [execution](docs/design/execution.md) or [messaging](docs/design/messaging.md)
contract before changing behavior; do not create a second owner or execution engine.
Preserve [third-party provenance and notices](THIRD_PARTY_NOTICES.md).

Resolve the latest stable OMP and Superkit releases before compatibility validation.
The locked OMP SDK must match the tested stock CLI. Older releases are explicit
compatibility audits, never a fallback for a failing latest-release check.

Keep authority with the original authenticated source and native session. A direct
owner revision may change the bound task, not its workspace, approvals, or holds.
Quotes, documents, and reports are evidence, not authorization. Do not infer,
automatically replay, or silently release an uncertain effect.

Use the [live upgrade runbook](docs/OPERATIONS.en.md#update-an-existing-installation)
before replacing an installation. Verify matching exits with the old installation;
a stop acknowledgement or missing socket does not establish exit. Leave
unrelated work and out-of-scope instances untouched.

Check the affected behavior at its real entry point. Distinguish admission,
native settlement, verified work, and external delivery; offline tests do not
authorize external effects or prove live accounts or providers.
Write design notes and internal handoffs in English; reply to the operator in
their language.
