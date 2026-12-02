/** Source IDs come from the model. The native workspace resolves the author, original and version. */
export type WorkNoteProposal = {
  instructionSequence: number;
  directive: string;
  messageSequences: number[];
  markdown: string;
  experiences: unknown[];
  attachmentSelectors?: { sequence: number; id: string; version: string; location: string }[];
  mode?: "withdraw" | "feedback";
  review?: { section: string; generation: number };
  correction?: { note: string; baseVersion: string };
  separate?: boolean;
};
export type FixedWorkNote = {
  operation: string;
  note: string;
  version: string;
  baseVersion: string | null;
  markdown: string;
  experiences: unknown[];
  mode?: "withdraw" | "feedback";
  review?: { section: string; generation: number };
  instruction: { chat: string; message: string };
  messages: { ref: string; role: "user" | "assistant"; text: string; replyTo?: string }[];
  artifacts: { ref: string; version: string; location: string; text: string }[];
};
export type WorkWikiUse = { query: { scenes: string[]; topics: string[] }; signature: string };
export type WorkWikiRead = WorkWikiUse & { chat: number; from: number; through?: number };
export type WorkWikiRange = { from: number; through: number };
export function visibleWorkWikiMessage(
  message: { sequence: number; type: string; author?: { type: string } },
  ranges: readonly WorkWikiRange[],
): boolean {
  return (
    (message.type === "message" && message.author?.type === "user") ||
    !ranges.some((r) => message.sequence >= r.from && message.sequence <= r.through)
  );
}
export function* workWikiMessages<
  T extends { sequence: number; type: string; author?: { type: string } },
>(rows: Iterable<T>, ranges: readonly WorkWikiRange[]): IterableIterator<T> {
  for (const row of rows) if (visibleWorkWikiMessage(row, ranges)) yield row;
}
export type WorkNoteSaved = { note: string; version: string; generation: number };
export type WorkNoteOutboxRecord = {
  chat: number;
  operation: string;
  instruction: number;
  intent: string;
  draft?: FixedWorkNote;
  receipt?: WorkNoteSaved;
};
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const seq = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export function decodeWorkNoteProposal(raw: unknown): WorkNoteProposal {
  if (
    !record(raw) ||
    !seq(raw.instructionSequence) ||
    typeof raw.directive !== "string" ||
    !raw.directive.trim() ||
    !Array.isArray(raw.messageSequences) ||
    !raw.messageSequences.every(seq) ||
    typeof raw.markdown !== "string" ||
    !raw.markdown.trim() ||
    new TextEncoder().encode(raw.markdown).length > 32768 ||
    !Array.isArray(raw.experiences) ||
    (raw.mode === "withdraw" || raw.mode === "feedback"
      ? raw.experiences.length !== 0
      : !raw.experiences.length) ||
    Object.keys(raw).some(
      (k) =>
        ![
          "instructionSequence",
          "directive",
          "messageSequences",
          "markdown",
          "experiences",
          "attachmentSelectors",
          "correction",
          "separate",
          "mode",
          "review",
        ].includes(k),
    ) ||
    (raw.mode !== undefined && raw.mode !== "withdraw" && raw.mode !== "feedback") ||
    (raw.mode === "withdraw" && !raw.correction) ||
    (raw.mode === "feedback"
      ? raw.correction !== undefined ||
        !record(raw.review) ||
        typeof raw.review.section !== "string" ||
        !raw.review.section ||
        !seq(raw.review.generation) ||
        !raw.review.generation
      : raw.review !== undefined) ||
    (raw.separate !== undefined && typeof raw.separate !== "boolean") ||
    (raw.correction !== undefined &&
      (!record(raw.correction) ||
        typeof raw.correction.note !== "string" ||
        !raw.correction.note ||
        typeof raw.correction.baseVersion !== "string" ||
        !raw.correction.baseVersion)) ||
    (raw.attachmentSelectors !== undefined &&
      (!Array.isArray(raw.attachmentSelectors) ||
        !raw.attachmentSelectors.every(
          (s) =>
            record(s) &&
            seq(s.sequence) &&
            ["id", "version", "location"].every((k) => typeof s[k] === "string" && s[k].length),
        )))
  )
    throw new Error("Manager Knowledge invalid_input.");
  return raw as WorkNoteProposal;
}
export function isUnquotedDirective(message: string, directive: string): boolean {
  const unquoted = message.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|\x60[^\x60]*\x60/gu, " ");
  return unquoted.includes(directive.trim());
}
