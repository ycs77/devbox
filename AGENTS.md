# AGENTS.md

## Constraints

- Node.js v26
- TypeScript formatting: 2 spaces, single quotes, no semicolons, trailing commas

## Design

Optimize for code that both humans and agents can easily read, understand, modify, and verify—use this to guide trade-offs rather than optimizing for line count or abstraction alone:

- Default to named functions, direct imports, and top-to-bottom readable flows for ordinary logic; this is a default, not a ban on factories, contribution objects, or dependency injection.
- Prefer direct calls over generic dependency containers, speculative extension frameworks, or pass-through-only layers.
- Keep locking, state publication, and failure-recovery invariants centralized in their owning modules rather than scattering consistency rules across callers to shorten flows.
- When designing or changing operation or adapter boundaries, follow `docs/adr/0055-module-mocks-at-system-boundaries.md`: keep interfaces limited to genuine operational inputs and real internal collaborators, preferring system-boundary module mocks over test-only dependency parameters.

## Verification

Beyond `pnpm check`:

- **Packaging changes** (`package.json`, `bin/`, tsdown bundle, command registration): run `pnpm smoke`. It verifies packing (building via `prepack`), installation, and CLI behavior without invoking Docker.
- **Docker verification**: follow the `verify-devbox` skill with an explicitly selected, exclusively owned disposable daemon; passing `pnpm smoke` does not verify Docker behavior.
- **Before release**: run `pnpm smoke` and the `verify-devbox` skill.

## AI team

When using a multi-tab Herdr team, roles run in their namesake tabs as needed:

- **orchestrator**: Coordinate tasks across active tabs and report back to the user.
- **plan**: Clarify scope and tradeoffs, produce plans or specs, and edit design or domain docs when asked.
- **build**: Primary code writer. Implement approved changes and run the required verification.
- **review**: Read-only auditor. Review the requested scope—plans, uncommitted changes, commits, or docs—and report findings.

Treat a dispatched task as done only after the tab posts its actual report—Herdr `idle` status can appear while the tab's background subagents are still running.

## Agent skills

### Product brief

`docs/brief/` holds the developer's product intent; its goals bind every plan and change, while examples and open details are settled in ADRs and code. Read it before planning, and edit `docs/brief/` only with explicit permission. See `docs/agents/product-brief.md`.

### Issue tracker

Issues and PRDs live in GitHub Issues; external PRs are not a triage request surface. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the default canonical labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

This is a single-context repo using root `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.

ADRs must not include issue/PR numbers, external tracking links, task/slice or phase identifiers, or execution progress.

### Writing tests

When adding or changing tests, follow `docs/agents/writing-tests.md` for behaviour-first test selection, seam choice, failure-case priority, mocking, isolation, and verification.
