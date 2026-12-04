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
export type WorkNotePart = {
  text: string;
  kind: string;
  actor: string;
  sources: Record<string, unknown>[];
};
type WikiMaterial = NonNullable<WorkWikiUse["material"]>;
function quoteOrigin(material: WikiMaterial, hash: string) {
  const { note, version, experience } = material.source;
  return { note, version, experience, hash };
}
function workWikiQuotes(
  material: WikiMaterial,
  part: WorkNotePart,
  hash: string,
): Record<string, unknown>[] | undefined {
  const { note, version, experience } = material.source;
  if (material.section) {
    return [
      {
        kind: "wiki",
        ref: material.section,
        section: material.section,
        dependencies: [{ note, version }],
        quote: quoteOrigin(material, hash),
      },
    ];
  }

  const parts = material.parts;
  if (!parts?.length) return;
  const lines = material.text?.split("\n");
  const quotes = [];
  for (const [index, candidate] of parts.entries()) {
    if (candidate.kind !== part.kind || candidate.actor !== part.actor) continue;
    if (candidate.hash === undefined) {
      // Legacy reads only identify individual parts when their original line boundaries survive.
      if (parts.length > 1 && parts.length !== lines?.length) return;
      if ((parts.length === 1 ? material.text : lines?.[index]) !== part.text) continue;
    } else if (candidate.hash !== hash) continue;
    quotes.push({
      kind: "recent",
      note,
      version,
      experience,
      part: candidate.key,
      ref: candidate.ref,
    });
  }
  return quotes;
}

export type WorkWikiRead = WorkWikiUse & { chat: number; from: number; through?: number };
export type WorkWikiRange = { from: number; through: number; retained?: Map<number,string[]> };
/** Bind each cited passage to the material the OS actually supplied in this chat. */
export async function bindWorkNoteSources(
  parts: readonly WorkNotePart[],
  messages: FixedWorkNote["messages"],
  reads: readonly WorkWikiRead[],
  expired: readonly WorkWikiRange[],
): Promise<void> {
  const assistantRefs = new Set(messages.filter((m) => m.role === "assistant").map((m) => m.ref));
  const materials = reads.flatMap((r) => (r.material ? [r.material] : []));
  for (const part of parts) {
    const sources: WorkNotePart["sources"] = [];
    const explicit = part.sources.some((s) => s.kind === "wiki" || s.kind === "recent");
    let hash: string | undefined;
    const partHash = async () => {
      if (hash === undefined) {
        const bytes = new TextEncoder().encode(JSON.stringify([part.kind, part.actor, part.text]));
        hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
      }
      return hash;
    };
    for (const src of part.sources) {
      if (src.kind === "recent") {
        const seen = materials.some(
          (m) =>
            m.source.note === src.note &&
            m.source.version === src.version &&
            m.source.experience === src.experience &&
            m.parts?.some((p) => p.key === src.part && p.ref === src.ref),
        );
        if (!seen) throw new Error("Manager Knowledge invalid_input.");
      } else if (src.kind === "wiki") {
        const dependencies = src.dependencies;
        const material = materials.find(
          (m) =>
            m.section === src.section &&
            m.text?.includes(part.text) &&
            Array.isArray(dependencies) &&
            dependencies.some((d) => d?.note === m.source.note && d.version === m.source.version),
        );
        if (!material) throw new Error("Manager Knowledge invalid_input.");
        if (part.actor !== "unknown" || src.quote) {
          sources.push({ ...src, quote: quoteOrigin(material, await partHash()) });
          continue;
        }
      } else if (src.kind === "message" && typeof src.ref === "string" && assistantRefs.has(src.ref)) {
        const sequence = Number(src.ref);
        const observed = reads.filter(
          (r) => r.from <= sequence && (r.through === undefined || sequence <= r.through),
        );
        if (observed.length && explicit) continue;
        const matching = observed.flatMap((r) => (r.material?.text?.includes(part.text) ? [r.material] : []));
        if (matching.length) {
          const digest = await partHash();
          const candidates = matching.map((m) => workWikiQuotes(m, part, digest));
          const first = candidates.find((group) => group?.length)?.[0];
          if (
            first &&
            candidates.every((group) => group?.every((q) => JSON.stringify(q) === JSON.stringify(first)))
          ) {
            sources.push(first);
          }
          continue;
        }
        if (expired.some((r) => r.from <= sequence && sequence <= r.through)) continue;
      }
      sources.push(src);
    }
    if (!sources.length) throw new Error("Manager Knowledge invalid_input.");
    part.sources = sources;
  }
}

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
