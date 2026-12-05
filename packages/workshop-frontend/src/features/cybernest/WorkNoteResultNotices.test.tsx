// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkNoteNotice, WorkNoteResultCursor, WorkNoteResultPage } from "@gadgets/workshop-shared/api";
import { WorkNoteResultNotices } from "./WorkNoteResultNotices";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  confirmed: false, id: "owner",
  api: {
    readWorkNoteResults: vi.fn<(cursor: WorkNoteResultCursor | null) => Promise<WorkNoteResultPage>>(),
    resumeWorkNoteDelivery: vi.fn<(notice: WorkNoteNotice) => Promise<void>>(),
    dismissWorkNoteResult: vi.fn<(notice: WorkNoteNotice) => Promise<void>>(),
  },
}));
vi.mock("../../AuthContext", () => ({useAuthenticatedApi: () => ({
  authenticatedApi: state.api, currentUser: {id: state.id}, isCurrentUserConfirmed: state.confirmed,
})}));

let root: ReturnType<typeof createRoot> | undefined;
const host = document.createElement("div");
async function render() {
  root ??= createRoot(host);
  await act(async () => root!.render(createElement(WorkNoteResultNotices)));
}
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.resetAllMocks();
  state.confirmed = false;
  state.id = "owner";
});

it("recovers pending notices after confirmation and only resumes on the owner's click", async () => {
  const pending: WorkNoteNotice = {workspace: "work", workspaceTitle: "Notes", chat: 4, operation: "one", status: "pending"};
  state.api.readWorkNoteResults.mockResolvedValueOnce({items: [], next: {workspace: "work"}})
    .mockResolvedValueOnce({items: [pending], next: null})
    .mockResolvedValue({items: [{...pending, status: "saved"}], next: null});
  await render();
  expect(state.api.readWorkNoteResults).not.toHaveBeenCalled();
  state.confirmed = true;
  await render();
  expect(state.api.readWorkNoteResults.mock.calls).toEqual([[null], [{workspace: "work"}]]);
  expect(state.api.resumeWorkNoteDelivery).not.toHaveBeenCalled();
  const button = [...host.querySelectorAll("button")].find(element => element.textContent === "Resume delivery");
  expect(button).toBeDefined();
  await act(async () => button!.click());
  expect(state.api.resumeWorkNoteDelivery).toHaveBeenCalledWith(pending);
  expect(host.textContent).toContain("Work note saved");
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/workspace/work");
});

it("shows a capacity refusal arriving after an empty first scan and allows dismissal", async () => {
  const notice: WorkNoteNotice = {workspace: "work", chat: 2, operation: "denied", status: "quota_exceeded"};
  state.api.readWorkNoteResults.mockResolvedValueOnce({items: [], next: null})
    .mockResolvedValueOnce({items: [notice], next: null}).mockResolvedValue({items: [], next: null});
  state.confirmed = true;
  await render();
  expect(host.textContent).toBe("");
  await act(async () => { window.dispatchEvent(new Event("cybernest:work-note-results-changed")); });
  expect(host.textContent).toMatch(/storage limit/i);
  const dismiss = [...host.querySelectorAll("button")].find(button => button.textContent === "Dismiss");
  expect(dismiss).toBeDefined();
  await act(async () => dismiss!.click());
  expect(state.api.dismissWorkNoteResult).toHaveBeenCalledWith(notice);
  expect(host.textContent).toBe("");
});

it("updates a receipt beyond the first workspace while keeping the earlier result", async () => {
  const earlier: WorkNoteNotice = {workspace: "a", chat: 1, operation: "old", status: "saved"};
  const location = {workspace: "z", chat: 4, operation: "later"};
  const later: WorkNoteNotice = {...location, status: "invalid_input"};
  state.confirmed = true;
  state.api.readWorkNoteResults.mockImplementation(async cursor =>
    cursor?.target ? {items: [later], next: null} : {items: [earlier], next: {workspace: "b"}});
  await render();
  await act(async () => {
    window.dispatchEvent(new CustomEvent("cybernest:work-note-results-changed", {detail: location}));
  });
  expect(state.api.readWorkNoteResults.mock.calls).toEqual([
    [null], [{workspace: "z", target: {chat: 4, operation: "later"}}],
  ]);
  expect(host.textContent).toContain("Work note saved");
  expect(host.textContent).toContain("request was invalid");
  expect(host.textContent).toContain("More results");
});

