import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { WorkNoteNotice, WorkNoteResultCursor, WorkNoteResultLocation } from "@gadgets/workshop-shared/api";
import { WORK_NOTE_RESULTS_CHANGED } from "./workNoteResultsEvent";
import { useAuthenticatedApi } from "../../AuthContext";

const labels: Record<WorkNoteNotice["status"], string> = {
  saved: "Work note saved", withdrawn: "Work note withdrawn", feedback: "Wiki feedback recorded",
  conflict: "The note changed before this request completed",
  integrity_error: "The note could not be verified",
  quota_exceeded: "Work note storage limit reached", invalid_input: "The work note request was invalid",
  pending: "Work note delivery is unconfirmed", awaiting_confirmation: "Withdrawal awaits your confirmation",
  withdrawal_pending: "Checking the withdrawal result", unavailable: "The save result is temporarily unavailable",
};

export function WorkNoteResultNotices() {
  const { authenticatedApi, currentUser, isCurrentUserConfirmed } = useAuthenticatedApi();
  return isCurrentUserConfirmed && currentUser ? <OwnerResults key={currentUser.id} api={authenticatedApi} /> : null;
}

const resultKey = ({workspace, chat, operation}: WorkNoteResultLocation) =>
  JSON.stringify([workspace, chat, operation]);

const needsFollowUp = (notice: WorkNoteNotice) =>
  notice.status === "pending" || notice.status === "withdrawal_pending" || notice.status === "unavailable";

function OwnerResults({api}: {api: ReturnType<typeof useAuthenticatedApi>["authenticatedApi"]}) {
  const [notices, setNotices] = useState<WorkNoteNotice[]>([]);
  const [next, setNext] = useState<WorkNoteResultCursor | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const visible = useRef(new Map<string, WorkNoteNotice>());
  const epoch = useRef(0);
  const queue = useRef(Promise.resolve());
  const [pollCycle, restartPolling] = useReducer((cycle: number) => cycle + 1, 0);
  const hasPending = notices.some(needsFollowUp);

  // Serialize page reads, live changes and user actions so an older result cannot undo a newer one.
  const run = useCallback((task: (current: () => boolean) => Promise<void>) => {
    const start = epoch.current;
    const current = () => start === epoch.current;
    queue.current = queue.current.then(async () => {
      if (!current()) return;
      setBusy(true);
      try {
        await task(current);
        if (current()) setFailed(false);
      } catch {
        if (current()) setFailed(true);
      } finally {
        if (current()) setBusy(false);
      }
    });
    return queue.current;
  }, []);

  const readExact = useCallback(async (location: WorkNoteResultLocation) => {
    const {workspace, chat, operation} = location;
    const page = await api.readWorkNoteResults({workspace, target: {chat, operation}});
    return page.items.find(item => resultKey(item) === resultKey(location));
  }, [api]);

  const refreshOne = useCallback(async (location: WorkNoteResultLocation, current: () => boolean) => {
    const notice = await readExact(location);
    if (!current()) return;
    const key = resultKey(location);
    if (notice) visible.current.set(key, notice);
    else visible.current.delete(key);
    setNotices([...visible.current.values()]);
  }, [readExact]);

  const readPage = useCallback(async (cursor: WorkNoteResultCursor | null, current: () => boolean) => {
    let position = cursor;
    while (current()) {
      const page = await api.readWorkNoteResults(position);
      if (!current()) return;
      if (!page.items.length && page.next) {
        position = page.next;
        continue;
      }
      const updated = cursor ? new Map(visible.current) : new Map<string, WorkNoteNotice>();
      for (const notice of page.items) updated.set(resultKey(notice), notice);
      // On reconnect, also reconcile notices previously shown from later pages.
      if (!cursor && page.next) {
        for (const [key, location] of visible.current) {
          if (updated.has(key)) continue;
          const notice = await readExact(location);
          if (!current()) return;
          if (notice) updated.set(key, notice);
        }
      }
      visible.current = updated;
      setNotices([...updated.values()]);
      setNext(page.next);
      return;
    }
  }, [api, readExact]);

  useEffect(() => {
    const refresh = (event?: Event) => {
      restartPolling();
      const location = event instanceof CustomEvent ? event.detail as WorkNoteResultLocation | undefined : undefined;
      void run(current => location ? refreshOne(location, current) : readPage(null, current));
    };
    window.addEventListener(WORK_NOTE_RESULTS_CHANGED, refresh);
    refresh();
    return () => {
      window.removeEventListener(WORK_NOTE_RESULTS_CHANGED, refresh);
      epoch.current++;
      queue.current = Promise.resolve();
    };
  }, [readPage, refreshOne, run]);

  useEffect(() => {
    if (!hasPending) return;
    const delays = [30_000, 60_000, 120_000] as const;
    let active = true;
    let timer: number;
    function schedule(attempt: number) {
      const delay = delays[attempt];
      if (!active || delay === undefined) return;
      timer = window.setTimeout(async () => {
        if (document.visibilityState !== "visible") return;
        await run(async current => {
          let readFailed = false;
          for (const notice of visible.current.values()) {
            if (!active || !current() || document.visibilityState !== "visible") return;
            if (!needsFollowUp(notice)) continue;
            try {
              await refreshOne(notice, current);
            } catch {
              readFailed = true;
            }
          }
          if (readFailed) throw new Error("Could not read one or more work note results");
        });
        schedule(attempt + 1);
      }, delay);
    }
    schedule(0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [hasPending, pollCycle, refreshOne, run]);

  function load(cursor: WorkNoteResultCursor | null = null) {
    restartPolling();
    return run(current => readPage(cursor, current));
  }

  function act(notice: WorkNoteNotice, resume: boolean) {
    restartPolling();
    return run(async current => {
      if (resume) await api.resumeWorkNoteDelivery(notice);
      else await api.dismissWorkNoteResult(notice);
      if (current()) await readPage(null, current);
    });
  }

  if (!notices.length && !failed && !next) return null;
  return <aside aria-label="Work note results" className="fixed bottom-4 right-4 z-50 max-h-64 max-w-sm overflow-auto rounded-lg border border-kumo-line bg-kumo-base p-3 shadow-lg">
    <h2 className="font-semibold">Work note results</h2>
    <ul>{notices.map(notice => {
      const confirmation = notice.confirmation;
      return <li key={resultKey(notice)} className="my-2">
        <p>{labels[notice.status]} · <a className="underline" href={`/workspace/${encodeURIComponent(notice.workspace)}`}>{notice.workspaceTitle || "Workspace"}</a> · Chat {notice.chat}</p>
        {confirmation ? <a className="underline" href={`/knowledge/notes/${encodeURIComponent(confirmation.note)}/versions/${encodeURIComponent(confirmation.version)}?${new URLSearchParams({workspace:notice.workspace,chat:String(notice.chat),operation:notice.operation})}`}>{notice.status === "withdrawal_pending" ? "Check withdrawal" : "Review withdrawal"}</a>
        : notice.status === "pending" ? <button disabled={busy} onClick={() => void act(notice, true)}>Resume delivery</button>
        : notice.status === "withdrawal_pending" || notice.status === "unavailable" ? null
        : <button disabled={busy} onClick={() => void act(notice, false)}>Dismiss</button>}
      </li>;
    })}</ul>
    {failed && <p role="alert">Could not check work note results.</p>}
    <button disabled={busy} onClick={() => void load()}>Check again</button>
    {next && <button className="ml-3" disabled={busy} onClick={() => void load(next)}>More results</button>}
  </aside>;
}
