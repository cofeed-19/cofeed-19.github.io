# Preload Data Before Mount Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Prefetch feeds from IndexedDB into React Query cache before React mounts, eliminating the loading flicker on app start.

**Architecture:** Move `queryClient` instantiation to `main.tsx`, call `queryClient.prefetchQuery(["feeds"])` and await it before `ReactDOM.createRoot`. Export the `queryClient` from a shared module so `App.tsx` can import it without circular deps.

**Tech Stack:** React 18, @tanstack/react-query v5, idb (IndexedDB), TypeScript, Vite

---

### Task 1: Extract queryClient to shared module

**Files:**
- Create: `src/queryClient.ts`
- Modify: `src/App.tsx`

**Step 1: Create `src/queryClient.ts`**

```ts
import { QueryClient } from '@tanstack/react-query'

export const queryClient = new QueryClient()
```

**Step 2: Update `src/App.tsx` to import shared queryClient**

Remove the `const queryClient = new QueryClient()` line and import from the new module:

```ts
import { queryClient } from './queryClient'
```

The rest of `App.tsx` stays unchanged.

**Step 3: Verify app still works**

Run: `yarn dev`
Expected: App loads normally, no console errors.

**Step 4: Commit**

```bash
git add src/queryClient.ts src/App.tsx
git commit -m "refactor: extract queryClient to shared module"
```

---

### Task 2: Prefetch feeds before mount in main.tsx

**Files:**
- Modify: `src/main.tsx`

**Step 1: Update `src/main.tsx` to prefetch before render**

Current content:
```ts
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles/globals.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
```

New content:
```ts
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { queryClient } from './queryClient'
import { getSiteFeeds } from './services/indexeddbService'
import './styles/globals.css'

queryClient.prefetchQuery({ queryKey: ['feeds'], queryFn: getSiteFeeds }).then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
})
```

**Step 2: Verify no loading flicker**

Run: `yarn dev`
Expected: Feeds render immediately on load with no empty/loading state for the feeds list.

**Step 3: Commit**

```bash
git add src/main.tsx
git commit -m "feat: prefetch feeds from IndexedDB before mount"
```

---

### Task 3: Also prefetch individual feed queries (optional perf boost)

> Skip this task if feed-level placeholderData is sufficient.

**Files:**
- Modify: `src/main.tsx`

**Context:** `useFeedQuery` uses `placeholderData` from `storedFeed`. If we also prefetch each `["feed", url]` query with the stored data, the individual feed sections won't need placeholder fallback at all.

**Step 1: Update prefetch to also seed per-feed cache**

```ts
queryClient.prefetchQuery({ queryKey: ['feeds'], queryFn: getSiteFeeds }).then(async () => {
  const feeds = queryClient.getQueryData<Feed[]>(['feeds']) ?? []
  for (const feed of feeds) {
    queryClient.setQueryData(['feed', feed.url], { ...feed, items: feed.items ?? [], loaded: false })
  }

  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
})
```

Add import: `import { Feed } from './models'`

**Step 2: Verify**

Run: `yarn dev`
Expected: Each feed section renders with stored data immediately, then updates when fresh RSS arrives.

**Step 3: Commit**

```bash
git add src/main.tsx
git commit -m "feat: seed per-feed cache from stored data before mount"
```
