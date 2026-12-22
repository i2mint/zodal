# zodal Documentation

## Project Summary
zodal is a TypeScript/JavaScript monorepo for declarative, schema-driven collection interfaces. Define a collection's data shape and capabilities once via Zod schemas; zodal generates UI configuration, state management, data access, and API interfaces from that declaration.

**Status**: Active development. Core packages implemented, 287+ tests passing.

## Documentation Index

### Current
| Doc | Purpose |
|-----|---------|
| [architecture.md](architecture.md) | Package structure, dependency graph, API surfaces |
| [migration/v0.3.md](migration/v0.3.md) | Moving to 0.3.0: what may need a change, what is new |
| [ideas-and-future.md](ideas-and-future.md) | Unimplemented ideas, future directions, deferred features |
| [known-issues.md](known-issues.md) | Known limitations, gotchas, workarounds |
| [adr/0001-feedback-principle.md](adr/0001-feedback-principle.md) | Decision: every pressable acknowledges at once, pending is guarded, waits escalate (the feedback principle in `@zodal/ui` and the renderers) |
| [adr/0003-labelled-rows-and-swipe-actions.md](adr/0003-labelled-rows-and-swipe-actions.md) | Decision: label families and the row swipe gesture live in `@zodal/ui/logic` (zod-free), renderers draw over them; swipe is a shortcut to a visible menu. Research: [research/swipe-labels/synthesis.md](research/swipe-labels/synthesis.md) |
| [views-selection.md](views-selection.md) | Views, selection, collections and trash: the terminology, the four types (`Selection`, `Ordering`, `Membership`, `Query`) and which one answers which request |

### Research & Design (reference)
Original research documents that informed the design, now in `docs/research/`:

| Doc | Purpose |
|-----|---------|
| [research/01-vision-and-scope.md](research/01-vision-and-scope.md) | Original vision statement and scope boundaries |
| [research/02-existing-implementation.md](research/02-existing-implementation.md) | Predecessor (zod-collections-ui) analysis |
| [research/03-technology-research-takeaways.md](research/03-technology-research-takeaways.md) | Findings from 16 research reports |
| [research/04-affordance-taxonomy-summary.md](research/04-affordance-taxonomy-summary.md) | Universe of capabilities zodal supports |
| [research/05-architecture-and-patterns.md](research/05-architecture-and-patterns.md) | Architectural patterns from research |
| [research/06-prior-art-and-landscape.md](research/06-prior-art-and-landscape.md) | Ecosystem context and tool comparison |
| [research/07-open-questions.md](research/07-open-questions.md) | Design decisions (most now resolved) |
| [research/sources.md](research/sources.md) | Index of all source files with locations |

## Agent Resources

- `.claude/CLAUDE.md` — Agent operations guide
- `.claude/skills/zodal-dev/SKILL.md` — Development patterns and conventions
- `.claude/skills/zodal-testing/SKILL.md` — Testing patterns and BDD story format
- `.claude/skills/research-lookup.md` — Find the right research report for any topic
- `architecture.md` — the architecture (an earlier "approved architecture plan" under `.claude/plans/` was never committed)

## Raw Source Material

- **Research corpus**: `/Users/thorwhalen/Dropbox/_odata/ai_contexts/projects/zodal/`
- **Predecessor code**: `/Users/thorwhalen/Dropbox/py/proj/tt/zod-collections-ui/`
