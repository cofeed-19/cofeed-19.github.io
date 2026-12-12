import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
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
        queryClient.invalidateQueries({ queryKey: ["feeds"] });
        queryClient.invalidateQueries({ queryKey: ["favorites"] });
      }
    },
    [queryClient]
  );

  useEffect(() => {
    return () => sessionRef.current?.close();
  }, []);

  useEffect(() => {
    if (status.phase === "synced") {
      sessionRef.current?.close();
      sessionRef.current = null;
    }
  }, [status.phase]);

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
          <button onClick={reset}>Cancel</button>
        </div>
      )}

      {mode === "join" && status.phase === "connecting" && (
        <div className={Styles.status}>
          <p>Connecting to the other device...</p>
          <button onClick={reset}>Cancel</button>
        </div>
      )}

      {status.phase === "connected" && (
        <p className={Styles.status}>Connected. Exchanging feeds...</p>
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
