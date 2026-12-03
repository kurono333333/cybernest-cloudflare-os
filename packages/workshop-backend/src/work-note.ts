import type { StoredChatMessage } from "./storage-schema/overseer-storage.js";

export type ImageRegion = {left:number;top:number;right:number;bottom:number};
export function validImageRegion(v:unknown):v is ImageRegion {
  if (!record(v)) return false;
  const {left,top,right,bottom}=v;
  return [left,top,right,bottom].every(n=>typeof n==="number" && Number.isInteger(n) && n>=0 && n<=10000) &&
    typeof left==="number" && typeof right==="number" && left<right && typeof top==="number" && typeof bottom==="number" && top<bottom;
}

/** Source IDs come from the model. The native workspace resolves the author, original and version. */
export type WorkNoteProposal = {
  instructionSequence: number;
  directive: string;
  messageSequences: number[];
  markdown: string;
  experiences: unknown[];
  attachmentSelectors?: { sequence: number; id: string; version: string; location: string; region?: ImageRegion; observation?:string }[];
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
  artifacts: { ref: string; version: string; location: string; text: string; image?: {mimeType:string;sha256:string;region:ImageRegion} }[];
};
export type WorkWikiUse = {query:{scenes:string[];topics:string[]};signature:string;material?:{source:{note:string;version:string;experience:string;url:string};text?:string;section?:string;status?:string;parts?:{key:string;kind:string;actor:string;ref:string;hash?:string}[]}};
export function workWikiQuote(
  material: NonNullable<WorkWikiUse["material"]>,
  part: { kind: string; actor: string; text: string },
  hash: string,
): Record<string, unknown> | undefined {
  if (!material.text?.includes(part.text)) return;
  const { note, version, experience } = material.source;
  if (material.section)
    return {
      kind: "wiki",
      ref: material.section,
      section: material.section,
      dependencies: [{ note, version }],
      quote: { note, version, experience, hash },
    };
  const lines = material.text.split("\n");
  const cited = material.parts?.find((p, i) => {
    if (p.kind !== part.kind || p.actor !== part.actor) return false;
    if (p.hash !== undefined) return p.hash === hash;
    // Older reads have no hash. Unambiguous original line boundaries can still identify a quote.
    return material.parts?.length === 1
      ? material.text === part.text
      : material.parts?.length === lines.length && lines[i] === part.text;
  });
  if (cited)
    return {
      kind: "recent",
      note,
      version,
      experience,
      part: cited.key,
      ref: cited.ref,
    };
}
export type WorkWikiRead = WorkWikiUse & { chat: number; from: number; through?: number };
export type WorkWikiRange = { from: number; through: number; retained?: Map<number,string[]> };
export function visibleWorkWikiMessage(
  message: { sequence: number; type: string; author?: { type: string } },
  ranges: readonly WorkWikiRange[],
): boolean {
  return (
    (message.type === "message" && message.author?.type === "user") ||
    !ranges.some((r) => message.sequence >= r.from && message.sequence <= r.through)
  );
}
export function readableWorkWikiMessage(row:StoredChatMessage,ranges:readonly WorkWikiRange[]):StoredChatMessage|undefined {
  if(visibleWorkWikiMessage(row,ranges))return row;
  const material=[...new Set(ranges.flatMap(r=>r.retained?.get(row.sequence)??[]))];
  if(!material.length)return;
  return {chatId:row.chatId,sequence:row.sequence,timestamp:row.timestamp,author:row.author,type:"message",message:material.join("\n\n")};
}
export function* workWikiMessages(rows:Iterable<StoredChatMessage>,ranges:readonly WorkWikiRange[]):IterableIterator<StoredChatMessage>{
  for(const row of rows){const visible=readableWorkWikiMessage(row,ranges);if(visible)yield visible;}
}
export type WorkNoteSaved = { note: string; version: string; generation: number };
export type WorkNoteOutboxRecord = {
  chat: number;
  operation: string;
  instruction: number;
  intent: string;
  withdrawalBase?: string;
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
            ["id", "version", "location"].every((k) => typeof s[k] === "string" && s[k].length) &&
            (s.region===undefined && s.observation===undefined || validImageRegion(s.region) && typeof s.observation==="string" && s.observation.trim().length>0 && s.observation.length<=2048),
        )))
  )
    throw new Error("Manager Knowledge invalid_input.");
  return raw as WorkNoteProposal;
}
export function isUnquotedDirective(message: string, directive: string): boolean {
  const unquoted = message.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|\x60[^\x60]*\x60/gu, " ");
  return unquoted.includes(directive.trim());
}
