// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import type { AuthenticatedApi, DefaultWorkspaceState } from "@gadgets/workshop-shared/api";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => {
  const listModels = vi.fn<() => Promise<never[]>>(async () => []);
  const newWorkspace = vi.fn<() => never>();
  const defaultWorkspace = vi.fn<AuthenticatedApi["defaultWorkspace"]>().mockResolvedValue(null);
  const inspectDefaultWorkspace = vi.fn<AuthenticatedApi["inspectDefaultWorkspace"]>()
    .mockResolvedValue({ status: "empty" });
  return {
    inspectDefaultWorkspace,
    addToast: vi.fn<(toast: unknown) => void>(),
    authenticatedApi: { listModels, newWorkspace, defaultWorkspace, inspectDefaultWorkspace },
    currentUser: { id: "user-a", name: "User A" },
    listModels,
    navigate: vi.fn<(options: unknown) => void>(),
    rpcContext: null as { mode: 'cybernest' } | null,
    newWorkspace,
    defaultWorkspace,
    seeds: [] as Array<{ text?: string; nonce?: number }>,
    draftStorageKeys: [] as Array<string | undefined>,
  };
});

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => testState.navigate,
}));

vi.mock("@cloudflare/kumo", () => ({
  useKumoToastManager: () => ({ add: testState.addToast }),
}));

vi.mock("./AuthContext", () => ({
  useAuthenticatedApi: () => ({
    authenticatedApi: testState.authenticatedApi,
    currentUser: testState.currentUser,
    isCurrentUserConfirmed: true,
  }),
}));

vi.mock("./RpcContext", () => ({
  useRpcContext: () => testState.rpcContext,
}));

vi.mock("./features/chat/composer/ChatComposer", () => ({
  ChatComposer: ({ seedText, seedNonce, draftStorageKey }: {
    seedText?: string;
    seedNonce?: number;
    draftStorageKey?: string;
  }) => {
    testState.seeds.push({ text: seedText, nonce: seedNonce });
    testState.draftStorageKeys.push(draftStorageKey);
    return <textarea aria-label="Prompt" readOnly value={seedText ?? ""} />;
  },
}));

vi.mock("./components/MeshBackground", () => ({ default: () => null }));
vi.mock("./components/AppShell/HomeTaskSuggestions", () => ({ default: () => null }));
vi.mock("./features/deployment-updates/UpdateAvailableNotice", () => ({ UpdateAvailableNotice: () => null }));
vi.mock("./useDocumentTitle", () => ({ useDocumentTitle: () => {} }));

