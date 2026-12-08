import { BOARD_LANES, boardLaneOf } from "./boardLanes.ts";
import {
  fullAutoAttribution,
  parseTarget,
  type DeliveryCard,
  type TaskBrief,
  type TaskView,
  type TimelineEntry,
} from "./delivery.ts";
import { boardMoveIntent, closeKindOf, type MoveIntent } from "./deliveryBoard.ts";
import { boardChoiceKind, relocateBody, type MoveBoard } from "./deliveryMove.ts";
import { relatedTaskGroups, wholeName } from "./taskDetail.ts";

/**
 * What a person may ask the engine to do with a task, as web's task view and Nitro's both send
 * it. Every one is a request: the engine checks it again and its reason is shown when it refuses.
 */

/** The decisions shown in their own lane; the rest of a task's actions sit in its menu. */
const PRIMARY_ACTIONS: ReadonlyArray<string> = [
  "approve",
  "reject",
  "publish",
  "submit",
  "deliver",
  "accept-artifacts",
];

export function splitTaskActions(actions: ReadonlyArray<string>) {
  return {
    primary: actions.filter((action) => PRIMARY_ACTIONS.includes(action)),
    others: actions.filter((action) => !PRIMARY_ACTIONS.includes(action)),
  };
}

/** The actions offered for a task. A draft is discarded, never closed. */
export function offeredTaskActions(task: Pick<TaskView, "actions" | "isDraft">) {
  return task.isDraft ? task.actions.filter((action) => action !== "close") : task.actions;
}

export type DecisionAction = "approve" | "reject" | "publish" | "accept-artifacts";

/** Each needs a person's name and the approval key, or an open approvals window. */
const isDecisionAction = (action: string): action is DecisionAction =>
  action === "approve" ||
  action === "reject" ||
  action === "publish" ||
  action === "accept-artifacts";

/** Steps that end or redo work: a move to their column asks before taking them. */
const ASKED_FIRST: ReadonlySet<string> = new Set(["close", "deliver", "retriage"]);

/**
 * A part is reviewed as a part only while its whole is on this engine (`partOf.here`, which the
 * engine works out). Elsewhere it is decided as a task of its own.
 */
export const reviewedAsPart = (card: Pick<DeliveryCard, "partOf"> | null) =>
  card?.partOf?.here === true;

