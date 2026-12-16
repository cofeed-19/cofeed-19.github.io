import type Peer from "peerjs";
import type { DataConnection } from "peerjs";
import { FavoriteTable, SiteFeedTable } from "../constants";
import { Favorite, Feed } from "../models";
import { getDb } from "./db";
import { getFavorites } from "./favoritesService";
import { getSiteFeeds } from "./indexeddbService";

const SYNC_MESSAGE_TYPE = "cofeed-sync";
const SYNC_HELLO_TYPE = "cofeed-sync-hello";
const SYNC_CONFIRM_TYPE = "cofeed-sync-confirm";
const SYNC_ACK_TYPE = "cofeed-sync-ack";
const SYNC_REJECT_TYPE = "cofeed-sync-reject";

export const SYNC_PROTOCOL_VERSION = 1;
export const DEFAULT_SYNC_TIMEOUT_MS = 30_000;

const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:global.stun.twilio.com:3478" },
];

const OPTIONAL_FAVORITE_STRING_FIELDS = [
  "title",
  "link",
  "sourceFeedUrl",
  "sourceFeedTitle",
  "pubDate",
  "isoDate",
  "content",
  "contentSnippet",
  "guid",
  "creator",
] as const;

const OPTIONAL_FAVORITE_URL_FIELDS = new Set<string>([
  "link",
  "sourceFeedUrl",
]);

export type SyncFeed = {
  url: string;
  visited: string[];
  priority?: number;
};

export type SyncSnapshot = {
  type: typeof SYNC_MESSAGE_TYPE;
  version: typeof SYNC_PROTOCOL_VERSION;
  feeds: SyncFeed[];
  favorites: Favorite[];
};

type HelloMessage = {
  type: typeof SYNC_HELLO_TYPE;
  version: typeof SYNC_PROTOCOL_VERSION;
  nonce: string;
};

type ConfirmMessage = {
  type: typeof SYNC_CONFIRM_TYPE;
  version: typeof SYNC_PROTOCOL_VERSION;
  verificationCode: string;
};

type AckMessage = {
  type: typeof SYNC_ACK_TYPE;
  version: typeof SYNC_PROTOCOL_VERSION;
};

type RejectMessage = {
  type: typeof SYNC_REJECT_TYPE;
  version: typeof SYNC_PROTOCOL_VERSION;
  reason?: string;
};

type SyncProtocolMessage =
  | HelloMessage
  | ConfirmMessage
  | SyncSnapshot
  | AckMessage
  | RejectMessage;

export type MergeSummary = {
  addedFeeds: number;
  updatedFeeds: number;
  addedFavorites: number;
  mergedFeeds: Feed[];
};

export type SyncStatus =
  | { phase: "idle" }
  | { phase: "waiting"; code: string }
  | { phase: "connecting" }
  | {
      phase: "verifying";
      verificationCode: string;
      confirmedByLocal: boolean;
      confirmedByPeer: boolean;
    }
  | { phase: "syncing" }
  | { phase: "synced"; summary: MergeSummary }
  | { phase: "error"; message: string }
  | { phase: "closed" };

