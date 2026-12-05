import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import type { WorkNoteWithdrawalIntent, WorkNoteWithdrawalStatus } from "@gadgets/workshop-shared/api";
import { useAuthenticatedApi } from "../AuthContext";
import { useDocumentTitle } from "../useDocumentTitle";

type Search = { workspace?: string; chat?: number; operation?: string };
export const Route = createFileRoute("/knowledge/notes/$note/versions/$version")({
  validateSearch: (raw: Record<string, unknown>): Search => {
    const chat =
      typeof raw.chat === "number"
        ? raw.chat
        : typeof raw.chat === "string" && /^\d+$/u.test(raw.chat)
          ? Number(raw.chat)
          : -1;
    if (
      typeof raw.workspace === "string" &&
      typeof raw.operation === "string" &&
      Number.isSafeInteger(chat) &&
      chat >= 0
    )
      return { workspace: raw.workspace, operation: raw.operation, chat };
    return {};
  },
  component: WorkNoteSource,
});

type View =
  | { status: "loading" | "missing" | "offline" | Exclude<WorkNoteWithdrawalStatus, "ready"> }
  | { status: "ready"; markdown: string; experiences: {ref:string;start:number}[] };
function WorkNoteSource() {
  const { note, version } = Route.useParams();
  const { workspace, chat, operation } = Route.useSearch();
  const intent =
    workspace && operation && chat !== undefined
      ? { workspace, chat, operation, note, version }
      : undefined;
  return (
    <Source
      key={JSON.stringify([note, version, workspace, chat, operation])}
      note={note}
      version={version}
      intent={intent}
    />
  );
}

function Source({
  note,
  version,
  intent,
}: {
  note: string;
  version: string;
  intent?: WorkNoteWithdrawalIntent;
}) {
  const { authenticatedApi } = useAuthenticatedApi();
  const [view, setView] = useState<View>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const sequence = useRef(0);
  const submitting = useRef(false);
  useDocumentTitle("作業メモ");
  const { workspace, chat, operation } = intent ?? {};
  useEffect(() => {
    let active = true;
    async function load() {
      if (submitting.current) return;
      const current = ++sequence.current;
      const show = (value: View) => {
        if (active && current === sequence.current) setView(value);
      };
      show({ status: "loading" });
      if (document.visibilityState === "hidden") return;
      try {
        if (workspace && operation && chat !== undefined) {
          const state = await authenticatedApi.workNoteWithdrawal(
            { workspace, chat, operation, note, version },
            false,
          );
          if (state !== "ready") {
            show({ status: state });
            return;
          }
        }
        const result = await authenticatedApi.readOwnWorkNote(note, version);
        show(
          result
            ? { status: "ready", markdown: result.markdown, experiences: result.experiences ?? [] }
            : { status: workspace ? "conflict" : "missing" },
        );
      } catch {
        show({ status: "offline" });
      }
    }
    void load();
    document.addEventListener("visibilitychange", load);
    return () => {
      active = false;
      sequence.current++;
      document.removeEventListener("visibilitychange", load);
    };
  }, [authenticatedApi, note, version, workspace, chat, operation, attempt]);
  useEffect(() => {
    if(view.status!=="ready" || !window.location.hash) return;
    let ref:string;
    try {ref=decodeURIComponent(window.location.hash.slice(1));} catch {return;}
    if(view.experiences.some(e=>e.ref===ref)) document.getElementById(ref)?.scrollIntoView?.({block:"nearest"});
  },[view]);
  async function confirm() {
    if (!intent || submitting.current) return;
    submitting.current = true;
    const current = ++sequence.current;
    setView({ status: "loading" });
    try {
      const status = await authenticatedApi.workNoteWithdrawal(intent, true);
      if (current !== sequence.current) return;
      if (status === "ready") setAttempt((n) => n + 1);
      else setView({ status });
    } catch {
      if (current === sequence.current) setView({ status: "offline" });
    } finally {
      submitting.current = false;
    }
  }
  return (
    <main style={{ maxWidth: "48rem", margin: "0 auto", padding: "2rem 1.25rem" }}>
      <h1>作業メモ</h1>
      {(view.status === "ready" || view.status === "pending" || view.status === "withdrawn") && (
        <p>
          対象メモ <code>{note}</code> ／ 保存版 <code>{version}</code>
        </p>
      )}
      {view.status === "ready" && (
        <>
          <article style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.7 }}>
            {view.markdown.slice(0,view.experiences[0]?.start ?? view.markdown.length)}
            {view.experiences.map((e,i)=><span key={e.ref} id={e.ref}>{view.markdown.slice(e.start,view.experiences[i+1]?.start)}</span>)}
          </article>
          {intent && (
            <section aria-labelledby="withdraw-heading">
              <h2 id="withdraw-heading">このメモを取り下げますか？</h2>
              <p>
                このメモの全版の本文と、これだけを根拠にしたWikiの節が開けなくなります。元の会話・成果物と、SurrealDB・R2の保全用コピーは残ります。配送中はOSの作業領域にも原稿が残ります。
              </p>
              <p>
                取り下げは取り消せません。もう一度使うときは、チャットで新しいメモとして記録を指示してください。
              </p>
              <button type="button" onClick={() => void confirm()}>
                このメモを取り下げる
              </button>
            </section>
          )}
        </>
      )}
      {view.status !== "ready" && (
        <div role="status">
          {view.status === "loading" && "確認しています。"}
          {view.status === "withdrawn" &&
            "取り下げ済みです。再び使う場合は、チャットで新しいメモとして記録を指示してください。"}
          {view.status === "conflict" &&
            "この版は現在の対象と一致しません。チャットで最新の版を確認してください。"}
          {view.status === "integrity_error" && "取り下げ対象のメモを検証できませんでした。"}
          {view.status === "quota_exceeded" && "保存容量の上限に達し、取り下げを記録できませんでした。"}
          {view.status === "invalid_input" && "取り下げの指示を処理できませんでした。チャットで対象のメモを確認してください。"}
          {view.status === "missing" && "この版は現在のアカウントでは開けません。"}
          {view.status === "pending" && (
            <>
              取り下げを受け付けました。{" "}
              <button type="button" onClick={() => void confirm()}>
                完了を確認
              </button>
            </>
          )}
          {view.status === "offline" && (
            <>
              接続を確認できませんでした。{" "}
              <button type="button" onClick={() => setAttempt((n) => n + 1)}>
                再試行
              </button>
            </>
          )}
        </div>
      )}
    </main>
  );
}