it("checks a pending receipt while visible and stops once delivery is confirmed", async () => {
  vi.useFakeTimers();
  const pending: WorkNoteNotice = {workspace: "work", chat: 1, operation: "p", status: "pending"};
  state.confirmed = true;
  state.api.readWorkNoteResults.mockResolvedValueOnce({items: [pending], next: null})
    .mockResolvedValue({items: [{...pending, status: "saved"}], next: null});
  await render();
  expect(host.textContent).toContain("delivery is unconfirmed");
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(host.textContent).toContain("Work note saved");
  await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
  expect(state.api.readWorkNoteResults).toHaveBeenCalledTimes(2);
  expect(state.api.resumeWorkNoteDelivery).not.toHaveBeenCalled();
});

it("continues the polling round and retries a receipt after a temporary read failure", async () => {
  vi.useFakeTimers();
  state.confirmed = true;
  const pending: WorkNoteNotice = {workspace: "work", chat: 1, operation: "first", status: "pending"};
  const other: WorkNoteNotice = {...pending, operation: "second"};
  const targets: string[] = [];
  state.api.readWorkNoteResults.mockImplementation(async cursor => {
    if (!cursor?.target) return {items: [pending, other], next: null};
    targets.push(cursor.target.operation);
    if (targets.length === 1) throw new Error("Connection interrupted");
    const notice = cursor.target.operation === pending.operation ? pending : other;
    return {items: [{...notice, status: "saved"}], next: null};
  });
  await render();
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(targets).toEqual(["first", "second"]);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(targets).toEqual(["first", "second", "first"]);
  expect(host.textContent).not.toContain("unconfirmed");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
  expect(targets).toHaveLength(3);
  expect(state.api.resumeWorkNoteDelivery).not.toHaveBeenCalled();
});

it("retries a single failed read without waiting for the receipt list to change", async () => {
  vi.useFakeTimers();
  state.confirmed = true;
  const notice: WorkNoteNotice = {workspace: "work", chat: 1, operation: "one", status: "pending"};
  state.api.readWorkNoteResults.mockResolvedValueOnce({items: [notice], next: null})
    .mockRejectedValueOnce(new Error("Connection interrupted"))
    .mockResolvedValue({items: [{...notice, status: "saved"}], next: null});
  await render();
  for (const delay of [30_000, 60_000, 600_000]) {
    await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
  }
  expect(state.api.readWorkNoteResults).toHaveBeenCalledTimes(3);
  expect(host.textContent).toContain("Work note saved");
});

it("bounds automatic reads when a pending note still needs its owner's action", async () => {
  vi.useFakeTimers();
  state.confirmed = true;
  const pending: WorkNoteNotice = {workspace: "work", chat: 1, operation: "p", status: "pending"};
  state.api.readWorkNoteResults.mockResolvedValue({items: [pending], next: null});
  await render();
  for (const elapsed of [30_000, 60_000, 120_000, 600_000]) {
    await act(async () => { await vi.advanceTimersByTimeAsync(elapsed); });
  }
  expect(state.api.readWorkNoteResults).toHaveBeenCalledTimes(4);
  expect(state.api.resumeWorkNoteDelivery).not.toHaveBeenCalled();
});

it("ignores a late receipt from the previous owner and waits for the withdrawal result", async () => {
  let resolve!: (value: WorkNoteResultPage) => void;
  state.confirmed = true;
  state.api.readWorkNoteResults.mockImplementationOnce(() => new Promise(done => {resolve = done;}))
    .mockResolvedValue({items: [{workspace: "b", chat: 7, operation: "two", status: "withdrawal_pending", confirmation: {note: "my-note", version: "v1"}}], next: null});
  await render();
  state.id = "another-owner";
  await render();
  await act(async () => resolve({items: [{workspace: "a", chat: 1, operation: "one", status: "saved"}], next: null}));
  expect(host.textContent).toContain("Checking the withdrawal result");
  expect([...host.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Check again"]);
  expect(host.querySelector('a[href*="/knowledge/notes/my-note/versions/v1"]')?.textContent).toBe("Check withdrawal");
  expect(state.api.resumeWorkNoteDelivery).not.toHaveBeenCalled();
});