export type SyncSessionOptions = {
  timeoutMs?: number;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function formatVerificationCode(num: number): string {
  const digits = String(Math.abs(num) % 1_000_000).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

async function deriveVerificationCode(
  localId: string,
  remoteId: string,
  localNonce: string,
  remoteNonce: string
): Promise<string> {
  const canonical = [`${localId}:${localNonce}`, `${remoteId}:${remoteNonce}`]
    .sort()
    .join("|");
  const encoded = new TextEncoder().encode(canonical);

  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", encoded);
    const num = new DataView(digest).getUint32(0, false);
    return formatVerificationCode(num);
  }

  let hash = 2166136261;
  for (const byte of encoded) {
    hash ^= byte;
    hash = Math.imul(hash, 16777619);
  }
  return formatVerificationCode(hash >>> 0);
}

function toSyncFeed(feed: Feed): SyncFeed {
  const visited = Object.entries(feed.visited ?? {})
    .filter(([, isVisited]) => isVisited === true)
    .map(([link]) => link.trim())
    .filter((link) => isHttpUrl(link));

  const syncFeed: SyncFeed = {
    url: feed.url.trim(),
    visited: Array.from(new Set(visited)),
  };

  if (typeof feed.priority === "number" && Number.isFinite(feed.priority)) {
    syncFeed.priority = feed.priority;
  }

  return syncFeed;
}

function sanitizeFavorite(raw: unknown): Favorite {
  if (!isPlainObject(raw)) {
    throw new Error("Invalid sync snapshot: malformed favorite entry");
  }

  if (!isHttpUrl(raw.url)) {
    throw new Error("Invalid sync snapshot: favorite URL must be http(s)");
  }

  if (
    typeof raw.dateAdded !== "number" ||
    !Number.isFinite(raw.dateAdded) ||
    raw.dateAdded < 0
  ) {
    throw new Error("Invalid sync snapshot: favorite dateAdded must be a valid timestamp");
  }

  const favorite: Favorite = {
    url: raw.url.trim(),
    dateAdded: raw.dateAdded,
  };

  for (const field of OPTIONAL_FAVORITE_STRING_FIELDS) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      throw new Error(`Invalid sync snapshot: favorite ${field} must be a string`);
    }
    if (OPTIONAL_FAVORITE_URL_FIELDS.has(field) && value.trim() !== "") {
      if (!isHttpUrl(value)) {
        throw new Error(`Invalid sync snapshot: favorite ${field} must be http(s)`);
      }
      favorite[field] = value.trim();
    } else {
      favorite[field] = value;
    }
  }

  return favorite;
}

export function validateSyncSnapshot(value: unknown): SyncSnapshot {
  if (!isPlainObject(value)) {
    throw new Error("Invalid sync snapshot: expected an object");
  }

  if (value.type !== SYNC_MESSAGE_TYPE) {
    throw new Error("Invalid sync snapshot: unexpected message type");
  }

  if (value.version !== SYNC_PROTOCOL_VERSION) {
    throw new Error(
      `Unsupported sync snapshot version: ${String(value.version)}`
    );
  }

  if (!Array.isArray(value.feeds) || !Array.isArray(value.favorites)) {
    throw new Error("Invalid sync snapshot: feeds and favorites must be arrays");
  }

  const seenFeedUrls = new Set<string>();
  const feeds: SyncFeed[] = [];

  for (const rawFeed of value.feeds) {
    if (!isPlainObject(rawFeed)) {
      throw new Error("Invalid sync snapshot: malformed feed entry");
    }

    if (!isHttpUrl(rawFeed.url)) {
      throw new Error("Invalid sync snapshot: feed URL must be http(s)");
    }

    const url = rawFeed.url.trim();
    if (seenFeedUrls.has(url)) {
      throw new Error(`Invalid sync snapshot: duplicate feed URL (${url})`);
    }
    seenFeedUrls.add(url);

    if (
      "items" in rawFeed &&
      rawFeed.items !== undefined &&
      (!Array.isArray(rawFeed.items) || rawFeed.items.length > 0)
    ) {
      throw new Error("Invalid sync snapshot: cached feed items are not allowed");
    }

    if (!Array.isArray(rawFeed.visited)) {
      throw new Error("Invalid sync snapshot: feed visited must be an array of URLs");
    }

    const visitedSet = new Set<string>();
    for (const link of rawFeed.visited) {
      if (!isHttpUrl(link)) {
        throw new Error("Invalid sync snapshot: visited entry must be an http(s) URL");
      }
      visitedSet.add(link.trim());
    }

    let priority: number | undefined;
    if (rawFeed.priority !== undefined) {
      if (
        typeof rawFeed.priority !== "number" ||
        !Number.isFinite(rawFeed.priority)
      ) {
        throw new Error("Invalid sync snapshot: feed priority must be a finite number");
      }
      priority = rawFeed.priority;
    }

    feeds.push({
      url,
      visited: Array.from(visitedSet),
      ...(priority !== undefined ? { priority } : {}),
    });
  }

  const seenFavoriteUrls = new Set<string>();
  const favorites: Favorite[] = [];

  for (const rawFavorite of value.favorites) {
    const favorite = sanitizeFavorite(rawFavorite);
    if (seenFavoriteUrls.has(favorite.url)) {
      throw new Error(
        `Invalid sync snapshot: duplicate favorite URL (${favorite.url})`
      );
    }
    seenFavoriteUrls.add(favorite.url);
    favorites.push(favorite);
  }

  return {
    type: SYNC_MESSAGE_TYPE,
    version: SYNC_PROTOCOL_VERSION,
    feeds,
    favorites,
  };
}

