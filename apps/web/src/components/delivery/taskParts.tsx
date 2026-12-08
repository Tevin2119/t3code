import {
  CircleAlertIcon,
  CircleHelpIcon,
  ClockIcon,
  GitBranchIcon,
  HourglassIcon,
  InfoIcon,
  MessageSquareIcon,
  PaperclipIcon,
  SendIcon,
  UserIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import {
  nowLine,
  waitingWords,
  type DeliveryCard,
  type TaskPriority,
  type TaskView,
} from "@t3tools/client-runtime/delivery/delivery";
import { cardActivityOf } from "@t3tools/client-runtime/delivery/board-lane-cards";
import {
  ageLabel,
  initialsOf,
  PRIORITY_LABEL,
} from "@t3tools/client-runtime/delivery/delivery-board";
import { harnessLabel } from "../../lib/deliverySeats";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { relatedTaskGroups } from "@t3tools/client-runtime/delivery/task-detail";

const PRIORITY_TONE: Record<TaskPriority, string> = {
  urgent: "bg-red-500/15 text-red-700 dark:text-red-300",
  high: "bg-orange-500/15 text-orange-700 dark:text-orange-300",
  medium: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  low: "bg-zinc-500/15 text-zinc-600 dark:text-zinc-300",
};

export function PriorityPill(props: { readonly priority: TaskPriority; readonly by?: string }) {
  const pill = (
    <span
      data-priority={props.priority}
      className={cn(
        "inline-flex h-4 shrink-0 items-center rounded px-1.5 text-3xs font-medium tracking-wide uppercase",
        PRIORITY_TONE[props.priority],
      )}
    >
      {PRIORITY_LABEL[props.priority]}
    </span>
  );
  if (!props.by) return pill;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>{pill}</TooltipTrigger>
      <TooltipPopup side="top">{priorityByWords(props.by)}</TooltipPopup>
    </Tooltip>
  );
}

/** Who set a task's priority, as the engine reports it. */
export const priorityByWords = (by: string) =>
  by === "person"
    ? "Set by a person"
    : by === "triage"
      ? "Set by triage. A person may change it."
      : "The default. Triage or a person may change it.";

/** Lanes are told apart by colour, as the columns of a board are. */
const LANE_TONE: Record<string, { readonly bar: string; readonly tint: string }> = {
  draft: { bar: "bg-zinc-400", tint: "bg-zinc-500/5" },
  chat: { bar: "bg-lime-500", tint: "bg-lime-500/5" },
  queue: { bar: "bg-sky-500", tint: "bg-sky-500/5" },
  "in-work": { bar: "bg-blue-500", tint: "bg-blue-500/5" },
  intake: { bar: "bg-sky-500", tint: "bg-sky-500/5" },
  triage: { bar: "bg-violet-500", tint: "bg-violet-500/5" },
  "needs-decision": { bar: "bg-amber-500", tint: "bg-amber-500/8" },
  ready: { bar: "bg-teal-500", tint: "bg-teal-500/5" },
  planning: { bar: "bg-indigo-500", tint: "bg-indigo-500/5" },
  implementation: { bar: "bg-blue-500", tint: "bg-blue-500/5" },
  validation: { bar: "bg-cyan-500", tint: "bg-cyan-500/5" },
  "child-work": { bar: "bg-indigo-500", tint: "bg-indigo-500/5" },
  "human-review": { bar: "bg-fuchsia-500", tint: "bg-fuchsia-500/8" },
  paused: { bar: "bg-orange-500", tint: "bg-orange-500/5" },
  rework: { bar: "bg-rose-500", tint: "bg-rose-500/5" },
  completed: { bar: "bg-emerald-500", tint: "bg-emerald-500/5" },
};

export const laneTone = (lane: string | null) =>
  LANE_TONE[lane ?? ""] ?? { bar: "bg-zinc-400", tint: "bg-zinc-500/5" };

const AVATAR_TONES = [
  "bg-sky-600",
  "bg-violet-600",
  "bg-emerald-600",
  "bg-amber-600",
  "bg-rose-600",
  "bg-teal-600",
  "bg-indigo-600",
  "bg-fuchsia-600",
];

const toneFor = (name: string) => {
  let sum = 0;
  for (const char of name) sum = (sum * 31 + char.charCodeAt(0)) % 9973;
  return AVATAR_TONES[sum % AVATAR_TONES.length]!;
};

