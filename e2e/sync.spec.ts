import { BrowserContext, Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { setupMockFeed, MOCK_FEED_URL } from "./helpers/mockFeeds";

type RelayMessage = {
  from: string;
  to: string;
  raw: unknown;
};

type RelayHook = (msg: RelayMessage) => "deliver" | "hold" | "drop";

class FakePeerBroker {
  private pages = new Map<string, Page>();
  private counter = 0;
  public sentMessages: RelayMessage[] = [];
  private heldMessages: RelayMessage[] = [];
  private hook: RelayHook | null = null;
  private deliveryQueue: Promise<void> = Promise.resolve();
  public silentPeers = new Set<string>();

  get heldCount(): number {
    return this.heldMessages.length;
  }

  setHook(hook: RelayHook | null): void {
    this.hook = hook;
  }

  enqueue(task: () => Promise<void>): Promise<void> {
    this.deliveryQueue = this.deliveryQueue.then(task, task);
    return this.deliveryQueue;
  }

  async attach(page: Page, peerPrefix: string): Promise<void> {
    const peerId = `${peerPrefix}-${++this.counter}`;
    this.pages.set(peerId, page);

    await page.route(/peerjs/i, async (route) => {
      const fakeModule = `
class FakeDataConnection {
  constructor(peer, remotePeerId, openImmediately) {
    this.peer = remotePeerId;
    this.open = !!openImmediately;
    this._handlers = {};
    this._peer = peer;
  }
  on(event, fn) {
    (this._handlers[event] ||= []).push(fn);
  }
  _emit(event, ...args) {
    for (const fn of (this._handlers[event] || [])) fn(...args);
  }
  send(data) {
    window.__fakePeerSend(this._peer.id, this.peer, data);
  }
  close() {
    if (!this.open && this._closed) return;
    this.open = false;
    this._closed = true;
    window.__fakePeerClose(this._peer.id, this.peer);
    this._emit("close");
  }
}

export default class FakePeer {
  constructor() {
    this.id = "${peerId}";
    this._handlers = {};
    this._connections = new Map();
    window.__fakePeerInstance = this;
    setTimeout(() => this._emit("open", this.id), 10);
  }
  on(event, fn) {
    (this._handlers[event] ||= []).push(fn);
  }
  _emit(event, ...args) {
    for (const fn of (this._handlers[event] || [])) fn(...args);
  }
  connect(remotePeerId) {
    const conn = new FakeDataConnection(this, remotePeerId, false);
    this._connections.set(remotePeerId, conn);
    window.__fakePeerConnect(this.id, remotePeerId);
    return conn;
  }
  _acceptIncoming(remotePeerId) {
    const conn = new FakeDataConnection(this, remotePeerId, true);
    this._connections.set(remotePeerId, conn);
    this._emit("connection", conn);
    return conn;
  }
  _markOpen(remotePeerId) {
    const conn = this._connections.get(remotePeerId);
    if (conn && !conn.open) {
      conn.open = true;
      conn._emit("open");
    }
  }
  _deliverData(remotePeerId, data) {
    const conn = this._connections.get(remotePeerId);
    if (conn) conn._emit("data", data);
  }
  _remoteClosed(remotePeerId) {
    const conn = this._connections.get(remotePeerId);
    if (conn && !conn._closed) {
      conn.open = false;
      conn._closed = true;
      conn._emit("close");
    }
  }
  destroy() {
    for (const conn of this._connections.values()) {
      conn.close();
    }
    this._connections.clear();
  }
}
`;
      await route.fulfill({
        status: 200,
        contentType: "application/javascript",
        body: fakeModule,
      });
    });

    await page.exposeFunction(
      "__fakePeerConnect",
      async (fromId: string, toId: string) => {
        if (this.silentPeers.has(toId)) {
          const fromPage = this.pages.get(fromId);
          if (fromPage) {
            await fromPage.evaluate((remote) => {
              (window as unknown as Record<string, { _markOpen: (id: string) => void }>).__fakePeerInstance?._markOpen(remote);
            }, toId);
          }
          return;
        }
        const targetPage = this.pages.get(toId);
        const sourcePage = this.pages.get(fromId);
        if (!targetPage || !sourcePage) return;

        await targetPage.evaluate((remote) => {
          (window as unknown as Record<string, { _acceptIncoming: (id: string) => void }>).__fakePeerInstance?._acceptIncoming(remote);
        }, fromId);
        await sourcePage.evaluate((remote) => {
          (window as unknown as Record<string, { _markOpen: (id: string) => void }>).__fakePeerInstance?._markOpen(remote);
        }, toId);
      }
    );

    await page.exposeFunction(
      "__fakePeerSend",
      async (fromId: string, toId: string, raw: unknown) => {
        const msg: RelayMessage = { from: fromId, to: toId, raw };
        this.sentMessages.push(msg);
        if (this.silentPeers.has(toId)) return;

        const action = this.hook ? this.hook(msg) : "deliver";
        if (action === "drop") return;
        if (action === "hold") {
          this.heldMessages.push(msg);
          return;
        }
        await this.enqueue(() => this.deliver(msg));
      }
    );

    await page.exposeFunction(
      "__fakePeerClose",
      async (fromId: string, toId: string) => {
        const targetPage = this.pages.get(toId);
        if (!targetPage || targetPage.isClosed()) return;
        await targetPage
          .evaluate((remote) => {
            (window as unknown as Record<string, { _remoteClosed: (id: string) => void }>).__fakePeerInstance?._remoteClosed(remote);
          }, fromId)
          .catch(() => undefined);
      }
    );
  }

  async deliver(msg: RelayMessage): Promise<void> {
    const targetPage = this.pages.get(msg.to);
    if (!targetPage || targetPage.isClosed()) return;
    await targetPage.evaluate(
      ({ from, raw }) => {
        (window as unknown as Record<string, { _deliverData: (id: string, data: unknown) => void }>).__fakePeerInstance?._deliverData(from, raw);
      },
      { from: msg.from, raw: msg.raw }
    );
  }

  async flushHeld(): Promise<void> {
    const queue = this.heldMessages.splice(0);
    for (const msg of queue) {
      await this.enqueue(() => this.deliver(msg));
    }
  }

  async injectRaw(fromId: string, toPage: Page, raw: unknown): Promise<void> {
    await toPage.evaluate(
      ({ from, data }) => {
        (window as unknown as Record<string, { _deliverData: (id: string, d: unknown) => void }>).__fakePeerInstance?._deliverData(from, data);
      },
      { from: fromId, data: raw }
    );
  }
}

async function openCleanPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await setupMockFeed(page);
  await page.goto("/");
  await page.evaluate(() => {
    return new Promise<boolean>((resolve) => {
      const req = indexedDB.deleteDatabase("FeedDb");
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
      req.onblocked = () => resolve(false);
    });
  });
  await page.reload();
  return page;
}