function buildVisitedMap(
  existingVisited: Record<string, boolean> | undefined,
  incomingVisited: string[]
): Record<string, boolean> {
  const merged: Record<string, boolean> = {};
  for (const [link, isVisited] of Object.entries(existingVisited ?? {})) {
    if (isVisited === true) {
      merged[link.trim()] = true;
    }
  }
  for (const link of incomingVisited) {
    merged[link] = true;
  }
  return merged;
}

function mergeFeed(existing: Feed, incoming: SyncFeed): Feed {
  return {
    ...existing,
    url: existing.url,
    visited: buildVisitedMap(existing.visited, incoming.visited),
    priority: existing.priority ?? incoming.priority,
    items: existing.items ?? [],
  };
}

export async function createSyncSnapshot(): Promise<SyncSnapshot> {
  const [feeds, favorites] = await Promise.all([
    getSiteFeeds(),
    getFavorites(),
  ]);

  const cleanFeeds: SyncFeed[] = [];
  const seenFeedUrls = new Set<string>();
  for (const feed of feeds) {
    if (!isHttpUrl(feed?.url)) continue;
    const syncFeed = toSyncFeed(feed);
    if (seenFeedUrls.has(syncFeed.url)) continue;
    seenFeedUrls.add(syncFeed.url);
    cleanFeeds.push(syncFeed);
  }

  const cleanFavorites: Favorite[] = [];
  const seenFavoriteUrls = new Set<string>();
  for (const favorite of favorites) {
    try {
      const sanitized = sanitizeFavorite(favorite);
      if (seenFavoriteUrls.has(sanitized.url)) continue;
      seenFavoriteUrls.add(sanitized.url);
      cleanFavorites.push(sanitized);
    } catch {
      // Skip corrupted local favorite rows when exporting a snapshot.
    }
  }

  return {
    type: SYNC_MESSAGE_TYPE,
    version: SYNC_PROTOCOL_VERSION,
    feeds: cleanFeeds,
    favorites: cleanFavorites,
  };
}

export async function mergeSyncSnapshot(
  rawSnapshot: unknown
): Promise<MergeSummary> {
  const snapshot = validateSyncSnapshot(rawSnapshot);
  const summary: MergeSummary = {
    addedFeeds: 0,
    updatedFeeds: 0,
    addedFavorites: 0,
    mergedFeeds: [],
  };

  const db = await getDb();
  const tx = db.transaction(
    [SiteFeedTable.Name, FavoriteTable.Name],
    "readwrite"
  );

  try {
    const feedStore = tx.objectStore(SiteFeedTable.Name);
    const favoriteStore = tx.objectStore(FavoriteTable.Name);

    const existingFeeds = (await feedStore.getAll()) as Feed[];
    const feedsByUrl = new Map(existingFeeds.map((feed) => [feed.url, feed]));

    for (const incoming of snapshot.feeds) {
      const existing = feedsByUrl.get(incoming.url);
      if (existing) {
        const merged = mergeFeed(existing, incoming);
        await feedStore.put(merged);
        feedsByUrl.set(merged.url, merged);
        summary.updatedFeeds += 1;
        summary.mergedFeeds.push(merged);
      } else {
        const created: Feed = {
          url: incoming.url,
          visited: buildVisitedMap(undefined, incoming.visited),
          priority: incoming.priority,
          items: [],
        };
        await feedStore.put(created);
        feedsByUrl.set(created.url, created);
        summary.addedFeeds += 1;
        summary.mergedFeeds.push(created);
      }
    }

    const existingFavorites = (await favoriteStore.getAll()) as Favorite[];
    const favoriteUrls = new Set(
      existingFavorites.map((favorite) => favorite.url)
    );

    for (const favorite of snapshot.favorites) {
      if (favoriteUrls.has(favorite.url)) continue;
      await favoriteStore.put(favorite);
      favoriteUrls.add(favorite.url);
      summary.addedFavorites += 1;
    }

    await tx.done;
    return summary;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // Transaction may already be aborted.
    }
    throw error;
  }
}

