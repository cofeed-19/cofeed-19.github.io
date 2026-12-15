# Preload data before mount

## Problem

Current load order: mount → `useQuery(["feeds"])` → `getSiteFeeds()` → render feeds.
Users see a loading state while IndexedDB is read after mount.

## Solution

Move `queryClient` to `main.tsx` and `await prefetchQuery(["feeds"])` before `ReactDOM.createRoot`.

## Load sequence

Before:
```
mount → useQuery(["feeds"]) → getSiteFeeds() → render feeds
```

After:
```
prefetchQuery(["feeds"]) ─┐
                           ├─ (parallel) → ReactDOM.createRoot → mount → useQuery(["feeds"]) → cache hit
```

## Changes

- `main.tsx`: create `queryClient`, await `prefetchQuery({ queryKey: ["feeds"], queryFn: getSiteFeeds })`, then render
- `App.tsx`: remove `queryClient` instantiation, import shared instance from `main.tsx` or a shared module

## Trade-offs

- Awaiting prefetch ensures no loading flicker on first render
- IndexedDB reads are fast (~few ms), so mount delay is negligible
- No new dependencies needed