async function openSyncPanel(page: Page): Promise<void> {
  await page.locator('summary:has-text("Usage")').click();
  await page.locator('summary:has-text("Sync devices")').click();
}

async function readDbState(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("FeedDb", 2);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const readStore = (name: string) =>
      new Promise<unknown[]>((resolve, reject) => {
        const tx = db.transaction(name, "readonly");
        const req = tx.objectStore(name).getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const feeds = await readStore("Site_Feed");
    const favorites = await readStore("Favorite");
    db.close();
    return { feeds, favorites };
  });
}

test.describe("Device sync", () => {
  test("shows sync options and lazy-loads peerjs only on action", async ({
    page,
  }) => {
    const peerRequests: string[] = [];
    page.on("request", (req) => {
      if (/peerjs/i.test(req.url())) {
        peerRequests.push(req.url());
      }
    });

    await openSyncPanel(page);

    await expect(
      page.getByText(/Sync feeds and favorites directly between two browsers/)
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Create sync code" })
    ).toBeVisible();

    const connectButton = page.getByRole("button", {
      name: "Connect",
      exact: true,
    });
    await expect(connectButton).toBeDisabled();

    await page.getByLabel("Sync code").fill("test-sync-code");
    await expect(connectButton).toBeEnabled();

    // PeerJS should not be requested before initiating a sync session.
    expect(peerRequests).toHaveLength(0);
  });

  test("requires mutual verification, strips cached items, waits for peer ACK, and preserves synced visited state", async ({
    browser,
  }) => {
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const broker = new FakePeerBroker();

    try {
      const pageA = await openCleanPage(contextA);
      const pageB = await openCleanPage(contextB);
      await broker.attach(pageA, "host");
      await broker.attach(pageB, "join");

      // Both devices subscribe to MOCK_FEED_URL so both populate ["feed", url] cache.
      await pageA.fill('input[placeholder*="https://"]', MOCK_FEED_URL);
      await pageA.click('button:has-text("Add feeds")');
      await expect(pageA.locator('h3:has-text("Test Feed")')).toBeVisible();

      await pageB.fill('input[placeholder*="https://"]', MOCK_FEED_URL);
      await pageB.click('button:has-text("Add feeds")');
      await expect(pageB.locator('h3:has-text("Test Feed")')).toBeVisible();

      // Device B marks Article 1 as visited; Device A leaves it unvisited.
      await expect(pageA.locator('[data-testid="new-item"]')).toHaveCount(2);
      await expect(pageB.locator('[data-testid="new-item"]')).toHaveCount(2);
      await pageB.click('a:has-text("Test Article 1")');
      await expect(pageB.locator('[data-testid="new-item"]')).toHaveCount(1);
      await expect(pageA.locator('[data-testid="new-item"]')).toHaveCount(2);

      // Hold peer ACK messages first to verify neither side reports Sync complete before ACK.
      broker.setHook((msg) => {
        const parsed =
          typeof msg.raw === "string" ? JSON.parse(msg.raw) : msg.raw;
        if (parsed?.type === "cofeed-sync-ack") {
          return "hold";
        }
        return "deliver";
      });

      await openSyncPanel(pageA);
      await openSyncPanel(pageB);

      await pageA.getByRole("button", { name: "Create sync code" }).click();
      const codeInput = pageA.getByLabel("Generated sync code");
      await expect(codeInput).not.toHaveValue("");
      const syncCode = await codeInput.inputValue();

      await pageB.getByLabel("Sync code").fill(syncCode);
      await pageB.getByRole("button", { name: "Connect", exact: true }).click();

      // Both devices must stop at the verification screen with the same code.
      const codeA = pageA.getByTestId("verification-code");
      const codeB = pageB.getByTestId("verification-code");
      await expect(codeA).toBeVisible();
      await expect(codeB).toBeVisible();
      expect(await codeA.textContent()).toBe(await codeB.textContent());

      // Before mutual confirmation, ZERO snapshots may be sent on the wire.
      const snapshotsBeforeConfirm = broker.sentMessages.filter((m) => {
        const parsed = typeof m.raw === "string" ? JSON.parse(m.raw) : m.raw;
        return parsed?.type === "cofeed-sync";
      });
      expect(snapshotsBeforeConfirm).toHaveLength(0);

      // Host confirms alone: still no snapshots sent.
      await pageA.getByRole("button", { name: "Confirm & Sync" }).click();
      await expect(
        pageA.getByText("Waiting for the other device to confirm...")
      ).toBeVisible();
      const snapshotsAfterOneConfirm = broker.sentMessages.filter((m) => {
        const parsed = typeof m.raw === "string" ? JSON.parse(m.raw) : m.raw;
        return parsed?.type === "cofeed-sync";
      });
      expect(snapshotsAfterOneConfirm).toHaveLength(0);

      // Joiner confirms: exchange begins, but ACKs are held so neither reports Sync complete yet.
      await pageB.getByRole("button", { name: "Confirm & Sync" }).click();
      await expect(
        pageA.getByText("Connected. Exchanging feeds...")
      ).toBeVisible();
      await expect(
        pageB.getByText("Connected. Exchanging feeds...")
      ).toBeVisible();
      await expect(pageA.getByText("Sync complete.")).toHaveCount(0);
      await expect(pageB.getByText("Sync complete.")).toHaveCount(0);

      // Verify wire snapshots strip cached items completely.
      const sentSnapshots = broker.sentMessages
        .map((m) => (typeof m.raw === "string" ? JSON.parse(m.raw) : m.raw))
        .filter((m) => m?.type === "cofeed-sync");
      expect(sentSnapshots).toHaveLength(2);
      for (const snap of sentSnapshots) {
        expect(snap.version).toBe(1);
        for (const feed of snap.feeds) {
          expect(feed).not.toHaveProperty("items");
          expect(Array.isArray(feed.visited)).toBe(true);
        }
      }

      // Wait until both peers have committed locally and emitted their ACKs (which are held).
      await expect.poll(() => broker.heldCount).toBe(2);
      await expect(pageA.getByText("Sync complete.")).toHaveCount(0);
      await expect(pageB.getByText("Sync complete.")).toHaveCount(0);

      // Release held ACKs: now both sides complete sync.
      broker.setHook(null);
      await broker.flushHeld();
      await expect(pageA.getByText("Sync complete.")).toBeVisible();
      await expect(pageB.getByText("Sync complete.")).toBeVisible();

      // Synced visited state must appear immediately in Device A (not lost to per-feed cache)
      // and survive a reload/refetch without being overwritten back to unvisited.
      await expect(pageA.locator('[data-testid="new-item"]')).toHaveCount(1);
      await pageA.locator('summary:has-text("Visited from")').click();
      await expect(pageA.locator('[data-testid="visited-item"]')).toHaveCount(1);

      await pageA.reload();
      await setupMockFeed(pageA);
      await expect(pageA.locator('h3:has-text("Test Feed")')).toBeVisible();
      await expect(pageA.locator('[data-testid="new-item"]')).toHaveCount(1);
      await pageA.locator('summary:has-text("Visited from")').click();
      await expect(pageA.locator('[data-testid="visited-item"]')).toHaveCount(1);
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test("rejects malformed snapshots with an error and leaves IndexedDB unchanged", async ({
    browser,
  }) => {
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const broker = new FakePeerBroker();

    try {
      const pageA = await openCleanPage(contextA);
      const pageB = await openCleanPage(contextB);
      await broker.attach(pageA, "host");
      await broker.attach(pageB, "join");

      // Seed Device A with one known feed so we can verify atomic rollback leaves it intact.
      await pageA.fill('input[placeholder*="https://"]', MOCK_FEED_URL);
      await pageA.click('button:has-text("Add feeds")');
      await expect(pageA.locator('h3:has-text("Test Feed")')).toBeVisible();

      // Intercept joiner's snapshot and replace it with a partially valid payload
      // (a valid new feed + an invalid favorite) to verify atomic validation rejects all writes.
      broker.setHook((msg) => {
        const parsed =
          typeof msg.raw === "string" ? JSON.parse(msg.raw) : msg.raw;
        if (parsed?.type === "cofeed-sync" && msg.from.startsWith("join-")) {
          const poisoned = {
            type: "cofeed-sync",
            version: 1,
            feeds: [
              {
                url: "https://example.com/should-not-persist.xml",
                visited: [],
              },
            ],
            favorites: [
              {
                url: "not-a-valid-url",
                dateAdded: Date.now(),
              },
            ],
          };
          void broker.enqueue(() =>
            broker.deliver({ ...msg, raw: JSON.stringify(poisoned) })
          );
          return "drop";
        }
        return "deliver";
      });

      await openSyncPanel(pageA);
      await openSyncPanel(pageB);

      await pageA.getByRole("button", { name: "Create sync code" }).click();
      const codeInput = pageA.getByLabel("Generated sync code");
      await expect(codeInput).not.toHaveValue("");
      const syncCode = await codeInput.inputValue();
      await pageB.getByLabel("Sync code").fill(syncCode);
      await pageB.getByRole("button", { name: "Connect", exact: true }).click();

      await expect(pageA.getByTestId("verification-code")).toBeVisible();
      await expect(pageB.getByTestId("verification-code")).toBeVisible();
      await pageA.getByRole("button", { name: "Confirm & Sync" }).click();
      await pageB.getByRole("button", { name: "Confirm & Sync" }).click();

      // Invalid payload must surface an error, never be silently ignored.
      await expect(pageA.getByText(/Invalid sync snapshot/i)).toBeVisible();

      // Neither the valid new feed nor the invalid favorite may have been written.
      const dbState = await readDbState(pageA);
      expect(dbState.feeds).toHaveLength(1);
      expect((dbState.feeds[0] as { url: string }).url).toBe(MOCK_FEED_URL);
      expect(dbState.favorites).toHaveLength(0);
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test("times out when the peer does not confirm after verification", async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const broker = new FakePeerBroker();

    try {
      const pageA = await openCleanPage(contextA);
      const pageB = await openCleanPage(contextB);
      await broker.attach(pageA, "host");
      await broker.attach(pageB, "join");
      await openSyncPanel(pageA);
      await openSyncPanel(pageB);

      await pageA.getByRole("button", { name: "Create sync code" }).click();
      const code = pageA.getByLabel("Generated sync code");
      await expect(code).not.toHaveValue("");
      await pageB.getByLabel("Sync code").fill(await code.inputValue());
      await pageB.getByRole("button", { name: "Connect", exact: true }).click();
      await expect(pageA.getByTestId("verification-code")).toBeVisible();
      await expect(pageB.getByTestId("verification-code")).toBeVisible();
      await pageA.getByRole("button", { name: "Confirm & Sync" }).click();
      await expect(
        pageA.getByText("Waiting for the other device to confirm...")
      ).toBeVisible();
      await expect
        .poll(
          async () =>
            (await pageA
              .getByText("Timed out waiting for both devices to confirm")
              .count()) +
            (await pageB
              .getByText("Timed out waiting for both devices to confirm")
              .count()),
          { timeout: 35_000 }
        )
        .toBeGreaterThan(0);
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test("allows cancelling when connected to a silent peer", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const broker = new FakePeerBroker();
    broker.silentPeers.add("silent-host");

    try {
      const page = await openCleanPage(context);
      await broker.attach(page, "join");
      await openSyncPanel(page);

      await page.getByLabel("Sync code").fill("silent-host");
      await page.getByRole("button", { name: "Connect", exact: true }).click();

      const cancelButton = page.getByRole("button", { name: "Cancel" });
      await expect(cancelButton).toBeVisible();
      await cancelButton.click();

      await expect(
        page.getByRole("button", { name: "Create sync code" })
      ).toBeVisible();
    } finally {
      await context.close();
    }
  });
});