export class SyncSession {
  private peer: Peer | null = null;
  private connection: DataConnection | null = null;
  private synced = false;
  private closed = false;
  private generation = 0;
  private localPeerId = "";
  private remotePeerId = "";
  private localNonce = "";
  private remoteNonce = "";
  private verificationCode = "";
  private localConfirmed = false;
  private remoteConfirmed = false;
  private snapshotSent = false;
  private localCommitted = false;
  private peerAcknowledged = false;
  private pendingSummary: MergeSummary | null = null;
  private timeoutId: ReturnType<typeof setTimeout> | null = null;
  private cleanupTimerId: ReturnType<typeof setTimeout> | null = null;
  private readonly timeoutMs: number;

  constructor(
    private onStatus: (status: SyncStatus) => void,
    options: SyncSessionOptions = {}
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  }

  host(): void {
    void this.startPeer(true);
  }

  join(code: string): void {
    void this.startPeer(false, code.trim());
  }

  confirm(): void {
    if (
      this.closed ||
      !this.connection ||
      !this.verificationCode ||
      this.localConfirmed
    ) {
      return;
    }

    this.localConfirmed = true;
    const message: ConfirmMessage = {
      type: SYNC_CONFIRM_TYPE,
      version: SYNC_PROTOCOL_VERSION,
      verificationCode: this.verificationCode,
    };

    try {
      this.connection.send(JSON.stringify(message));
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      return;
    }

    if (this.remoteConfirmed) {
      this.beginExchange();
    } else {
      this.emit({
        phase: "verifying",
        verificationCode: this.verificationCode,
        confirmedByLocal: true,
        confirmedByPeer: false,
      });
    }
  }

  cancel(): void {
    if (!this.closed && !this.synced && this.connection?.open) {
      const reject: RejectMessage = {
        type: SYNC_REJECT_TYPE,
        version: SYNC_PROTOCOL_VERSION,
        reason: "Sync cancelled by the other device",
      };
      try {
        this.connection.send(JSON.stringify(reject));
      } catch {
        // Ignore send failures while cancelling.
      }
    }
    this.close();
  }

  close(): void {
    this.closed = true;
    this.generation += 1;
    this.clearTimers();
    this.cleanupTransport();
  }

  private cleanupTransport(): void {
    const conn = this.connection;
    const peer = this.peer;
    this.connection = null;
    this.peer = null;
    try {
      conn?.close();
    } catch {
      // Ignore close errors.
    }
    try {
      peer?.destroy();
    } catch {
      // Ignore destroy errors.
    }
  }

  private clearTimers(): void {
    if (this.timeoutId !== null) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
    if (this.cleanupTimerId !== null) {
      clearTimeout(this.cleanupTimerId);
      this.cleanupTimerId = null;
    }
  }

  private armTimeout(message: string): void {
    if (this.timeoutId !== null) {
      clearTimeout(this.timeoutId);
    }
    const gen = this.generation;
    this.timeoutId = setTimeout(() => {
      if (this.closed || this.synced || gen !== this.generation) return;
      this.fail(message);
    }, this.timeoutMs);
  }

  private clearTimeoutOnly(): void {
    if (this.timeoutId !== null) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
  }

