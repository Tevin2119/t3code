import type { DeliveryCard, TaskView } from "@t3tools/client-runtime/delivery/delivery";
import {
  approvalMinutesLeft,
  closeNotice,
  offeredTaskActions,
  openProposal,
  reviewedAsPart,
  splitTaskActions,
  taskQuestionRows,
  type DecisionAction,
  type QuestionTag,
} from "@t3tools/client-runtime/delivery/task-actions";
import { wholeName } from "@t3tools/client-runtime/delivery/task-detail";
import { msg } from "gt-i18n";
import type { MessageResolver } from "../../i18n/messages.ts";

/** Actions confirmed before they are sent from the menu: each ends or redoes work. */
const CONFIRMED: ReadonlySet<string> = new Set(["close", "discard", "stop", "retriage"]);
export const asksFirst = (action: string) => CONFIRMED.has(action);

/** Actions said in red: they end the task or throw work away. */
export const isDestructive = (action: string) =>
  action === "close" || action === "discard" || action === "reject";

/** web's ACTION_LABEL and actionLabel in Nitro's words: a part's review is said as one. */
export function actionLabel(
  action: string,
  card: Pick<DeliveryCard, "partOf" | "publication">,
  m: MessageResolver,
): string {
  const part = reviewedAsPart(card);
  switch (action) {
    case "accept-artifacts":
      return m(msg("Accept deliverables"));
    case "submit":
      return m(msg({ context: "a board task action" })`Submit`);
    case "discard":
      return m(msg("Discard draft"));
    case "pause":
      return m(msg({ context: "a board task action" })`Pause`);
    case "resume":
      return m(msg({ context: "a board task action" })`Resume`);
    case "stop":
      return m(msg("Stop the running step"));
    case "retry":
      return m(msg({ context: "a board task action" })`Try again`);
    case "retriage":
      return m(msg("Send to triage again"));
    case "start-anyway":
      return m(msg("Start without waiting"));
    case "approve":
      return part
        ? m(msg("Mark part as reviewed"))
        : m(msg({ context: "a board task action" })`Approve`);
    case "reject":
      return part
        ? m(msg("Send part back"))
        : m(msg({ context: "a board task action" })`Send back`);
    case "deliver":
      return m(msg("Start delivery"));
    case "close":
      return m(msg({ context: "a board task action" })`Close`);
    case "publish":
      return card.publication?.state === "failed"
        ? m(msg("Try publishing again"))
        : m(msg({ context: "a board task action" })`Publish`);
    case "first":
      return m(msg("Do next"));
    case "not-first":
      return m(msg("No longer next"));
    default:
      return action;
  }
}

/** web's ACTION_HELP, short enough for a menu row. */
export function actionHelp(
  action: string,
  card: Pick<DeliveryCard, "partOf">,
  m: MessageResolver,
): string {
  const part = reviewedAsPart(card);
  switch (action) {
    case "accept-artifacts":
      return m(msg("Accepts the deliverables that were reviewed. Nothing is published."));
    case "submit":
      return m(msg("The team takes it on, starting with triage."));
    case "discard":
      return m(msg("The draft is removed. Nothing was asked of anyone."));
    case "pause":
      return m(msg("Nothing more starts until it is resumed. A running step is stopped."));
    case "resume":
      return m(msg("The work goes on from where it stood."));
    case "stop":
      return m(msg("The working seat is stopped. The task stays where it is."));
    case "retry":
      return m(msg("The stopped step starts again."));
    case "retriage":
      return m(msg("What was built becomes history and the task is triaged again."));
    case "start-anyway":
      return m(msg("The task stops waiting for the tasks it depends on."));
    case "approve":
      return part
        ? m(msg("Records that you reviewed this part. The whole is decided on its own."))
        : m(msg("Recorded against the tested commit. Nothing is merged."));
    case "reject":
      return part
        ? m(msg("This part is built again, then the whole is tested again."))
        : m(msg("Sent back with what to redo. It is triaged and built again."));
    case "deliver":
      return m(msg("The agreed plan is built, checked, reviewed and brought to your decision."));
    case "close":
      return m(msg("Nothing more is done for it. What was said and found is kept."));
    case "publish":
      return m(msg("Pushes the approved commit and opens one pull request. Nothing is merged."));
    case "first":
      return m(msg("Its seats take the next free slots, before other tasks."));
    case "not-first":
      return m(msg("It goes back to waiting its turn."));
    default:
      return "";
  }
}

/** A plain move's word, from the engine-lane move it comes to. */
export function moveWords(
  label: string,
  card: Pick<DeliveryCard, "partOf" | "publication">,
  m: MessageResolver,
): string {
  if (label === "Submit") return actionLabel("submit", card, m);
  if (label === "Pause") return actionLabel("pause", card, m);
  if (label === "Resume") return actionLabel("resume", card, m);
  return m(msg("Moves it there"));
}

export function questionTagWords(tag: QuestionTag, m: MessageResolver): string {
  switch (tag) {
    case "sent":
      return m(msg({ context: "an engine question's answer was sent" })`Sent`);
    case "answered":
      return m(msg({ context: "an engine question" })`Answered`);
    case "auto-answered":
      return m(msg("Auto-answered"));
    case "closed":
      return m(msg({ context: "an engine question" })`Closed`);
    case "needs-you":
      return m(msg("Needs you"));
    case "settled":
      return m(msg({ context: "an engine question" })`Settled`);
  }
}

