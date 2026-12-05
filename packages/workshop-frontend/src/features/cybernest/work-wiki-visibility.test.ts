import { expect, it } from "vitest";
import type { AiChatMessage } from "@gadgets/workshop-shared/api";
import { visibleWikiChatMessage } from "@gadgets/workshop-shared/api";

it("applies the current Wiki visibility even to an older page arriving after reconnect", () => {
  const agent = {type: "agent", id: "a", name: "Agent"} as const;
  const row: AiChatMessage = {chatId: 1, sequence: 2, timestamp: new Date(0),
    type: "message", message: "previous combined answer", author: agent};
  const visibility = {ranges: [{from: 1, through: 3}], retained: [{sequence: 1, message: "still readable"}]};
  expect(visibleWikiChatMessage(row, visibility)).toBeUndefined();
  expect(visibleWikiChatMessage({...row, sequence: 1}, visibility)).toMatchObject({message: "still readable"});
  const ownerMessage = {...row, author: {type: "user" as const, id: "u", name: "Owner"}};
  expect(visibleWikiChatMessage(ownerMessage, visibility)).toBe(ownerMessage);
  expect(visibleWikiChatMessage({...row, sequence: 4}, visibility)).toMatchObject({message: row.message});
});