export interface DeliveryRequest {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

type ActionCard = Pick<DeliveryCard, "id" | "run" | "state" | "flow">;

export type TaskActionStep =
  /** Asked for with the person's name and the key first. */
  | { readonly kind: "decision"; readonly decision: DecisionAction }
  /** Work closed before it is done: a reason is asked for before anything is sent. */
  | { readonly kind: "close-reason" }
  | { readonly kind: "send"; readonly request: DeliveryRequest }
  /** Nothing to send, such as Stop with no run. */
  | { readonly kind: "none" };

/** What taking `action` on a card sends, or what must be asked first. */
export function taskActionStep(card: ActionCard, action: string, by: string): TaskActionStep {
  const path = (end: string) => `/api/tasks/${card.id}/${end}`;
  if (isDecisionAction(action)) return { kind: "decision", decision: action };
  if (action === "close" && closeKindOf(card) === "unfinished") return { kind: "close-reason" };
  if (action === "submit") return { kind: "send", request: { path: path("submit"), body: { by } } };
  if (action === "discard") return { kind: "send", request: { path: path("discard"), body: {} } };
  if (action === "first" || action === "not-first") {
    return {
      kind: "send",
      request: { path: path("first"), body: { on: action === "first", by } },
    };
  }
  if (action === "stop") {
    return card.run
      ? { kind: "send", request: { path: `/api/runs/${card.run.id}/stop`, body: {} } }
      : { kind: "none" };
  }
  return { kind: "send", request: { path: path("control"), body: { action, by } } };
}

export function closeRequest(card: Pick<DeliveryCard, "id">, by: string, reason: string) {
  return {
    path: `/api/tasks/${card.id}/control`,
    body: { action: "close", reason, by },
  } satisfies DeliveryRequest;
}

/** Where the card was seen goes with it: if it stands elsewhere now, the engine refuses the move. */
export function moveRequest(
  card: Pick<DeliveryCard, "id" | "lane">,
  lane: string,
  before: string | null,
  by: string,
) {
  return {
    path: `/api/tasks/${card.id}/move`,
    body: { lane, before, by, seen: card.lane },
  } satisfies DeliveryRequest;
}

/**
 * The request a decision sends. Publishing and deciding name the candidate the person was shown:
 * if another is approved or waiting by then, nothing is pushed or decided. Null when there is no
 * run to decide.
 */
export function decisionRequest(
  card: Pick<DeliveryCard, "id" | "run">,
  decision: DecisionAction,
  input: { readonly actor: string; readonly key?: string; readonly notes?: string },
): DeliveryRequest | null {
  const candidate = card.run?.candidate ? { candidate: card.run.candidate } : {};
  if (decision === "accept-artifacts") {
    return {
      path: `/api/tasks/${card.id}/control`,
      body: { action: "accept-artifacts", run: card.run?.id, by: input.actor, key: input.key },
    };
  }
  if (decision === "publish") {
    return {
      path: `/api/tasks/${card.id}/publish`,
      body: {
        by: input.actor,
        ...(input.key === undefined ? {} : { key: input.key }),
        ...candidate,
      },
    };
  }
  if (!card.run) return null;
  return {
    path: `/api/runs/${card.run.id}/decide`,
    body: { decision, ...candidate, ...input },
  };
}

/** What a move to a column comes to, and whether it is confirmed before it is sent. */
export type MoveStep =
  | { readonly kind: "move" }
  | { readonly kind: "refused"; readonly why: string }
  | { readonly kind: "action"; readonly action: string; readonly confirm: boolean };

export function moveStep(
  card: Pick<DeliveryCard, "lane" | "actions" | "state" | "flow">,
  intent: MoveIntent,
): MoveStep {
  if (intent.kind === "move") return { kind: "move" };
  if (intent.kind === "refused") return { kind: "refused", why: intent.why };
  // An unfinished close asks for its reason, which is itself the confirmation.
  const reasonAsked = intent.action === "close" && closeKindOf(card) === "unfinished";
  return {
    kind: "action",
    action: intent.action,
    confirm: ASKED_FIRST.has(intent.action) && !reasonAsked,
  };
}

/** The board's columns a task can be taken to from its menu, each with what choosing it does. */
export function laneMoveChoices(task: Pick<TaskView, "isDraft" | "lane" | "card">): ReadonlyArray<{
  readonly lane: string;
  /** The engine lane a move is sent to. */
  readonly target: string;
  readonly here: boolean;
  readonly intent: MoveIntent;
}> {
  if (task.isDraft || !task.lane) return [];
  const here = boardLaneOf(task.lane);
  return BOARD_LANES.filter((item) => item.id !== "draft" && item.id !== "closed-not-done").map(
    (item) => {
      const { lane, intent } = boardMoveIntent(task.card, item.id);
      return { lane: item.id, target: lane, here: item.id === here, intent };
    },
  );
}

/**
 * What closing a task leaves behind, said before it is closed. A whole names its parts still in
 * play: closing it strands every one of them. A part of a whole on this engine is named as one;
 * the engine refuses it while the whole is worked on, and its reason is shown.
 */
export function closeNotice(
  task: Pick<TaskView, "card">,
):
  | { readonly kind: "whole"; readonly openParts: ReadonlyArray<TaskBrief> }
  | { readonly kind: "part"; readonly whole: string | null }
  | null {
  const openParts = relatedTaskGroups(task.card.parts).current;
  if (openParts.length > 0) return { kind: "whole", openParts };
  if (reviewedAsPart(task.card) && task.card.partOf) {
    return { kind: "part", whole: wholeName(task.card.partOf) };
  }
  return null;
}

/** The proposed change still open on the task, the latest first. */
export function openProposal(task: Pick<TaskView, "timeline">): TimelineEntry | null {
  for (let index = task.timeline.length - 1; index >= 0; index -= 1) {
    const entry = task.timeline[index]!;
    if (entry.kind === "proposal" && entry.state === "open") return entry;
  }
  return null;
}

export function proposalRequest(
  task: Pick<TaskView, "id">,
  proposal: number | null,
  accept: boolean,
  by: string,
) {
  return {
    path: `/api/tasks/${task.id}/proposals`,
    body: { proposal, accept, by },
  } satisfies DeliveryRequest;
}

/** An answer to the engine's question: a chosen option is sent alone, without free text. */
export function engineAnswer(replyTo: number, by: string, text: string, option: string | null) {
  return { kind: "answer", replyTo, by, ...(option === null ? { text: text.trim() } : { option }) };
}

export function answerRequest(
  task: Pick<TaskView, "id">,
  replyTo: number,
  by: string,
  answer: { readonly text: string } | { readonly option: string },
) {
  return {
    path: `/api/tasks/${task.id}/messages`,
    body:
      "option" in answer
        ? engineAnswer(replyTo, by, "", answer.option)
        : engineAnswer(replyTo, by, answer.text, null),
  } satisfies DeliveryRequest;
}

export type QuestionStatus =
  | "pending"
  | "answered"
  | "closed-by-engine"
  | "task-closed"
  | "waiting"
  | "waiting-auto"
  | "not-waiting";
export type QuestionTag =
  | "sent"
  | "answered"
  | "auto-answered"
  | "closed"
  | "needs-you"
  | "settled";

const CLOSED_TASK = ["draft", "closed", "rejected", "merged", "moving", "moved"];
const waits = (entry: TimelineEntry) => ["received", "seen"].includes(entry.state ?? "");

/**
 * The engine's questions on a task, each with its answers and whether a person can reply. The
 * engine record owns both history and reply eligibility, including sibling closures.
 */
export function taskQuestionRows(task: Pick<TaskView, "timeline" | "questions" | "state">) {
  const messages = task.timeline.filter((entry) => entry.source === "message");
  const answers = messages.filter((entry) => entry.kind === "answer");
  const closedTask = CLOSED_TASK.includes(task.state);
  return messages
    .filter((entry) => entry.kind === "question" && entry.seq !== null)
    .map((question) => {
      const replies = answers.filter((entry) => entry.replyTo === question.seq);
      const open = task.questions.find((entry) => entry.seq === question.seq);
      const pending = replies.some((entry) => waits(entry) && !fullAutoAttribution(entry));
      const pendingAuto = replies.some((entry) => waits(entry) && fullAutoAttribution(entry));
      const applied = replies.some((entry) => entry.state === "applied");
      const answered = applied || question.state === "answered";
      const canReply =
        Boolean(open) && question.state === "open" && !pending && !applied && !closedTask;
      const statusKind: QuestionStatus = pending
        ? "pending"
        : answered
          ? "answered"
          : question.state === "closed"
            ? "closed-by-engine"
            : closedTask
              ? "task-closed"
              : canReply
                ? pendingAuto
                  ? "waiting-auto"
                  : "waiting"
                : "not-waiting";
      const answeredByAuto = replies.some(
        (entry) => entry.state === "applied" && fullAutoAttribution(entry),
      );
      const tagKind: QuestionTag = pending
        ? "sent"
        : answered
          ? answeredByAuto
            ? "auto-answered"
            : "answered"
          : question.state === "closed" || closedTask
            ? "closed"
            : canReply
              ? "needs-you"
              : "settled";
      const replyIds = new Set(replies.map((entry) => entry.seq));
      return {
        question,
        replies,
        // The engine tells whether a received answer waits or has become a task revision.
        continuation: messages.filter(
          (entry) =>
            entry.sender === "coordinator" && entry.replyTo !== null && replyIds.has(entry.replyTo),
        ),
        options: open?.options ?? [],
        canReply,
        pending,
        statusKind,
        tagKind,
      };
    });
}

/** The approvals window as `/api/health` reports it, and the one open for `person`, if any. */
export function parseApprovalWindow(value: unknown, person?: string) {
  if (!isRecord(value) || typeof value.open !== "boolean") return null;
  if (!value.open) return { open: false, by: null, until: null };
  if (!Array.isArray(value.windows)) return null;
  const windows = value.windows
    .filter(isRecord)
    .flatMap((entry) =>
      typeof entry.by === "string" &&
      typeof entry.expiresAt === "string" &&
      Number.isFinite(Date.parse(entry.expiresAt))
        ? [{ by: entry.by, until: entry.expiresAt }]
        : [],
    )
    .sort((a, b) => Date.parse(b.until) - Date.parse(a.until));
  if (value.windows.length > 0 && windows.length === 0) return null;
  const window = person ? windows.find((entry) => entry.by === person) : undefined;
  return window ? { open: true, ...window } : { open: true, by: null, until: null };
}

export function minutesLeft(until: string | null, now: number): number {
  return until ? Math.max(0, Math.ceil((Date.parse(until) - now) / 60_000)) : 0;
}

/**
 * The minutes left of the approvals window `actor` opened, when a decision needs no key now.
 * Accepting deliverables always takes the key, as does a decision the engine refused without one.
 */
export function approvalMinutesLeft(input: {
  readonly health: unknown;
  readonly actor: string;
  readonly decision: DecisionAction;
  readonly requireKey: boolean;
  readonly now: number;
}): number | null {
  if (input.requireKey || input.decision === "accept-artifacts") return null;
  const health = isRecord(input.health) ? input.health : {};
  const window = parseApprovalWindow(health.approvalWindow ?? null, input.actor);
  if (!window?.open || window.by !== input.actor) return null;
  const left = minutesLeft(window.until, input.now);
  return left > 0 ? left : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The person's own boards from `/api/boards`, with where each board's work is done. */
export function parseMoveBoards(body: unknown): ReadonlyArray<MoveBoard> {
  return (Array.isArray(body) ? body : []).flatMap((item: unknown) =>
    item && typeof item === "object" && "id" in item && "title" in item
      ? [
          {
            id: String(item.id),
            title: String(item.title),
            target: "target" in item ? parseTarget(item.target) : null,
          },
        ]
      : [],
  );
}

/** A task on the qualification board is its evidence, never moved to another board. */
export const boardChoiceOffered = (card: Pick<DeliveryCard, "set">) => card.set !== "qualification";

export type BoardChoiceStep =
  | { readonly kind: "here" }
  /** Only placed on the board: sent at once. */
  | { readonly kind: "place"; readonly request: DeliveryRequest }
  /** Its work moves to another repository, so a person confirms it and its base branch first. */
  | { readonly kind: "relocate"; readonly board: MoveBoard | null };

/**
 * What choosing board `id` (null: off every board) does to a task, as web's task menu decides. A
 * board done in another repository moves the task's work there, which is confirmed first; a chat
 * or a task that builds no code is only ever placed.
 */
export function boardChoiceStep(
  task: Pick<TaskView, "id" | "workflow" | "target"> & { readonly card: Pick<DeliveryCard, "set"> },
  id: string | null,
  boards: ReadonlyArray<MoveBoard>,
  by: string,
): BoardChoiceStep {
  if (id === task.card.set) return { kind: "here" };
  const chosen = id === null ? null : (boards.find((board) => board.id === id) ?? null);
  if (
    id !== null &&
    !["chat", "non-code"].includes(task.workflow) &&
    boardChoiceKind(task.target?.repository ?? null, chosen) === "move"
  ) {
    return { kind: "relocate", board: chosen };
  }
  return {
    kind: "place",
    request: { path: `/api/tasks/${task.id}/board`, body: { board: id, by } },
  };
}

/** The move of a task's work to another board, from `base` (empty: the board's own base). */
export function relocateRequest(
  task: Pick<TaskView, "id">,
  input: { readonly board: string; readonly base: string; readonly by: string },
): DeliveryRequest {
  return { path: `/api/tasks/${task.id}/relocate`, body: relocateBody(input) };
}