import { HomePageContent } from "./routes/index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Home prompt route flow", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    testState.rpcContext = null;
    testState.defaultWorkspace.mockReset().mockResolvedValue(null);
    testState.inspectDefaultWorkspace.mockReset().mockResolvedValue({ status: "empty" });
    testState.authenticatedApi = {
      listModels: testState.listModels,
      newWorkspace: testState.newWorkspace,
      defaultWorkspace: testState.defaultWorkspace,
      inspectDefaultWorkspace: testState.inspectDefaultWorkspace,
    };
    sessionStorage.clear();
    localStorage.clear();
    testState.seeds.length = 0;
    testState.draftStorageKeys.length = 0;
    vi.clearAllMocks();
  });

  async function mountCybernestHome() {
    testState.rpcContext = { mode: 'cybernest' };
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<HomePageContent />));
  }

  it("seeds the composer once, clears route state, and does not create a workspace", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<HomePageContent prompt="Create a daily brief." />));

    expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Prompt"]')?.value).toBe(
      "Create a daily brief.",
    );
    expect(Math.max(...testState.seeds.map(({ nonce }) => nonce ?? 0))).toBe(1);
    expect(testState.navigate).toHaveBeenCalledWith({ to: "/", search: {}, replace: true });
    expect(testState.newWorkspace).not.toHaveBeenCalled();
    expect(testState.draftStorageKeys).toContain("gadgets:composer-draft:v1:user-a:home");
  });

  it("only observes and redirects to an existing default workspace", async () => {
    testState.inspectDefaultWorkspace.mockResolvedValue({ status: "ready", id: "workspace-existing" });
    await mountCybernestHome();

    expect(testState.inspectDefaultWorkspace).toHaveBeenCalledExactlyOnceWith();
    expect(testState.defaultWorkspace).not.toHaveBeenCalled();
    expect(testState.navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/workspace/$id',
      params: { id: 'workspace-existing' },
      search: {},
    });
  });

  it("prepares only after an explicit action and dispatches prepare once", async () => {
    testState.defaultWorkspace.mockResolvedValueOnce('workspace-prepared');
    await mountCybernestHome();

    const prepareButton = container!.querySelector<HTMLButtonElement>('button');
    expect(prepareButton?.textContent).toBe('Prepare workspace');
    await act(async () => {
      prepareButton!.click();
      prepareButton!.click();
    });

    expect(testState.inspectDefaultWorkspace).toHaveBeenCalledExactlyOnceWith();
    expect(testState.defaultWorkspace).toHaveBeenCalledExactlyOnceWith('prepare');
    expect(testState.navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/workspace/$id',
      params: { id: 'workspace-prepared' },
      search: {},
    });
  });

  it("offers observation only when storage cannot choose a workspace", async () => {
    testState.inspectDefaultWorkspace.mockResolvedValueOnce({ status: 'unknown' });
    await mountCybernestHome();
    expect(container!.querySelector('[role="alert"]')).toBeTruthy();
    expect(container!.textContent).not.toContain('Prepare workspace');
    expect(testState.defaultWorkspace).not.toHaveBeenCalled();
  });

  it("observes after an uncertain prepare and never prepares again", async () => {
    testState.defaultWorkspace.mockRejectedValueOnce(new Error('prepare response lost'));
    await mountCybernestHome();

    await act(async () => container!.querySelector<HTMLButtonElement>('button')!.click());
    expect(container!.querySelector('[role="alert"]')?.textContent).toMatch(/Check again/);
    expect(testState.inspectDefaultWorkspace).toHaveBeenCalledTimes(2);
    expect(testState.defaultWorkspace).toHaveBeenCalledExactlyOnceWith('prepare');

    await act(async () => container!.querySelector<HTMLButtonElement>('button')!.click());
    expect(testState.inspectDefaultWorkspace).toHaveBeenCalledTimes(3);
    expect(testState.defaultWorkspace).toHaveBeenCalledExactlyOnceWith('prepare');
    expect(testState.navigate).not.toHaveBeenCalled();
  });

  it("ignores an older root's delayed observe after a newer root takes over", async () => {
    const previousInspection = Promise.withResolvers<DefaultWorkspaceState>();
    testState.inspectDefaultWorkspace.mockReturnValueOnce(previousInspection.promise);
    await mountCybernestHome();

    const newInspect = vi.fn<AuthenticatedApi["inspectDefaultWorkspace"]>().mockResolvedValue({ status: "empty" });
    testState.authenticatedApi = { ...testState.authenticatedApi, inspectDefaultWorkspace: newInspect };
    await act(async () => root!.render(<HomePageContent />));
    expect(newInspect).toHaveBeenCalledExactlyOnceWith();

    await act(async () => previousInspection.resolve({ status: 'ready', id: 'workspace-from-old-root' }));

    expect(testState.navigate).not.toHaveBeenCalled();
    expect(container!.textContent).toContain('No workspace is ready yet.');
  });

  it("lets only the newest overlapping observe navigate", async () => {
    const first = Promise.withResolvers<DefaultWorkspaceState>();
    const second = Promise.withResolvers<DefaultWorkspaceState>();
    testState.inspectDefaultWorkspace
      .mockRejectedValueOnce(new Error('initial observation unavailable'))
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    await mountCybernestHome();

    const checkButton = container!.querySelector<HTMLButtonElement>('button');
    expect(checkButton?.textContent).toBe('Check workspace');
    await act(async () => {
      checkButton!.click();
      checkButton!.click();
    });

    await act(async () => second.resolve({ status: 'ready', id: 'workspace-from-newest-observe' }));
    await act(async () => first.resolve({ status: 'ready', id: 'workspace-from-stale-observe' }));

    expect(testState.navigate).toHaveBeenCalledExactlyOnceWith({
      to: '/workspace/$id',
      params: { id: 'workspace-from-newest-observe' },
      search: {},
    });
  });

  it("ignores a prepared workspace returned late by a replaced root", async () => {
    const prepared = Promise.withResolvers<string | null>();
    testState.defaultWorkspace.mockReturnValueOnce(prepared.promise);
    await mountCybernestHome();
    await act(async () => container!.querySelector<HTMLButtonElement>('button')!.click());

    const newInspect = vi.fn<AuthenticatedApi["inspectDefaultWorkspace"]>().mockResolvedValue({ status: "empty" });
    testState.authenticatedApi = { ...testState.authenticatedApi, inspectDefaultWorkspace: newInspect };
    await act(async () => root!.render(<HomePageContent />));
    await act(async () => prepared.resolve('workspace-from-old-prepare'));

    expect(testState.defaultWorkspace).toHaveBeenCalledExactlyOnceWith('prepare');
    expect(newInspect).toHaveBeenCalledExactlyOnceWith();
    expect(container!.querySelector('[role="alert"]')).toBeTruthy();
    expect(container!.textContent).not.toContain('Prepare workspace');
    expect(testState.navigate).not.toHaveBeenCalled();
  });
});