export function Avatar(props: {
  readonly name: string;
  readonly detail: string;
  /** A seat is shown square, a person round. */
  readonly seat?: boolean;
  readonly working?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className={cn(
              "relative inline-flex size-5 shrink-0 items-center justify-center text-3xs font-semibold text-white",
              props.seat ? "rounded" : "rounded-full",
              toneFor(props.name),
            )}
          />
        }
      >
        {initialsOf(props.name)}
        {props.working ? (
          <span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full border border-background bg-success" />
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="top">{props.detail}</TooltipPopup>
    </Tooltip>
  );
}

export function TagList(props: {
  readonly tags: ReadonlyArray<string>;
  readonly onPick?: ((tag: string) => void) | undefined;
}) {
  if (props.tags.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {props.tags.map((tag) =>
        props.onPick ? (
          <button
            key={tag}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              props.onPick?.(tag);
            }}
            className="cursor-pointer rounded bg-muted px-1 text-3xs text-muted-foreground hover:text-foreground"
          >
            #{tag}
          </button>
        ) : (
          <span key={tag} className="rounded bg-muted px-1 text-3xs text-muted-foreground">
            #{tag}
          </span>
        ),
      )}
    </span>
  );
}

function Count(props: {
  readonly icon: ReactNode;
  readonly count: number;
  readonly label: string;
  readonly tone?: string;
}) {
  if (props.count <= 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className={cn(
              "inline-flex items-center gap-0.5 text-3xs text-muted-foreground [&_svg]:size-3",
              props.tone,
            )}
          />
        }
      >
        {props.icon}
        {props.count}
      </TooltipTrigger>
      <TooltipPopup side="top">{props.label}</TooltipPopup>
    </Tooltip>
  );
}

const WAITING_LABEL: Record<string, string> = {
  person: "Waiting on you",
  team: "With the team",
  clock: "Waiting to try again",
  task: "Waiting for another task",
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** What is going on with a task, in the few signs a card has room for. */
export function CardSigns(props: { readonly card: DeliveryCard }) {
  const { card } = props;
  const parts = relatedTaskGroups(card.parts);
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5" data-card-signs>
      {card.first ? (
        <span
          className="rounded bg-primary/15 px-1 text-3xs font-medium text-primary"
          data-card-first
          aria-label="Next: put first for the next free slots"
        >
          Next
        </span>
      ) : null}
      {card.set === "qualification" ? (
        <span
          className="rounded border border-border px-1 text-3xs text-muted-foreground"
          data-card-set="qualification"
        >
          Qualification
        </span>
      ) : null}
      <Count
        icon={<CircleHelpIcon />}
        count={card.questions + card.proposals}
        label={`${plural(card.questions, "question waits", "questions wait")} for your answer${
          card.proposals > 0
            ? `, and ${plural(card.proposals, "change waits", "changes wait")} to be confirmed`
            : ""
        }`}
        tone="font-medium text-amber-600 dark:text-amber-400"
      />
      <Count
        icon={<MessageSquareIcon />}
        count={card.unread}
        label={`${plural(card.unread, "message", "messages")} from the team since you last opened it`}
        tone="font-medium text-sky-600 dark:text-sky-400"
      />
      <Count
        icon={<HourglassIcon />}
        count={card.unanswered}
        label={`${plural(card.unanswered, "message", "messages")} of yours not yet taken up by the team`}
      />
      <Count
        icon={<SendIcon />}
        count={card.steers?.pending ?? 0}
        label={`${plural(card.steers?.pending ?? 0, "steer waits", "steers wait")} for the conversation's next turn`}
      />
      {/* A steer that did not arrive marks the card, and raises no Waiting on you: nothing blocks. */}
      <Count
        icon={<CircleAlertIcon />}
        count={card.steers?.failed ?? 0}
        label={`${plural(card.steers?.failed ?? 0, "steer", "steers")} did not reach the conversation. Open the task to see why.`}
        tone="text-warning"
      />
      <Count
        icon={<PaperclipIcon />}
        count={card.files}
        label={plural(card.files, "file", "files")}
      />
      <Count
        icon={<GitBranchIcon />}
        count={parts.current.length + parts.completed.length}
        label={`${parts.current.length} current parts, ${parts.completed.length} completed, ${parts.historical.length} historical. Open Related work for progress.`}
      />
    </span>
  );
}

