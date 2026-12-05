import { expect, it, vi } from "vitest";
import type { AiChatMessage } from "@gadgets/workshop-shared/api";
import { retainedWikiExcerpts } from "../src/work-note.js";

const chatMessage = (sequence: number, who: "user" | "agent"): AiChatMessage => ({
  chatId: 1, sequence, author: {type: who, id: who, name: who}, timestamp: new Date(sequence),
  type: "message", message: "original",
});

it("keeps an authorized excerpt in the first affected assistant message, even if an earlier range has only user text", () => {
  const material = {text: "still current", source: {note: "a", version: "v", url: "/a", experience: "one"}};
  const rows = [chatMessage(3, "user"), chatMessage(4, "agent"), chatMessage(7, "agent"), chatMessage(8, "agent")];
  const load = vi.fn((from: number, before: number) =>
      rows.filter(message => from <= message.sequence && message.sequence < before));
  const ranges = [{from: 3, through: 3}, {from: 7, through: 8}];
  const reads = [{from: 1, material}, {from: 5, material}];
  expect(retainedWikiExcerpts(ranges, reads.slice(0, 1), 8, load)).toEqual([
    {sequence: 7, message: "Wiki\nstill current\n/a"},
  ]);
  load.mockClear();
  expect(retainedWikiExcerpts(ranges, reads, 8, load)).toEqual([
    {sequence: 7, message: "Wiki\nstill current\n/a"},
  ]);
  expect(load.mock.calls).toEqual([[3, 9]]);
});