  private resetHandshakeState(): void {
    this.localPeerId = "";
    this.remotePeerId = "";
    this.localNonce = generateNonce();
    this.remoteNonce = "";
    this.verificationCode = "";
    this.localConfirmed = false;
    this.remoteConfirmed = false;
    this.snapshotSent = false;
    this.localCommitted = false;
    this.peerAcknowledged = false;
    this.pendingSummary = null;
  }

  private emit(status: SyncStatus): void {
    if (!this.closed) {
      this.onStatus(status);
    }
  }

  private fail(message: string): void {
    if (this.closed || this.synced) return;
    this.clearTimers();
    this.emit({ phase: "error", message });
    this.closed = true;
    this.generation += 1;
    this.cleanupTransport();
  }

  private async startPeer(isHost: boolean, joinCode?: string): Promise<void> {
    this.close();
    this.closed = false;
    this.synced = false;
    this.resetHandshakeState();
    const gen = this.generation;

    this.emit(
      isHost ? { phase: "waiting", code: "" } : { phase: "connecting" }
    );

    if (!isHost) {
      this.armTimeout("Timed out connecting to the other device");
    }

    let PeerConstructor: typeof Peer;
    try {
      const mod = await import("peerjs");
      PeerConstructor = mod.default;
    } catch (error) {
      if (this.closed || gen !== this.generation) return;
      this.fail(
        error instanceof Error
          ? `Failed to load sync module: ${error.message}`
          : "Failed to load sync module"
      );
      return;
    }

    if (this.closed || gen !== this.generation) return;

    const peer = new PeerConstructor({ config: { iceServers: ICE_SERVERS } });
    this.peer = peer;

    peer.on("open", (id) => {
      if (this.closed || gen !== this.generation) return;
      this.localPeerId = id;
      if (isHost) {
        this.emit({ phase: "waiting", code: id });
      } else if (joinCode) {
        this.setupConnection(peer.connect(joinCode, { reliable: true }), gen);
      }
    });

    peer.on("connection", (connection) => {
      if (this.closed || gen !== this.generation) {
        connection.close();
        return;
      }
      this.setupConnection(connection, gen);
    });

    peer.on("error", (error) => {
      if (this.closed || gen !== this.generation) return;
      this.fail(error.message);
    });
  }

  private setupConnection(connection: DataConnection, gen: number): void {
    if (this.connection) {
      connection.close();
      return;
    }

    this.connection = connection;
    this.remotePeerId = connection.peer;
    this.armTimeout("Timed out connecting to the other device");

    const onOpen = () => {
      if (this.closed || gen !== this.generation) return;
      this.armTimeout("Timed out waiting for peer verification handshake");
      const hello: HelloMessage = {
        type: SYNC_HELLO_TYPE,
        version: SYNC_PROTOCOL_VERSION,
        nonce: this.localNonce,
      };
      try {
        connection.send(JSON.stringify(hello));
      } catch (error) {
        this.fail(error instanceof Error ? error.message : String(error));
      }
    };

    if (connection.open) {
      onOpen();
    } else {
      connection.on("open", onOpen);
    }

    connection.on("data", (data) => {
      if (this.closed || gen !== this.generation) return;
      void this.handleMessage(data, gen);
    });

    connection.on("close", () => {
      if (this.closed || this.synced || gen !== this.generation) return;
      this.fail("Connection closed before syncing finished");
    });

    connection.on("error", (error) => {
      if (this.closed || gen !== this.generation) return;
      this.fail(error.message);
    });
  }

