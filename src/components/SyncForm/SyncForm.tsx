import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Feed } from "../../models";
import { SyncSession, SyncStatus } from "../../services/syncService";
import Styles from "./SyncForm.module.css";

export function SyncForm() {
  const queryClient = useQueryClient();
  const sessionRef = useRef<SyncSession | null>(null);
  const [joinCode, setJoinCode] = useState("");
  const [mode, setMode] = useState<"idle" | "host" | "join">("idle");
  const [status, setStatus] = useState<SyncStatus>({ phase: "idle" });

  const onStatus = useCallback(
    (nextStatus: SyncStatus) => {
      setStatus(nextStatus);
      if (nextStatus.phase === "synced") {
        void (async () => {
          await queryClient.cancelQueries({ queryKey: ["feed"] });
          for (const mergedFeed of nextStatus.summary.mergedFeeds) {
            queryClient.setQueryData<Feed>(
              ["feed", mergedFeed.url],
              (cached) =>
                cached
                  ? {
                      ...cached,
                      visited: { ...cached.visited, ...mergedFeed.visited },
                      priority: mergedFeed.priority,
                    }
                  : cached
            );
          }
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: ["feeds"] }),
            queryClient.invalidateQueries({ queryKey: ["favorites"] }),
            queryClient.invalidateQueries({ queryKey: ["feed"] }),
          ]);
        })();
      }
    },
    [queryClient]
  );

  useEffect(() => {
    return () => sessionRef.current?.close();
  }, []);

  function startHost() {
    sessionRef.current?.close();
    const session = new SyncSession(onStatus);
    sessionRef.current = session;
    setMode("host");
    session.host();
  }

  function startJoin() {
    const code = joinCode.trim();
    if (!code) return;

    sessionRef.current?.close();
    const session = new SyncSession(onStatus);
    sessionRef.current = session;
    setMode("join");
    session.join(code);
  }

  function confirmSync() {
    sessionRef.current?.confirm();
  }

  function cancelSync() {
    sessionRef.current?.cancel();
    sessionRef.current = null;
    setStatus({ phase: "idle" });
    setMode("idle");
    setJoinCode("");
  }

  function reset() {
    sessionRef.current?.close();
    sessionRef.current = null;
    setStatus({ phase: "idle" });
    setMode("idle");
    setJoinCode("");
  }

  return (
    <details className={Styles.form}>
      <summary>Sync devices</summary>
      <p>
        Sync feeds and favorites directly between two browsers using WebRTC.
        Both devices must be online at the same time and have this page open.
      </p>

      {mode === "idle" && (
        <>
          <p>Start on one device and connect from the other.</p>
          <div className={Styles.actions}>
            <button onClick={startHost}>Create sync code</button>
          </div>
          <div className={Styles.joinForm}>
            <input
              type="text"
              value={joinCode}
              onChange={(event) => setJoinCode(event.target.value)}
              placeholder="Paste sync code"
              aria-label="Sync code"
            />
            <button onClick={startJoin} disabled={!joinCode.trim()}>
              Connect
            </button>
          </div>
        </>
      )}

      {mode === "host" && status.phase === "waiting" && (
        <div className={Styles.status}>
          <p>Share this code with the other device:</p>
          <input
            className={Styles.code}
            type="text"
            value={status.code}
            readOnly
            onFocus={(event) => event.target.select()}
            aria-label="Generated sync code"
          />
          <p>Waiting for the other device to connect...</p>
          <button onClick={cancelSync}>Cancel</button>
        </div>
      )}

      {mode === "join" && status.phase === "connecting" && (
        <div className={Styles.status}>
          <p>Connecting to the other device...</p>
          <button onClick={cancelSync}>Cancel</button>
        </div>
      )}

      {status.phase === "verifying" && (
        <div className={Styles.status}>
          <p>Compare this verification code on both devices before syncing:</p>
          <p className={Styles.code} data-testid="verification-code">
            {status.verificationCode}
          </p>
          {status.confirmedByLocal ? (
            <p>Waiting for the other device to confirm...</p>
          ) : (
            <p>
              {status.confirmedByPeer
                ? "The other device confirmed. Confirm here to start syncing."
                : "No data is sent until both devices confirm."}
            </p>
          )}
          <div className={Styles.actions}>
            {!status.confirmedByLocal && (
              <button onClick={confirmSync}>Confirm &amp; Sync</button>
            )}
            <button onClick={cancelSync}>Cancel</button>
          </div>
        </div>
      )}

      {status.phase === "syncing" && (
        <div className={Styles.status}>
          <p>Connected. Exchanging feeds...</p>
          <button onClick={cancelSync}>Cancel</button>
        </div>
      )}

      {status.phase === "synced" && (
        <div className={Styles.status}>
          <p>Sync complete.</p>
          <p>
            Added {status.summary.addedFeeds} feeds, updated{" "}
            {status.summary.updatedFeeds} feeds, added{" "}
            {status.summary.addedFavorites} favorites.
          </p>
          <button onClick={reset}>Done</button>
        </div>
      )}

      {status.phase === "error" && (
        <div className={Styles.status}>
          <p className={Styles.error}>{status.message}</p>
          <button onClick={reset}>Try again</button>
        </div>
      )}
    </details>
  );
}