export function QaVotes(props: { readonly qa: DeliveryCard["qa"] }) {
  if (!props.qa || props.qa.votes.length === 0) return null;
  const passed = props.qa.votes.filter((vote) => vote.verdict === "pass").length;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span tabIndex={0} className="inline-flex items-center gap-0.5" data-card-qa />}
      >
        {props.qa.votes.map((vote) => (
          <span
            key={vote.seat}
            className={cn(
              "size-2 rounded-full",
              vote.verdict === "pass" ? "bg-success" : "bg-destructive",
            )}
          />
        ))}
        <span className="pl-0.5 text-3xs text-muted-foreground">
          QA {passed}/{props.qa.needed ?? props.qa.votes.length}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="top">
        {props.qa.votes.map((vote) => `${vote.provider}: ${vote.verdict}`).join(", ")}
        {props.qa.needed ? `. ${props.qa.needed} providers have to pass.` : ""}
      </TooltipPopup>
    </Tooltip>
  );
}

export function QaReceiptCounts({ receipts }: { readonly receipts: DeliveryCard["qaReceipts"] }) {
  const gt = useGT();
  if (!receipts || receipts.count === 0) return null;
  const { count, pass, fail, blocked } = receipts;
  const summary = gt`QA receipts: ${{ pass }} pass, ${{ fail }} fail, ${{ blocked }} blocked`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            tabIndex={0}
            className="inline-flex items-center gap-1 text-3xs text-muted-foreground"
            aria-label={summary}
          />
        }
      >
        <span>{gt`QA receipts (${{ count }})`}</span>
        <span className="inline-flex items-center gap-0.5" aria-hidden>
          <span className="size-2 rounded-full bg-success" />
          {pass}
          <span className="size-2 rounded-full bg-destructive" />
          {fail}
          <span className="size-2 rounded-full bg-warning" />
          {blocked}
        </span>
      </TooltipTrigger>
      <TooltipPopup side="top">{summary}</TooltipPopup>
    </Tooltip>
  );
}

/** Who holds the task now: the seats working on it, or who it waits for. */
export function CardPeople(props: { readonly card: DeliveryCard }) {
  const { card } = props;
  return (
    <span className="flex items-center gap-1" data-card-people>
      {card.workers.map((worker) => (
        <Avatar
          key={`${worker.seat}:${worker.stage}`}
          seat
          working={!worker.waiting}
          name={worker.harness ?? worker.seat}
          detail={`${worker.seat} on ${harnessLabel(worker.harness)} ${
            worker.waiting
              ? `${waitingWords(worker.waiting)} before ${worker.stage}${worker.waitingWhy ? `: ${worker.waitingWhy}` : ""}`
              : `is working on ${worker.stage}`
          }${worker.specialist ? ` as ${worker.specialist}` : ""}`}
        />
      ))}
      {card.owner ? <Avatar name={card.owner} detail={`Owner: ${card.owner}`} /> : null}
    </span>
  );
}

/**
 * What was said on a task, for its card: how much, how much of it is new, and the last line. The
 * full text stays in the conversation. Every part is the engine's own count.
 */
export function CardActivity(props: { readonly card: DeliveryCard }) {
  const activity = cardActivityOf(props.card);
  if (activity === null) return null;
  return (
    <p
      className="flex min-w-0 items-baseline gap-1.5 text-2xs text-muted-foreground"
      data-card-activity
    >
      <span className="shrink-0 font-mono text-3xs" data-card-messages={activity.messages}>
        {plural(activity.messages, "message", "messages")}
      </span>
      {activity.unread > 0 ? (
        <span className="shrink-0 font-medium text-foreground" data-card-unread={activity.unread}>
          {activity.unread} new
        </span>
      ) : null}
      {activity.text ? (
        <span className="min-w-0 truncate" data-card-last>
          {activity.by ? `${activity.by}: ` : ""}
          {activity.text}
        </span>
      ) : null}
    </p>
  );
}