  private async handleMessage(rawData: unknown, gen: number): Promise<void> {
    let parsed: unknown;
    try {
      parsed = typeof rawData === "string" ? JSON.parse(rawData) : rawData;
    } catch {
      this.fail("Received invalid sync data");
      return;
    }

    if (!isPlainObject(parsed) || typeof parsed.type !== "string") {
      this.fail("Received malformed sync message");
      return;
    }

    const message = parsed as Partial<SyncProtocolMessage>;
    if (message.version !== SYNC_PROTOCOL_VERSION) {
      this.fail(`Unsupported sync protocol version: ${String(message.version)}`);
      return;
    }

    switch (message.type) {
      case SYNC_HELLO_TYPE: {
        if (
          this.remoteNonce ||
          typeof message.nonce !== "string" ||
          message.nonce.length < 16
        ) {
          this.fail("Received invalid verification handshake");
          return;
        }
        this.remoteNonce = message.nonce;
        const code = await deriveVerificationCode(
          this.localPeerId,
          this.remotePeerId,
          this.localNonce,
          this.remoteNonce
        );
        if (this.closed || gen !== this.generation) return;
        this.verificationCode = code;
        this.armTimeout("Timed out waiting for both devices to confirm");
        this.emit({
          phase: "verifying",
          verificationCode: code,
          confirmedByLocal: this.localConfirmed,
          confirmedByPeer: this.remoteConfirmed,
        });
        return;
      }

      case SYNC_CONFIRM_TYPE: {
        if (
          !this.verificationCode ||
          message.verificationCode !== this.verificationCode
        ) {
          this.fail("Verification code mismatch");
          return;
        }
        this.remoteConfirmed = true;
        if (this.localConfirmed) {
          this.beginExchange();
        } else {
          this.emit({
            phase: "verifying",
            verificationCode: this.verificationCode,
            confirmedByLocal: false,
            confirmedByPeer: true,
          });
        }
        return;
      }

      case SYNC_MESSAGE_TYPE: {
        if (!this.localConfirmed || !this.remoteConfirmed) {
          this.fail("Received sync data before both devices verified");
          return;
        }
        if (this.localCommitted) {
          this.fail("Received duplicate sync snapshot");
          return;
        }
        try {
          const summary = await mergeSyncSnapshot(parsed);
          if (this.closed || gen !== this.generation) return;
          this.pendingSummary = summary;
          this.localCommitted = true;

          const ack: AckMessage = {
            type: SYNC_ACK_TYPE,
            version: SYNC_PROTOCOL_VERSION,
          };
          this.connection?.send(JSON.stringify(ack));
          this.maybeFinish(gen);
        } catch (error) {
          this.fail(error instanceof Error ? error.message : String(error));
        }
        return;
      }

      case SYNC_ACK_TYPE: {
        if (!this.snapshotSent) {
          this.fail("Received unexpected sync acknowledgment");
          return;
        }
        this.peerAcknowledged = true;
        this.maybeFinish(gen);
        return;
      }

      case SYNC_REJECT_TYPE: {
        const reason =
          typeof message.reason === "string" && message.reason.trim()
            ? message.reason.trim()
            : "Sync cancelled by the other device";
        this.fail(reason);
        return;
      }

      default: {
        this.fail(`Received unknown sync message type: ${String(parsed.type)}`);
      }
    }
  }

  private beginExchange(): void {
    if (this.snapshotSent || this.closed) return;
    this.snapshotSent = true;
    this.emit({ phase: "syncing" });
    this.armTimeout("Sync timed out waiting for the other device");
    void this.sendSnapshot(this.generation);
  }

  private maybeFinish(gen: number): void {
    if (
      !this.localCommitted ||
      !this.peerAcknowledged ||
      !this.pendingSummary ||
      this.synced ||
      this.closed ||
      gen !== this.generation
    ) {
      return;
    }

    this.synced = true;
    this.clearTimeoutOnly();
    this.emit({ phase: "synced", summary: this.pendingSummary });

    // Keep the transport open briefly so our outbound ACK flushes to the peer.
    this.cleanupTimerId = setTimeout(() => {
      if (gen === this.generation) {
        this.cleanupTransport();
      }
    }, 500);
  }

  private async sendSnapshot(gen: number): Promise<void> {
    if (!this.connection || this.closed || gen !== this.generation) return;

    try {
      const snapshot = await createSyncSnapshot();
      if (!this.connection || this.closed || gen !== this.generation) return;
      this.connection.send(JSON.stringify(snapshot));
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }
}
