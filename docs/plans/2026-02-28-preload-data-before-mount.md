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

---

### Task 4: Write preload e2e test

**Files:**
- Create: `e2e/preload.spec.ts`

**Goal:** Assert that after a reload with network blocked, feeds are visible immediately — no `waitForTimeout`, no polling. This is the specific guarantee of #98.

**Step 1: Create `e2e/preload.spec.ts`**

```ts
import { test, expect } from "./fixtures";
import { setupMockFeed, MOCK_FEED_URL } from "./helpers/mockFeeds";

test.describe("Preload before mount", () => {
  test("feeds render immediately on reload without waiting for network", async ({ page }) => {
    // First visit: add feed, let it persist to IndexedDB
    await setupMockFeed(page);
    await page.fill('input[placeholder*="https://"]', MOCK_FEED_URL);
    await page.click('button:has-text("Add feeds")');
    await expect(page.locator('a:has-text("Test Article 1")')).toBeVisible();
    await page.waitForTimeout(500);

    // Second visit: block network entirely
    await page.route(MOCK_FEED_URL, () => { /* never fulfills */ });
    await page.reload();

    // Assert immediately — no waitForTimeout, no waitFor polling
    // If this fails, preload is not working (data arrives after mount)
    await expect(page.locator('h3:has-text("Test Feed")')).toBeVisible({ timeout: 500 });
    await expect(page.locator('a:has-text("Test Article 1")')).toBeVisible({ timeout: 500 });
  });
});
```

**Step 2: Run test against current app to confirm it passes**

Run: `yarn playwright test e2e/preload.spec.ts`
Expected: PASS

**Step 3: Commit**

```bash
git add e2e/preload.spec.ts
git commit -m "test: assert feeds render immediately on reload (preload before mount)"
```

---

### Task 5: Historical comparison script

**Goal:** Spin up the app at 4 historical commits in git worktrees, run the current e2e suite against each, and print a pass/fail report showing how each improvement changed behavior.

**Versions to test:**

| Label | Commit | Port |
|---|---|---|
| before-#61 | `391e84d` | 4070 |
| after-#61 | `34ca2f4` | 4071 |
| after-#89 (react-query) | `d3250e7` | 4072 |
| after-#95 (local-first) | `247934a` | 4073 |
| after-#98 (preload) | current HEAD | 4074 |

**Files:**
- Create: `scripts/compare-versions.sh`

**Step 1: Create `scripts/compare-versions.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

ROOT=$(git rev-parse --show-toplevel)
WORKTREES_DIR="$ROOT/.worktrees/compare"
RESULTS_DIR="$ROOT/.worktrees/compare-results"

mkdir -p "$RESULTS_DIR"

declare -A VERSIONS=(
  ["before-61"]="391e84d"
  ["after-61"]="34ca2f4"
  ["after-89-react-query"]="d3250e7"
  ["after-95-local-first"]="247934a"
  ["after-98-preload"]="HEAD"
)

declare -A PORTS=(
  ["before-61"]="4070"
  ["after-61"]="4071"
  ["after-89-react-query"]="4072"
  ["after-95-local-first"]="4073"
  ["after-98-preload"]="4074"
)

PIDS=()

cleanup() {
  echo "Cleaning up..."
  for pid in "${PIDS[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  for label in "${!VERSIONS[@]}"; do
    wt="$WORKTREES_DIR/$label"
    if [ -d "$wt" ]; then
      git worktree remove --force "$wt" 2>/dev/null || true
    fi
  done
}
trap cleanup EXIT

echo "=== Setting up worktrees ==="
for label in "${!VERSIONS[@]}"; do
  commit="${VERSIONS[$label]}"
  wt="$WORKTREES_DIR/$label"

  if [ "$commit" = "HEAD" ]; then
    # Current version: use repo root directly, no worktree needed
    echo "[$label] Using current repo at $ROOT"
    WORKTREES_DIR_FOR_LABEL[$label]="$ROOT"
  else
    echo "[$label] Checking out $commit..."
    git worktree add "$wt" "$commit" 2>/dev/null || echo "[$label] worktree already exists, reusing"
    WORKTREES_DIR_FOR_LABEL[$label]="$wt"
  fi

  wt_path="${WORKTREES_DIR_FOR_LABEL[$label]}"
  echo "[$label] Installing dependencies..."
  (cd "$wt_path" && yarn install --silent 2>/dev/null || npm install --silent 2>/dev/null) &
done
wait
echo "All dependencies installed."

echo ""
echo "=== Starting dev servers ==="
for label in "${!VERSIONS[@]}"; do
  port="${PORTS[$label]}"
  wt_path="${WORKTREES_DIR_FOR_LABEL[$label]}"

  echo "[$label] Starting on port $port..."
  (cd "$wt_path" && yarn dev --port "$port" 2>/dev/null || npx vite --port "$port" 2>/dev/null) &
  PIDS+=($!)
done

# Wait for all servers to be ready
echo "Waiting for servers to start..."
for label in "${!VERSIONS[@]}"; do
  port="${PORTS[$label]}"
  for i in $(seq 1 30); do
    if curl -s "http://localhost:$port" > /dev/null 2>&1; then
      echo "[$label] Ready on port $port"
      break
    fi
    sleep 1
  done
done

echo ""
echo "=== Running e2e tests against each version ==="
REPORT="$RESULTS_DIR/report.txt"
echo "Historical Comparison Report — $(date)" > "$REPORT"
echo "======================================" >> "$REPORT"

for label in "${!VERSIONS[@]}"; do
  port="${PORTS[$label]}"
  echo ""
  echo "[$label] Running tests against http://localhost:$port..."

  result_dir="$RESULTS_DIR/$label"
  mkdir -p "$result_dir"

  if BASE_URL="http://localhost:$port" \
     yarn playwright test \
       --config playwright.config.ts \
       --reporter=line \
       2>&1 | tee "$result_dir/output.txt"; then
    STATUS="PASS"
  else
    STATUS="FAIL"
  fi

  echo "" >> "$REPORT"
  echo "[$label] commit=${VERSIONS[$label]} port=$port => $STATUS" >> "$REPORT"

  # Extract per-test summary
  grep -E "✓|✗|passed|failed" "$result_dir/output.txt" | head -20 >> "$REPORT" || true
done

echo ""
echo "======================================="
cat "$REPORT"
echo ""
echo "Full results in: $RESULTS_DIR"
```

**Step 2: Make it executable**

```bash
chmod +x scripts/compare-versions.sh
```

**Step 3: Run it to verify**

```bash
./scripts/compare-versions.sh
```

Expected: Script runs all 5 versions. `before-61` and `after-61` will fail the preload test. `after-98-preload` passes all. Report printed to stdout and saved in `.worktrees/compare-results/report.txt`.

**Step 4: Commit**

```bash
git add scripts/compare-versions.sh
git commit -m "chore: historical e2e comparison script across versions"
```
