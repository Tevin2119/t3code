import { isPublicTaskEntry, type TaskView } from "@t3tools/client-runtime/delivery/delivery";
import * as Schema from "effect/Schema";
import { isWorkerEvidencePath, isBoardBriefMessageId } from "@t3tools/contracts";
import { shownTimeline } from "@t3tools/client-runtime/delivery/task-detail";

/** What a board task's thread shows before and beside its own messages: the brief and history. */
export interface ThreadSeed {
  /** Null once the engine's own brief is a message of the thread. */
  readonly brief: SeedBrief | null;
  readonly history: SeedHistory;
}

export interface SeedBrief {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly requirements: ReadonlyArray<string>;
  readonly acceptance: ReadonlyArray<string>;
}

export interface SeedItem {
  readonly superseded?: boolean;
  readonly evidence?: string;
  readonly id: string;
  readonly at: string;
  /** Null for an item whose words are a seat's own, which the thread does not repeat. */
  readonly text: string | null;
  readonly summary: string | null;
  /** The engine stood in for a seat at a stage. */
  readonly fallback: { readonly stage: string; readonly seat: string } | null;
}

export type SeedHistory =
  | { readonly kind: "pending" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "empty"; readonly source: "feed" | "timeline" }
  | {
      readonly kind: "items";
      readonly source: "feed" | "timeline";
      readonly items: ReadonlyArray<SeedItem>;
    };

const FeedItem = Schema.Struct({
  superseded: Schema.optionalKey(Schema.Boolean),
  id: Schema.String,
  brief: Schema.optionalKey(Schema.Struct({ title: Schema.String, body: Schema.String })),
  evidence: Schema.optionalKey(Schema.String),
  seq: Schema.Int,
  at: Schema.String,
  kind: Schema.String,
  text: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  fallback: Schema.NullOr(Schema.Struct({ stage: Schema.String, seat: Schema.String })),
});
type FeedItem = typeof FeedItem.Type;

export const FeedPage = Schema.Struct({
  items: Schema.Array(FeedItem),
  lastSeq: Schema.Int,
  next: Schema.NullOr(Schema.Int),
});
export type FeedPage = typeof FeedPage.Type;

export type FeedRead =
  | { readonly kind: "denied" }
  | { readonly kind: "pending" }
  /** The engine refused or did not answer: an engine before the feed, or one that is down. */
  | { readonly kind: "failed" }
  | { readonly kind: "page"; readonly page: FeedPage; readonly incomplete: boolean };

export const taskFeedPath = (taskId: string, since = 0) =>
  `/api/tasks/${encodeURIComponent(taskId)}/feed?include=progress&since=${since}&limit=100`;

// The feed's kinds that are engine facts. `nudge` is reserved and carries nothing yet.
const FEED_KINDS = new Set([
  "decision-asked",
  "decision-made",
  "approval",
  "full-auto",
  "auto-answer",
  "checks",
  "merge",
  "publish",
  "deploy",
  "fallback",
  "trash",
]);

const PROGRESS_FIELDS = new Map([
  ["worker-start", "worker"],
  ["worker-stop", "worker"],
  ["worker-wait", "wait"],
  ["review-verdict", "review"],
  ["qa-verdict", "qa"],
]);

