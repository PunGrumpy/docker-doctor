## Writing docs

- Rule reference pages are generated from the rule definitions in `@docker-doctor/core` and the authored prose in `scripts/rule-page-content.ts`. Never edit generated pages by hand; change the authored prose and run `bun run docs:rules`.
- Every shipped rule needs an entry in `scripts/rule-page-content.ts`; generation fails for a missing or stale entry, or an example that no longer triggers its rule.
- Write rule pages for the words a developer searches when they hit the problem, not the rule's internal vocabulary.
- The rule count is also typed by hand in some pages; `bun run check:rule-count` fails when one disagrees with the rules the CLI registers. A new page that states the count belongs in `SURFACES` in `scripts/check-rule-count.ts`.
- The changelog comes from `packages/docker-doctor/CHANGELOG.md` (Changesets), and the leaderboard from the `PunGrumpy/docker-doctor-benchmarks` results; edit them at their source.
- Changes to `apps/web` do not need a changeset.
