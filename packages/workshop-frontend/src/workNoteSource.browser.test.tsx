import type { AuthenticatedApi } from "@gadgets/workshop-shared/api";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { Route } from "./routes/knowledge.notes.$note.versions.$version";

const api = vi.hoisted(() => ({
  readOwnWorkNote: vi.fn<AuthenticatedApi["readOwnWorkNote"]>(),
  workNoteWithdrawal: vi.fn<AuthenticatedApi["workNoteWithdrawal"]>(),
}));
vi.mock("./AuthContext", () => ({ useAuthenticatedApi: () => ({ authenticatedApi: api }) }));
const source = { note: "map", version: "map-1" };
const location = { workspace: "owner-workspace", chat: 8, operation: "withdraw-map" };
const body = "地名を隠さないよう字幕は画面下部に置いた。";
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.spyOn(Route, "useParams").mockReturnValue(source);
  vi.spyOn(Route, "useSearch").mockReturnValue(location);
  api.readOwnWorkNote.mockReset().mockResolvedValue({ ...source, markdown: body, generation: 1 });
  api.workNoteWithdrawal.mockReset();
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function show() {
  const Component = Route.options.component!;
  await act(async () => root.render(createElement(Component)));
}
it("opens the exact experience fragment supplied by the authenticated source view",async()=>{
  vi.mocked(Route.useSearch).mockReturnValue({});
  const ref="字幕の判断",extra="別の判断。";
  api.readOwnWorkNote.mockResolvedValue({...source,markdown:extra+body,experiences:[{ref:"other",start:0},{ref,start:extra.length}],generation:2});
  const prior=window.location.href;
  try{
    window.history.replaceState(null,"","#"+encodeURIComponent(ref));
    await show();
    await expect.element(page.getByText(body,{exact:true})).toBeVisible();
    expect(document.getElementById(decodeURIComponent(window.location.hash.slice(1)))?.textContent).toBe(body);
  }finally{window.history.replaceState(null,"",prior);}
});

it("shows the withdrawal scope and sends the frozen operation only on owner confirmation", async () => {
  let finish!: () => void;
  const accepted = new Promise<"withdrawn">((resolve) => {
    finish = () => resolve("withdrawn");
  });
  api.workNoteWithdrawal.mockImplementation(async (_input: unknown, confirm: boolean) =>
    confirm ? accepted : "ready",
  );
  await show();
  await expect.element(page.getByText(body)).toBeVisible();
  const submit = page.getByRole("button", { name: "このメモを取り下げる" });
  await expect.element(submit).toBeVisible();
  await expect.element(page.getByText(/SurrealDB・R2の保全用コピー/)).toBeVisible();
  await expect.element(page.getByText(/取り下げは取り消せません/)).toBeVisible();
  expect(api.workNoteWithdrawal.mock.calls.map(([, confirm]) => confirm)).toEqual([false]);
  await act(async () => userEvent.click(submit));
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(api.readOwnWorkNote).toHaveBeenCalledTimes(1);
  await act(async () => {
    finish();
    await accepted;
  });
  await expect.element(page.getByText(/取り下げ済みです/)).toBeVisible();
  expect(api.workNoteWithdrawal).toHaveBeenLastCalledWith({ ...source, ...location }, true);
  expect(container.textContent).not.toContain(body);
});
it("opens a completed withdrawal without fetching any original Markdown", async () => {
  api.workNoteWithdrawal.mockResolvedValue("withdrawn");
  await show();
  await expect.element(page.getByText(/取り下げ済みです/)).toBeVisible();
  expect(api.readOwnWorkNote).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain(body);
});