export function WaitingOn(props: { readonly card: DeliveryCard; readonly className?: string }) {
  const { card } = props;
  if (!card.waitingOn) return null;
  const onPerson = card.waitingOn === "person";
  const Icon = onPerson ? UserIcon : ClockIcon;
  return (
    <span
      data-waiting-on={card.waitingOn}
      className={cn(
        "inline-flex items-center gap-1 text-3xs [&_svg]:size-3",
        onPerson ? "font-medium text-warning-foreground" : "text-muted-foreground",
        props.className,
      )}
    >
      <Icon />
      {card.workers.length > 0
        ? nowLine(card)
        : card.stage && card.waitingOn === "team"
          ? `At ${card.stage}`
          : (WAITING_LABEL[card.waitingOn] ?? card.waitingOn)}
    </span>
  );
}

export function Age(props: {
  readonly at: string | null;
  readonly now: number;
  readonly label: string;
}) {
  const age = ageLabel(props.at, props.now);
  if (!age) return null;
  return (
    <Tooltip>
      <TooltipTrigger render={<span tabIndex={0} className="text-3xs text-muted-foreground" />}>
        {age}
      </TooltipTrigger>
      <TooltipPopup side="top">
        {props.label} {props.at}
      </TooltipPopup>
    </Tooltip>
  );
}

export function Row(props: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 text-xs">
      <span className="shrink-0 text-muted-foreground">{props.label}</span>
      <span className="min-w-0 text-right break-words">{props.children}</span>
    </div>
  );
}

/**
 * What became of the approved change, told apart: awaiting your decision, approved and not
 * published, a pull request open, merged, or a failed attempt with its reason. Approval is never
 * shown as publication, nor publication as a merge.
 */
export function PublicationRows(props: { readonly task: TaskView }) {
  const { task } = props;
  const publication = task.publications.at(-1) ?? null;
  const url = publication?.pullRequest?.url ?? null;
  const external = url !== null && /^https?:\/\//.test(url);
  const said =
    publication === null
      ? task.state === "approved"
        ? task.publishing.enabled
          ? `Approved, not published yet${task.publishing.blockers.length ? `: ${task.publishing.blockers.join("; ")}` : "."}`
          : `Approved, not published. ${task.publishing.why ?? ""}`
        : task.lane === "human-review"
          ? `None yet. Approving records acceptance${task.publishing.enabled ? "; then the approved commit is pushed and one pull request opened" : `. ${task.publishing.why ?? ""}`}. Nothing is merged.`
          : task.publishing.enabled
            ? "None yet. One is opened when a person approves the tested commit."
            : `None. ${task.publishing.why ?? ""}`
      : publication.state === "failed"
        ? `Publishing failed (attempt ${publication.attempts}): ${publication.error ?? "no reason given"}. Nothing was merged.`
        : publication.state === "merged"
          ? "Merged on the repository host."
          : publication.state === "closed"
            ? "Closed on the repository host without a merge."
            : publication.state === "pr-open"
              ? "Open for review. Merging is done on the repository host, not by the team."
              : `${publication.state}.`;
  return (
    <>
      <Row label="Pull request">
        <span
          className="flex flex-col items-end gap-0.5 text-right"
          data-task-related-pr={publication?.state ?? "none"}
        >
          {url ? (
            external ? (
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                className="text-primary underline-offset-2 hover:underline"
                data-task-related-pr-link
              >
                #{publication?.pullRequest?.number} on the repository host
              </a>
            ) : (
              <span className="font-mono text-3xs" data-task-related-pr-link>
                {url} (stand-in host)
              </span>
            )
          ) : null}
          <span>{said}</span>
        </span>
      </Row>
      {publication ? (
        <Row label="Branch">
          <span className="font-mono text-3xs break-all" data-task-related-branch>
            {publication.branch} · {publication.commit.slice(0, 10)}
          </span>
        </Row>
      ) : null}
    </>
  );
}

export const time = (iso: string) => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? iso
    : at.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
};

// Expanded controls need both width and height: landscape phones still need room for history.
export function MobileHelp(props: {
  readonly label: string;
  readonly children: React.ReactNode;
  /** Shown on every screen, not only a small one. */
  readonly always?: boolean;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            className={
              props.always ? undefined : "[@media(min-width:640px)_and_(min-height:600px)]:hidden"
            }
            aria-label={props.label}
          />
        }
      >
        <InfoIcon />
      </PopoverTrigger>
      <PopoverPopup side="top" className="max-w-[min(20rem,calc(100vw-2rem))]">
        <div className="text-xs">{props.children}</div>
      </PopoverPopup>
    </Popover>
  );
}