const SECRET = new RegExp(
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/,
    /\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|npm_|hf_)[\w-]{8,}/,
    /\b(?:bearer\s+|[\w-]{0,64}(?:api[_-]?key|token|password|secret)\b["']?\s*[:=]\s*["']?)[\w.+/%=~-]{6,}/,
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "gi",
);

// What follows this line in the engine's brief is its instruction to the team, not the task.
const ANSWER_BOUNDARY = /^\s*(?:#{1,6}\s*)?How to answer\b/im;

/** Text from the engine as the thread may show it: no instructions to seats, no key-shaped words. */
export function publicText(text: string): string {
  const boundary = ANSWER_BOUNDARY.exec(text);
  const kept = boundary ? text.slice(0, boundary.index) : text;
  return kept.replace(SECRET, "••••••").trim();
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const textOf = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);

function progressDetail(field: string, data: Record<string, unknown>) {
  const keys =
    field === "worker"
      ? ["stage", "seat", "state"]
      : field === "wait"
        ? ["stage", "seat", "wait", "reasonCode"]
        : field === "review"
          ? ["seat", "verdict"]
          : ["seat", "verdict", "outcome"];
  return (
    keys
      .map((key) => textOf(data[key]))
      .filter((value) => value && /^[\w.-]{1,80}$/.test(value))
      .join(" · ") || null
  );
}

// Older engines may ignore include=progress. Their sequence numbers are in a different namespace.
export function parseTaskFeed(body: unknown, taskId: string): FeedPage | null {
  const page = record(body);
  if (!page || page.task !== taskId || !Array.isArray(page.items)) return null;
  if (
    page.next !== null &&
    (typeof page.next !== "number" || !Number.isSafeInteger(page.next) || page.next <= 0)
  )
    return null;
  const items: FeedItem[] = [];
  let lastSeq = 0;
  for (const raw of page.items) {
    const item = record(raw);
    const seq = item?.seq;
    const kind = textOf(item?.kind);
    const id = textOf(item?.id);
    if (!item || !id || !kind || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1)
      return null;
    lastSeq = Math.max(lastSeq, seq);
    const at = typeof item.at === "string" && Number.isFinite(Date.parse(item.at)) ? item.at : "";
    if (kind === "brief") {
      const brief = record(item.brief);
      if (
        id !== `revision:${taskId}:1:brief` ||
        seq !== 1 ||
        !brief ||
        typeof brief.title !== "string" ||
        typeof brief.body !== "string" ||
        (brief.revision != null && brief.revision !== 1)
      )
        return null;
      if (isPublicTaskEntry(item) && isPublicTaskEntry(brief))
        items.push({
          id,
          seq,
          at,
          kind,
          brief: { title: publicText(brief.title), body: publicText(brief.body) },
          text: null,
          summary: null,
          fallback: null,
        });
      continue;
    }
    const prefix = `event:${taskId}:`;
    const source = id.slice(prefix.length, -kind.length - 1);
    if (
      !id.startsWith(prefix) ||
      !id.endsWith(`:${kind}`) ||
      !/^[1-9]\d*$/.test(source) ||
      !Number.isSafeInteger(Number(source))
    )
      return null;
    const field = PROGRESS_FIELDS.get(kind);
    if (!isPublicTaskEntry(item) || (!field && kind !== "evidence-link" && !FEED_KINDS.has(kind)))
      continue;
    const detail = field ? record(item[field]) : null;
    if (field && (!detail || !isPublicTaskEntry(detail))) continue;
    const fallback = record(item.fallback);
    const route = item.available === false ? null : textOf(item.evidence);
    const evidence =
      route &&
      ((kind === "evidence-link" && isWorkerEvidencePath(route)) ||
        /^\/api\/files\/[\w-]+$/.test(route) ||
        (/^\/api\/runs\/[\w-]+(?:\/document\?name=REVIEW\.md)?$/.test(route) &&
          route.split("/")[3] === item.run))
        ? route
        : null;
    items.push({
      id,
      seq,
      at,
      kind,
      ...(evidence ? { evidence } : {}),
      ...(kind === "review-verdict" && detail?.stood === false ? { superseded: true } : {}),
      text: kind === "fallback" ? null : publicText(textOf(item.text) ?? "") || null,
      summary:
        field && detail
          ? publicText(progressDetail(field, detail) ?? "") || null
          : kind === "fallback"
            ? null
            : publicText(textOf(record(item.result)?.summary) ?? "") || null,
      fallback:
        kind === "fallback"
          ? {
              stage: publicText(textOf(fallback?.stage) ?? ""),
              seat: publicText(textOf(fallback?.seat) ?? ""),
            }
          : null,
    });
  }
  if (page.next !== null && page.next !== lastSeq) return null;
  return { items, next: page.next, lastSeq };
}

export function mergeProgress(previous: FeedPage, page: FeedPage): FeedPage {
  const byId = new Map(previous.items.map((item) => [item.id, item]));
  for (const item of page.items) {
    const old = byId.get(item.id);
    if (!old || old.seq <= item.seq) byId.set(item.id, item);
  }
  return {
    lastSeq: Math.max(previous.lastSeq, page.lastSeq),
    items: [...byId.values()].toSorted((a, b) => a.seq - b.seq),
    next: page.next,
  };
}

const mutableProgress = (item: FeedItem) =>
  item.kind === "review-verdict" ||
  item.kind === "qa-verdict" ||
  item.kind === "full-auto" ||
  item.kind === "evidence-link";

/** Re-read one page of mutable results per pass without moving the append cursor. */
export function correctionWindow(page: FeedPage, after: number) {
  const candidates = page.items.filter(mutableProgress);
  const start = candidates.find((item) => item.seq > after) ?? candidates[0];
  return start ? start.seq - 1 : null;
}

export function correctProgress(applied: FeedPage, window: FeedPage): FeedPage {
  const replacements = new Map(window.items.filter(mutableProgress).map((item) => [item.id, item]));
  let changed = false;
  const items = applied.items.map((item) => {
    const next = replacements.get(item.id);
    if (
      !next ||
      next.seq !== item.seq ||
      (next.text === item.text &&
        next.summary === item.summary &&
        next.evidence === item.evidence &&
        next.superseded === item.superseded)
    )
      return item;
    changed = true;
    return next;
  });
  return changed ? { ...applied, items } : applied;
}

const briefOf = (environmentId: string | null, task: TaskView): SeedBrief => ({
  id: `board-seed:brief:${environmentId ?? "local"}:${task.id}`,
  title: publicText(task.title),
  body: publicText(task.body),
  requirements: task.requirements.map(publicText).filter(Boolean),
  acceptance: task.acceptance.map(publicText).filter(Boolean),
});

function feedHistory(taskId: string, page: FeedPage): SeedHistory {
  const items = page.items
    .filter((item) => item.kind !== "brief")
    .map((item) => ({
      id: `board-seed:feed:${taskId}:${item.id}`,
      ...(item.evidence ? { evidence: item.evidence } : {}),
      ...(item.superseded ? { superseded: true } : {}),
      at: item.at,
      text: item.text === null ? null : publicText(item.text) || null,
      summary: item.summary === null ? null : publicText(item.summary) || null,
      fallback: item.fallback,
    }))
    .filter(
      (item) =>
        item.text !== null ||
        item.fallback !== null ||
        item.summary !== null ||
        item.evidence !== undefined,
    );
  return items.length === 0
    ? { kind: "empty", source: "feed" }
    : { kind: "items", source: "feed", items };
}

function timelineHistory(task: TaskView): SeedHistory {
  const seen = new Set<string>();
  const items: SeedItem[] = [];
  // Messages are the thread's own or wait in their own surfaces; only the engine's events.
  for (const entry of shownTimeline(task.timeline, false).entries) {
    // Legacy diagnostic text (including run.paused) may contain a private seat's answer.
    if (
      entry.source !== "event" ||
      entry.kind !== "task.submitted" ||
      !entry.id ||
      !/^Submitted to team [\w-]+\.$/.test(entry.text)
    )
      continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    const text = publicText(entry.text);
    if (!text) continue;
    items.push({
      id: `board-seed:timeline:${task.id}:${entry.id}`,
      at: Number.isFinite(Date.parse(entry.at)) ? entry.at : "",
      text,
      summary: null,
      fallback: null,
    });
  }
  return items.length === 0
    ? { kind: "empty", source: "timeline" }
    : { kind: "items", source: "timeline", items };
}

/**
 * What a board task's thread shows from the engine: the task's brief, unless the engine's own
 * brief is already a message there, and one source of history. The feed comes first; an engine
 * before it gives its timeline; with neither the history is unavailable. Read-only: nothing here
 * becomes a message of the thread or is sent anywhere.
 */
export function projectThreadSeed(input: {
  readonly environmentId: string | null;
  readonly task: TaskView;
  readonly feed: FeedRead;
  readonly nativeBrief: boolean;
}): ThreadSeed {
  const { task, feed } = input;
  if (feed.kind === "denied") return { brief: null, history: { kind: "unavailable" } };
  const original = feed.kind === "page" ? feed.page.items.find((item) => item.brief) : undefined;
  const brief = input.nativeBrief
    ? null
    : original?.brief
      ? { ...briefOf(input.environmentId, task), ...original.brief, id: original.id }
      : briefOf(input.environmentId, task);
  const history = feed.kind === "page" ? feedHistory(task.id, feed.page) : null;
  if (history?.kind === "items") return { brief, history };
  const timeline = timelineHistory(task);
  if (timeline.kind === "items") return { brief, history: timeline };
  if (
    feed.kind === "pending" ||
    (feed.kind === "page" && !feed.incomplete && feed.page.next !== null)
  ) {
    return { brief, history: { kind: "pending" } };
  }
  if (task.timeline.length > 0 || task.timelineWithheld)
    return { brief, history: { kind: "unavailable" } };
  if (feed.kind === "page" && !feed.incomplete && history) return { brief, history };
  return {
    brief,
    history: feed.kind === "failed" && task.timelineServed ? timeline : { kind: "unavailable" },
  };
}

/** Whether the engine's own brief is one of the thread's messages. */
export const holdsEngineBrief = (messages: ReadonlyArray<{ readonly id: string }>) =>
  messages.some((message) => isBoardBriefMessageId(message.id));
