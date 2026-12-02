import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useAuthenticatedApi } from "../AuthContext";
import { useDocumentTitle } from "../useDocumentTitle";

export const Route = createFileRoute("/knowledge/notes/$note/versions/$version")({
  component: WorkNoteSource,
});

type View = { status: "loading" | "missing" | "offline" } | { status: "ready"; markdown: string };
function WorkNoteSource() {
  const { note, version } = Route.useParams();
  const { authenticatedApi } = useAuthenticatedApi();
  const [view, setView] = useState<View>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useDocumentTitle("作業メモ");
  useEffect(() => {
    let active = true;
    let request = 0;
    async function load() {
      const current = ++request;
      setView({ status: "loading" });
      if (document.visibilityState === "hidden") return;
      try {
        const result = await authenticatedApi.readOwnWorkNote(note, version);
        if (active && current === request)
          setView(result ? { status: "ready", markdown: result.markdown } : { status: "missing" });
      } catch {
        if (active && current === request) setView({ status: "offline" });
      }
    }
    void load();
    document.addEventListener("visibilitychange", load);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", load);
    };
  }, [authenticatedApi, note, version, attempt]);
  return (
    <main style={{ maxWidth: "48rem", margin: "0 auto", padding: "2rem 1.25rem" }}>
      <h1>作業メモ</h1>
      {view.status === "ready" ? (
        <>
          <p>
            保存版 <code>{version}</code>
          </p>
          <article style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.7 }}>
            {view.markdown}
          </article>
        </>
      ) : (
        <div role="status">
          {view.status === "loading" ? (
            "出典を確認しています。"
          ) : view.status === "missing" ? (
            "この版は取り下げられたか、現在のアカウントでは開けません。"
          ) : (
            <>
              出典を読み込めませんでした。{" "}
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
