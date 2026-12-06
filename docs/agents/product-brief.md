# Product Brief

How agents consume the developer-authored briefs in `docs/brief/`.

## What a brief is

`docs/brief/` holds the developer's **intent**: the goals, product direction, and user-facing outcomes the product is intended to deliver. Briefs are written before implementation. Read the relevant brief before planning, implementing a change, or writing tests.

## What binds

A brief binds at the level of intent. Within each brief, separate two kinds of content:

- **Goals and direction**: what the product must achieve, for whom, and any explicit constraints on the approach. These are authoritative: every plan and change must serve them.
- **Examples, sketches, and inspirations**: sample values, command flows, named references, and "might wrap X" ideas. These illustrate the intent; read them for what they point at, not as a checklist to match literally.

## Conflicts

A conflict exists when a plan or implementation would defeat or narrow a brief goal. Differing from an example or filling in an open detail is not a conflict. Test against intent: reading the result, would the developer say the goal is still met?

- **Conflict with intent**: stop and raise it with the developer, quoting the brief sentence and the competing constraint, before overriding or working around it.
- **Open detail**: proceed with the option that best serves the brief's intent.

Brief reviews apply the same test and report only conflicts with intent.

## Testing scenarios

A brief may include developer-authored notes on what must be tested — any section expressing must-have verification or testing scenarios in the developer's own words, in any language. Recognize it by intent rather than matching an exact heading name.

- **Listed scenarios are authoritative**: ensure every listed scenario within this project's responsibility is covered by automated tests that reflect the described business behaviour. Map each scenario to observable frontend behaviours and expected outcomes; ask the developer first only when project responsibility, conditions, or expected outcomes are unclear.
- **Prefer feature-level behaviour tests**: test business flows through public boundaries (e.g., routing, guards, state, and rendered UI together, mocking only at external boundaries such as APIs) rather than coupling tests to internal implementation details. Add focused unit tests only for complex pure logic or non-trivial edge cases (such as date calculations, data transformations, or error formatting).
- **Unlisted areas stay open**: outside the listed scenarios, do not add speculative, UI-presentation, or implementation-detail tests on your own. Only add tests directly tied to the current change that protect distinct, plausible regressions in public behaviour or complex pure logic — otherwise propose them to the developer first and add them only when agreed or explicitly requested.

## Editing

Files under `docs/brief/` change only with the developer's explicit permission.
