import Peer, { DataConnection } from "peerjs";
import { Feed, Favorite } from "../models";
import { addFavorites, getFavorites } from "./favoritesService";
import { getSiteFeeds, updateSiteFeed } from "./indexeddbService";

const SYNC_MESSAGE_TYPE = "cofeed-sync";
const SYNC_PROTOCOL_VERSION = 1;

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:global.stun.twilio.com:3478" },
];

export type SyncSnapshot = {
  type: typeof SYNC_MESSAGE_TYPE;
  version: number;
  feeds: Feed[];
  favorites: Favorite[];
};

export type MergeSummary = {
  addedFeeds: number;
  updatedFeeds: number;
  addedFavorites: number;
};

export type SyncStatus =
  | { phase: "idle" }
  | { phase: "waiting"; code: string }
  | { phase: "connecting" }
  | { phase: "connected" }
  | { phase: "synced"; summary: MergeSummary }
  | { phase: "error"; message: string }
  | { phase: "closed" };

function isSyncSnapshot(value: unknown): value is SyncSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<SyncSnapshot>;
  return (
    snapshot.type === SYNC_MESSAGE_TYPE &&
    Array.isArray(snapshot.feeds) &&
    Array.isArray(snapshot.favorites)
  );
}

function mergeFeed(existing: Feed, incoming: Feed): Feed {
  return {
    ...existing,
    ...incoming,
    url: existing.url,
    visited: { ...existing.visited, ...incoming.visited },
    priority: existing.priority ?? incoming.priority,
    items: incoming.items?.length ? incoming.items : existing.items,
  };
}

export async function createSyncSnapshot(): Promise<SyncSnapshot> {
  const [feeds, favorites] = await Promise.all([
    getSiteFeeds(),
    getFavorites(),
  ]);
  return {
    type: SYNC_MESSAGE_TYPE,
    version: SYNC_PROTOCOL_VERSION,
    feeds,
    favorites,
  };
}

export async function mergeSyncSnapshot(
  snapshot: SyncSnapshot
): Promise<MergeSummary> {
  const summary: MergeSummary = {
    addedFeeds: 0,
    updatedFeeds: 0,
    addedFavorites: 0,
  };

  const existingFeeds = await getSiteFeeds();
  const feedsByUrl = new Map(existingFeeds.map((feed) => [feed.url, feed]));

  for (const feed of snapshot.feeds) {
    if (!feed?.url) continue;

    const existing = feedsByUrl.get(feed.url);
    if (existing) {
      await updateSiteFeed(mergeFeed(existing, feed));
      summary.updatedFeeds += 1;
    } else {
      await updateSiteFeed(feed);
      summary.addedFeeds += 1;
    }
  }

  const existingFavorites = await getFavorites();
  const favoriteUrls = new Set(
    existingFavorites.map((favorite) => favorite.url)
  );

  for (const favorite of snapshot.favorites) {
    if (!favorite?.url || favoriteUrls.has(favorite.url)) continue;
    await addFavorites([favorite]);
    favoriteUrls.add(favorite.url);
    summary.addedFavorites += 1;
  }

  return summary;
}

export class SyncSession {
  private peer: Peer | null = null;
  private connection: DataConnection | null = null;
  private synced = false;
  private closed = false;

  constructor(private onStatus: (status: SyncStatus) => void) {}

  host(): void {
    this.startPeer(true);
  }

  join(code: string): void {
    this.startPeer(false, code.trim());
  }

  close(): void {
    this.closed = true;
    this.connection?.close();
    this.peer?.destroy();
    this.connection = null;
    this.peer = null;
  }

  private emit(status: SyncStatus): void {
    if (!this.closed) {
      this.onStatus(status);
    }
  }

  private startPeer(isHost: boolean, joinCode?: string): void {
    this.close();
    this.closed = false;
    this.synced = false;

    this.emit(
      isHost ? { phase: "waiting", code: "" } : { phase: "connecting" }
    );

    const peer = new Peer({ config: { iceServers: ICE_SERVERS } });
    this.peer = peer;

    peer.on("open", (id) => {
      if (isHost) {
        this.emit({ phase: "waiting", code: id });
      } else if (joinCode) {
        this.setupConnection(peer.connect(joinCode, { reliable: true }));
      }
    });

    peer.on("connection", (connection) => {
      this.setupConnection(connection);
    });

    peer.on("error", (error) => {
      this.emit({ phase: "error", message: error.message });
    });
  }

  private setupConnection(connection: DataConnection): void {
    if (this.connection) {
      connection.close();
      return;
    }

    this.connection = connection;

    connection.on("open", () => {
      this.emit({ phase: "connected" });
      this.sendSnapshot();
    });

    connection.on("data", async (data) => {
      try {
        const parsed = typeof data === "string" ? JSON.parse(data) : data;
        if (!isSyncSnapshot(parsed)) return;

        const summary = await mergeSyncSnapshot(parsed);
        this.synced = true;
        this.emit({ phase: "synced", summary });
      } catch (error) {
        this.emit({
          phase: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });

    connection.on("close", () => {
      if (!this.synced && !this.closed) {
        this.emit({
          phase: "error",
          message: "Connection closed before syncing finished",
        });
      }
    });

    connection.on("error", (error) => {
      this.emit({ phase: "error", message: error.message });
    });
  }

  private async sendSnapshot(): Promise<void> {
    if (!this.connection) return;

    try {
      const snapshot = await createSyncSnapshot();
      this.connection.send(JSON.stringify(snapshot));
    } catch (error) {
      this.emit({
        phase: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
