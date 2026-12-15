# Issue #98 — Preload data before mount: implementation report

Branch: `98-preload-data-before-mount` (worktree `.worktrees/preload`).
Base: `0738358`. Local commits only. Nothing pushed, no PR opened.
Plan: `docs/plans/2026-02-28-preload-data-before-mount.md`, Tasks 1-4.

## Commits

| Commit | Task | Change |
|---|---|---|
| `06acd36` | 1 | `src/queryClient.ts` (new), `src/App.tsx` imports the shared client |
| `9521865` | 2 | `src/main.tsx` prefetches `['feeds']` before `createRoot` |
| `6f4c795` | 4 | `e2e/preload.spec.ts` (plan version) |
| `6e8f787` | review fix | `src/main.tsx`: mount also on a 2 s timeout |
| `b573681` | review fix | `e2e/preload.spec.ts` hardened, `e2e/export-reminder.spec.ts` waits for mount |

## Diff summary (`0738358..HEAD`)

- `src/queryClient.ts` (new, 3 lines): `export const queryClient = new QueryClient()`.
- `src/App.tsx`: no longer creates a client; imports the shared one.
- `src/main.tsx`: `Promise.race([queryClient.prefetchQuery({ queryKey: ['feeds'], queryFn: getSiteFeeds }), timeout 2000 ms]).then(mount)`.
- `e2e/preload.spec.ts` (new, 67 lines): 3 tests.
- `e2e/export-reminder.spec.ts`: +2 lines, wait for mount before a negative assertion.

## Deviations from the plan

1. **Task 3 skipped.** `useFeedQuery` already returns `placeholderData` from the stored feed, so feed sections render from IndexedDB on the first frame. The plan's `setQueryData(['feed', url], ...)` would set `dataUpdatedAt = now`; with `staleTime: 5 * 60 * 1000` in `src/hooks/useFeedQuery.ts:22` the mount refetch would be suppressed, and a feed would silently not refresh for 5 minutes.
2. **Task 4 test strengthened.** The plan's test passed with the prefetch removed (measured: exit 0 on baseline). It asserted visibility within 500 ms, which IndexedDB satisfies without any preload. The committed test adds a `MutationObserver` (installed with `page.addInitScript`) that flags any DOM frame where `#root` has children but no `h3`. It passes with the prefetch and fails without it.
3. **Timeout fallback added in `main.tsx`** (not in the plan). Both reviewers found the same defect: `openDB` never settles when an upgrade is blocked (older tab, pending `deleteDatabase`), so a plain `.then(mount)` can leave the page blank forever. Before the change the app mounted with an empty list.
4. **`timeout: 500` removed from the visibility assertions.** The plan used it to mean "immediately". It is only a flake risk: the real proof is the observer flag, which is timing independent.
5. **`waitForTimeout(500)` removed** from the preload test. `addFeed` awaits `insertSiteFeed`, and the article becomes visible only after the `['feeds']` refetch reads IndexedDB, so the data is provably stored before the assertion passes.
6. **Task 5 not implemented**, as instructed.
7. **Tooling.** The repo has no `typecheck` script, so `yarn tsc --noEmit` was used. No `yarn` on `PATH`; commands ran with nvm Node v22.14.0 and Yarn 4.9.1. Playwright Chromium was not installed and had to be downloaded.

## Verification (exit codes)

| Command | Result |
|---|---|
| `yarn install` | 0 |
| `yarn tsc --noEmit` | 0 |
| `yarn build` | 0 |
| `yarn lint` | 0 warnings, 0 errors |
| `yarn playwright test e2e/preload.spec.ts` (with prefetch) | 0 — 3 passed |
| `yarn playwright test e2e/preload.spec.ts` (prefetch removed) | 1 — guarantee test fails, 2 fallback tests pass |
| `yarn playwright test` (full suite, with changes) | 1 — 28 passed, 2 failed |
| `yarn playwright test` (full suite, baseline `0738358`) | 1 — 25 passed, 2 failed |

The 2 full-suite failures are the same on baseline and with the change:
`feed-management.spec.ts:15` and `persistence.spec.ts:41`. They are pre-existing
flakes in visited-marking: 3 repeats of `mark-all-visited`, `persistence` and
`feed-management` gave 7 failures on baseline and 6 with the preload. The cause
is outside this diff: the fire-and-forget `updateSiteFeed` in
`src/hooks/useFeedQuery.ts:21` races the click handlers in `NewItemsList.tsx`.

## Reviewer findings

Two read-only pi agents ran in parallel (`rev-correct`, `rev-e2e`).

Fixed:

- **HIGH, both reviewers:** mount can block forever when the IndexedDB open is blocked or hung. Fixed with the 2 s `Promise.race` in `src/main.tsx`.
- **MEDIUM:** the 500 ms visibility timeouts are flake risk with no added proof. Removed.
- **LOW:** no test for a failing or slow IndexedDB. Added 2 tests: `indexedDB.open` throws, and request events delayed by 10 s. Both assert the app still mounts.
- **LOW:** `e2e/export-reminder.spec.ts:33` negative assertion could pass before React mounts. It now waits for the add-feed input first.
- **LOW:** `waitForTimeout(500)` removed; comment added that the observer depends on `FeedSection` being the only `h3`.

Rejected after checking the source:

- **"prefetch inherits `retry: 3`, so a failure delays mount ~7 s"** (`rev-e2e`). Wrong: `fetchQuery` in `@tanstack/query-core` sets `retry = false` when it is undefined, and `prefetchQuery` swallows errors. The app mounts on the first failure.
- **`setQueryData` per-feed seeding (Task 3).** Correctly skipped, see deviation 1.
- **`staleTime` on `useFeeds`** to avoid a second IndexedDB read on mount. Left alone: it changes refetch behaviour for the mutations.
- **Quote style** in `src/queryClient.ts`. Left as is; the repo is not consistently formatted.

Not fixed, left open:

- `db.ts` passes no `blocking()` callback, so this tab can block an upgrade in another tab. Outside this diff.
- `['favorites']` is not prefetched, so the favorites tab still flashes. Out of scope for #98.
- `e2e/mark-all-visited.spec.ts:30` has the same pre-mount negative assertion as export-reminder. The following assertion still proves persistence, so it was left alone.

## Open items

- Task 5 (`scripts/compare-versions.sh`) not implemented; a benchmark branch covers it.
- The visited-marking flakes above are pre-existing and still need a separate fix.