/** The engine's questions a person still owes or just answered: the rest stay in the history. */
export const shownQuestions = (task: Pick<TaskView, "timeline" | "questions" | "state">) =>
  taskQuestionRows(task).filter((row) => row.canReply || row.pending);

/** What a task asks of the person: its decisions, the rest of its actions and what it waits on. */
export function taskAsks(task: TaskView) {
  const { primary, others } = splitTaskActions(offeredTaskActions(task));
  return {
    primary,
    others,
    questions: shownQuestions(task),
    proposal: openProposal(task),
    briefing: task.card.waitingOn === "person" ? task.brief : null,
  };
}

/** Said before a close: the parts a whole would strand, or the whole a part belongs to. */
export function closeNoticeText(task: Pick<TaskView, "card">, m: MessageResolver): string | null {
  const notice = closeNotice(task);
  if (notice === null) return null;
  if (notice.kind === "whole") {
    const parts = notice.openParts.map((part) => `#${part.number} ${part.title}`).join("\n");
    return m(
      msg`These parts are not finished. Closing the whole leaves them stranded:\n${{ parts }}`,
    );
  }
  return notice.whole === null
    ? m(
        msg(
          "This is a part of a larger task. The engine refuses this while the whole is worked on.",
        ),
      )
    : m(
        msg`This is a part of ${{ whole: notice.whole }}. The engine refuses this while the whole is worked on.`,
      );
}

/** What a decision records, said in its prompt. */
export function decisionMessage(
  task: Pick<TaskView, "card">,
  decision: string,
  keyNeeded: boolean,
  minutes: number | null,
  m: MessageResolver,
): string {
  const { card } = task;
  const whole = reviewedAsPart(card) && card.partOf ? wholeName(card.partOf) : null;
  const lines = [actionHelp(decision, card, m)];
  if (whole !== null && (decision === "approve" || decision === "reject")) {
    lines.push(m(msg`This is a part of ${{ whole }}.`));
  } else if (card.parts.length > 0 && (decision === "approve" || decision === "reject")) {
    lines.push(
      m(msg`This decides the whole and each of its ${{ count: card.parts.length }} parts.`),
    );
  }
  lines.push(
    keyNeeded
      ? m(msg("Use this environment's approval passphrase. T3 does not save it."))
      : m(msg`Approvals are open; no passphrase needed. ${{ minutes }} minutes left.`),
  );
  return lines.join("\n\n");
}

/**
 * What an action's confirmation says: what it does, why a move to `lane` comes to it, and for a
 * close what it leaves behind. Every confirmation of a close goes through here, so none of them
 * can leave out a whole's open parts or a part's whole.
 */
export function actionConfirmMessage(
  task: Pick<TaskView, "card">,
  action: string,
  lane: string | null,
  m: MessageResolver,
): string {
  const help = actionHelp(action, task.card, m);
  const lines = [
    lane === null ? help : m(msg`Moving it to ${{ lane }} means this step. ${{ help }}`),
    action === "close" ? closeNoticeText(task, m) : null,
  ];
  return lines.filter((line): line is string => line !== null).join("\n\n");
}

/** The reason prompt for closing unfinished work, with what closing leaves behind. */
export function closeReasonMessage(task: Pick<TaskView, "card">, m: MessageResolver): string {
  return [
    m(
      msg(
        "Nothing more is done for it. What was said and found is kept, with its branch. Say why it is closed.",
      ),
    ),
    closeNoticeText(task, m),
  ]
    .filter((line): line is string => line !== null)
    .join("\n\n");
}

/**
 * The minutes left of `actor`'s approvals window right now, from a fresh `/api/health` read; a
 * failed read is null, so the key is asked for.
 */
export function windowMinutesNow(input: {
  readonly health: unknown;
  readonly actor: string;
  readonly decision: DecisionAction;
  readonly requireKey: boolean;
}): number | null {
  return approvalMinutesLeft({ ...input, now: Date.now() });
}

/**
 * Whether anything may be sent now: not while the connection can't act, a request is out, or the
 * task's read is failing, since what is shown may be stale.
 */
export const actionsOpen = (input: {
  readonly allowed: boolean;
  readonly busy: boolean;
  readonly paused: boolean;
}) => input.allowed && !input.busy && !input.paused;

/**
 * The key and what to redo, from a decision's prompt. `keptNotes` were written before the engine
 * asked for the key, so a re-ask that only asks the key still sends them.
 */
export function decisionInputs(
  values: ReadonlyArray<string>,
  ask: { readonly keyNeeded: boolean; readonly notesNeeded: boolean },
  keptNotes: string | undefined,
): { readonly key: string | undefined; readonly notes: string | undefined } {
  return {
    key: ask.keyNeeded ? values[0] : undefined,
    notes: ask.notesNeeded ? values[ask.keyNeeded ? 1 : 0]?.trim() : keptNotes,
  };
}

/** web's moveOutcomeLine: what moving the task's work to another board does, said before it. */
export function moveOutcomeWords(
  input: { readonly isDraft: boolean; readonly to: string | null; readonly from: string | null },
  m: MessageResolver,
): string {
  const to = input.to ?? m(msg("the repository of that board"));
  if (input.isDraft) return m(msg`It stays a draft, done in ${{ to }}.`);
  return input.from === null
    ? m(
        msg`It will be done in ${{ to }} and goes back to triage. Anything built before stays as history.`,
      )
    : m(
        msg`It will be done in ${{ to }} and goes back to triage. Anything built for ${{ from: input.from }} stays as history.`,
      );
}
