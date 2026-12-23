import { createDeliveryEnvironmentAtoms } from "@t3tools/client-runtime/state/delivery";
import { createSharedPoll } from "@t3tools/client-runtime/delivery/shared-poll";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import {
  DELIVERY_DEFAULT_TEAM,
  type BoardTaskFiling,
  type BoardThreadFilingInput,
  type DeliveryEngineControlInput,
  type DeliveryServeInput,
  type DeliveryServeResult,
  type DeploymentPortInput,
  type EnvironmentId,
  type LinkedDeliveryDiagnostic,
} from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentSettings } from "../hooks/useSettings";
import {
  deliveryFailureProblems,
  deliveryFailureText,
  deliveryRequestBody,
  isStaleReading,
  readsRefreshedBy,
  type SeatChoice,
} from "@t3tools/client-runtime/delivery/delivery";
import { linkedBoardsLinks } from "@t3tools/client-runtime/delivery/linked-boards";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  NO_FILTERS,
  type BoardFilters,
  type BoardGrouping,
} from "@t3tools/client-runtime/delivery/delivery-board";
import { deliveryEnvironmentChoice } from "@t3tools/client-runtime/delivery/delivery";
import type {
  OrchestratorAccess,
  OrchestratorCritique,
  OrchestratorExtraParticipant,
  OrchestratorLimitedSeat,
  OrchestratorParticipantChoice,
} from "../lib/orchestratorChat";
import { boardPreferencesOf, useBoardStore } from "./deliveryBoard";
import { useEnvironments, usePrimaryEnvironmentId } from "./environments";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { environmentThreadShells } from "./threads";
import { useAtomCommand } from "./use-atom-command";

export type { SeatChoice };
export { useBoardStore } from "./deliveryBoard";

export const deliveryEnvironment = createDeliveryEnvironmentAtoms(connectionAtomRuntime, {
  threadShellAtom: environmentThreadShells.threadShellAtom,
  settingsAtom: serverEnvironment.settingsValueAtom,
  providersAtom: serverEnvironment.providersValueAtom,
});

const pollDeliveryRead = createSharedPoll(
  () => typeof document === "undefined" || document.visibilityState === "visible",
);

/** Whether this environment has a delivery engine turned on. */
export function useDeliveryEnabled(environmentId: EnvironmentId | null): boolean {
  return useEnvironmentSettings(
    // A disconnected environment reads defaults, where delivery is off.
    (environmentId ?? "") as EnvironmentId,
    (settings) => settings.delivery?.enabled === true,
  );
}

/**
 * Reads an engine path through the server. With `pollMs` the reading is
 * refreshed while the component is mounted and the page is visible, since a
 * team works for minutes and the engine has no push channel yet. Every
 * component polling the same reading shares one timer.
 */
export function useDeliveryRead(
  environmentId: EnvironmentId | null,
  path: string | null,
  options: { readonly pollMs?: number } = {},
) {
  const atom =
    environmentId && path
      ? deliveryEnvironment.read({ environmentId, input: { path: path as never } })
      : null;
  const query = useEnvironmentQuery(atom);
  const { refresh } = query;
  const pollMs = options.pollMs;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll the engine while mounted because delivery has no push channel.
  useEffect(() => {
    if (!atom || !pollMs) return;
    return pollDeliveryRead(atom, pollMs, refresh);
  }, [atom, pollMs, refresh]);
  return {
    body: query.data?.body ?? null,
    readAt: query.data?.readAt ?? null,
    error: query.error,
    /** The failure itself, so a screen can name which diagnostic it is. */
    failure: query.failure,
    isPending: query.isPending,
    refresh,
  };
}

/** Whether a reading is old enough to say so. Rechecked on a slow clock, not on every render. */
export function useStaleReading(readAt: string | null): boolean {
  // The clock only moves forward on its timer. A fresh reading is newer than the clock, so it
  // is never taken for stale, and an old one turns stale within five seconds.
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Advance the freshness clock while mounted and release its timer on unmount.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  return isStaleReading(readAt, now);
}

/** The time, for ages shown on cards. Moves once a minute, which is as fine as an age is shown. */
export function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Advance card ages while mounted and release the clock timer on unmount.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

export type DeliveryActResult =
  | { readonly ok: true; readonly body: unknown }
  | {
      readonly ok: false;
      readonly status: number | null;
      readonly why: string;
      /** What the engine listed when it refused, one entry for each thing that is wrong. */
      readonly problems: ReadonlyArray<string>;
    };

export function deliveryStatus(failure: unknown): number | null {
  if (typeof failure !== "object" || failure === null) return null;
  if ("status" in failure && typeof failure.status === "number") return failure.status;
  if (
    "_tag" in failure &&
    (failure._tag === "EnvironmentScopeRequiredError" ||
      failure._tag === "EnvironmentOperationForbiddenError" ||
      failure._tag === "EnvironmentAuthInvalidError")
  )
    return 403;
  return null;
}

/** Asks the engine to do something, and answers with what it said or why it refused. */
export function useDeliveryAct(environmentId: EnvironmentId | null, label: string) {
  const act = useAtomCommand(deliveryEnvironment.act, { label, reportFailure: false });
  return async (path: string, body: unknown = {}): Promise<DeliveryActResult> => {
    if (!environmentId) {
      return { ok: false, why: "No environment is connected.", problems: [], status: null };
    }
    const result = await act({
      environmentId,
      input: { path: path as never, body: deliveryRequestBody(body) },
    });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      return {
        ok: false,
        status: deliveryStatus(failure),
        why: deliveryFailureText(failure),
        problems: deliveryFailureProblems(failure),
      };
    }
    // A catalogue the write changed is read again wherever it is shown, not only by the caller.
    for (const read of readsRefreshedBy(path)) {
      appAtomRegistry.refresh(
        deliveryEnvironment.read({ environmentId, input: { path: read as never } }),
      );
    }
    return { ok: true, body: result.value.body };
  };
}

/**
 * Keyed engine controls (stop, restart, update, defer, channel) with the approval key saved on
 * the server, when one is saved and this connection may use it. Otherwise `usable` is false and
 * the panel asks for the passphrase.
 */
export function useSavedKeyEngineControl(environmentId: EnvironmentId) {
  const allowed = useAtomValue(deliveryEnvironment.engineControl.permissionAtom(environmentId));
  const status = useEnvironmentQuery(
    deliveryEnvironment.boardApprovalKey({ environmentId, input: {} }),
  );
  const run = useAtomCommand(deliveryEnvironment.engineControl, {
    label: "engine control",
    reportFailure: false,
  });
  return {
    usable: allowed && status.data != null && status.data.source !== "none",
    run: async (input: DeliveryEngineControlInput): Promise<DeliveryActResult> => {
      const result = await run({ environmentId, input });
      return result._tag === "Failure"
        ? {
            ok: false,
            status: null,
            why: deliveryFailureText(squashAtomCommandFailure(result)),
            problems: [],
          }
        : {
            ok: true,
            // The panel reads receipts in the engine's own shape; the server sent only these.
            body: {
              accepted: result.value.state === "accepted",
              action: result.value.action,
              id: result.value.id,
              commit: result.value.commit,
              channel: result.value.channel,
            },
          };
    },
  };
}

/**
 * The server's preview-then-confirm serving operations (`delivery.serve`): a board's execution
 * mode, and T3 and engine updates. A change needs its preview's token and a person's name.
 */
export function useServe(environmentId: EnvironmentId) {
  const allowed = useAtomValue(deliveryEnvironment.serve.permissionAtom(environmentId));
  const run = useAtomCommand(deliveryEnvironment.serve, {
    label: "serve",
    reportFailure: false,
  });
  return {
    allowed,
    run: async (
      input: DeliveryServeInput,
    ): Promise<{ ok: true; result: DeliveryServeResult } | { ok: false; why: string }> => {
      const result = await run({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, why: deliveryFailureText(squashAtomCommandFailure(result)) }
        : { ok: true, result: result.value };
    },
  };
}

/** Port to app from a release line: whether this connection may, and the filing itself. */
export function useFilePort(environmentId: EnvironmentId) {
  const allowed = useAtomValue(deliveryEnvironment.filePort.permissionAtom(environmentId));
  const file = useAtomCommand(deliveryEnvironment.filePort, {
    label: "port to app",
    reportFailure: false,
  });
  return {
    allowed,
    file: async (
      input: DeploymentPortInput,
    ): Promise<{ ok: true; filing: typeof BoardTaskFiling.Type } | { ok: false; why: string }> => {
      const result = await file({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, why: deliveryFailureText(squashAtomCommandFailure(result)) }
        : { ok: true, filing: result.value };
    },
  };
}

/** File a task from a thread: whether this connection may, and the filing itself. */
export function useFileThreadTask(environmentId: EnvironmentId) {
  const allowed = useAtomValue(deliveryEnvironment.fileThreadTask.permissionAtom(environmentId));
  const file = useAtomCommand(deliveryEnvironment.fileThreadTask, {
    label: "file a task from this thread",
    reportFailure: false,
  });
  return {
    allowed,
    file: async (
      input: BoardThreadFilingInput,
    ): Promise<{ ok: true; filing: typeof BoardTaskFiling.Type } | { ok: false; why: string }> => {
      const result = await file({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, why: deliveryFailureText(squashAtomCommandFailure(result)) }
        : { ok: true, filing: result.value };
    },
  };
}

/** Reads the engine once, outside of rendering: a piece of a file, for one. */
export function useDeliveryFetch(environmentId: EnvironmentId | null) {
  const read = useAtomCommand(deliveryEnvironment.fetch, {
    label: "delivery read",
    reportFailure: false,
  });
  return async (path: string): Promise<DeliveryActResult> => {
    if (!environmentId) {
      return { ok: false, why: "No environment is connected.", problems: [], status: null };
    }
    const result = await read({ environmentId, input: { path: path as never } });
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      return {
        ok: false,
        status: deliveryStatus(failure),
        why: deliveryFailureText(failure),
        problems: [],
      };
    }
    return { ok: true, body: result.value.body };
  };
}

/** The machines this environment links to, each with its shared boards, or null while they read. */
export function useLinkedBoards(environmentId: EnvironmentId | null) {
  const { fresh, refresh } = useLinkedFreshToggle();
  const query = useEnvironmentQuery(
    environmentId
      ? deliveryEnvironment.linkedBoards({
          environmentId,
          input: fresh ? { fresh: true } : {},
        })
      : null,
  );
  const links = query.data ? linkedBoardsLinks(query.data) : null;
  return {
    data: links,
    diagnostic: query.data?.diagnostic ?? null,
    error: query.error,
    isPending: query.isPending,
    links,
    refresh: () => refresh(query.refresh),
  };
}

/**
 * A linked read refreshed on demand: the first refresh asks with `fresh: true`, which is its
 * own query and so runs at once, and later refreshes re-run that one. Without it the server
 * serves what it read of the same request within its cache's window.
 */
function useLinkedFreshToggle() {
  const [fresh, setFresh] = useState(false);
  return {
    fresh,
    refresh: (rerun: () => void) => (fresh ? rerun() : setFresh(true)),
  };
}

/** A linked machine's shared board: its lanes and cards, read through the link. */
export function useLinkedBoard(
  environmentId: EnvironmentId | null,
  peerEnvironmentId: EnvironmentId | null,
  boardId: string | null,
) {
  const { fresh, refresh } = useLinkedFreshToggle();
  const query = useEnvironmentQuery(
    environmentId && peerEnvironmentId && boardId
      ? deliveryEnvironment.linkedBoard({
          environmentId,
          input: fresh
            ? { peerEnvironmentId, boardId, fresh: true }
            : { peerEnvironmentId, boardId },
        })
      : null,
  );
  return {
    board: query.data?.data ?? null,
    diagnostic: query.data?.diagnostic ?? null,
    error: query.error,
    isPending: query.isPending,
    refresh: () => refresh(query.refresh),
  };
}

/** A linked machine's task: its facts, the messages said on it, and its timeline. */
export function useLinkedTask(
  environmentId: EnvironmentId | null,
  peerEnvironmentId: EnvironmentId | null,
  taskId: string | null,
) {
  const { fresh, refresh } = useLinkedFreshToggle();
  const query = useEnvironmentQuery(
    environmentId && peerEnvironmentId && taskId
      ? deliveryEnvironment.linkedTask({
          environmentId,
          input: fresh ? { peerEnvironmentId, taskId, fresh: true } : { peerEnvironmentId, taskId },
        })
      : null,
  );
  return {
    task: query.data?.data ?? null,
    diagnostic: query.data?.diagnostic ?? null,
    error: query.error,
    isPending: query.isPending,
    refresh: () => refresh(query.refresh),
  };
}

/** What a linked machine's search answered: cards, newest first. */
export function useLinkedSearch(
  environmentId: EnvironmentId | null,
  peerEnvironmentId: EnvironmentId | null,
  q: string,
  boardId: string | null,
) {
  const query = useEnvironmentQuery(
    environmentId && peerEnvironmentId && q
      ? deliveryEnvironment.linkedSearch({
          environmentId,
          input: {
            peerEnvironmentId,
            q,
            ...(boardId ? { boardId } : {}),
          },
        })
      : null,
  );
  return {
    cards: query.data?.data?.tasks ?? null,
    diagnostic: query.data?.diagnostic ?? null,
    error: query.error,
    isPending: query.isPending,
  };
}

/** What became of an action sent over a link: what the link said, or why it could not be asked. */
export type LinkedActionOutcome =
  | {
      readonly ok: true;
      readonly diagnostic: LinkedDeliveryDiagnostic | null;
      readonly message?: string;
    }
  | { readonly ok: false; readonly why: string };

/**
 * The commands a linked task takes: comment, answer, pause or resume, and steer. Each is sent
 * for one task of the machine; each answers what the link said, and a read-only link answers
 * with its diagnostic rather than refusing loudly.
 */
export function useLinkedTaskCommands(input: {
  readonly environmentId: EnvironmentId | null;
  readonly peerEnvironmentId: EnvironmentId;
}) {
  const { environmentId, peerEnvironmentId } = input;
  const comment = useAtomCommand(deliveryEnvironment.linkedComment, {
    label: "linked task comment",
    reportFailure: false,
  });
  const answer = useAtomCommand(deliveryEnvironment.linkedAnswer, {
    label: "linked task answer",
    reportFailure: false,
  });
  const control = useAtomCommand(deliveryEnvironment.linkedControl, {
    label: "linked task control",
    reportFailure: false,
  });
  const steer = useAtomCommand(deliveryEnvironment.linkedSteer, {
    label: "linked task steer",
    reportFailure: false,
  });
  const allowed = useAtomValue(deliveryEnvironment.linkedComment.permissionAtom(environmentId));
  const controlAllowed = useAtomValue(
    deliveryEnvironment.linkedControl.permissionAtom(environmentId),
  );
  const unavailable = () =>
    Promise.resolve({ ok: false, why: "No environment is connected." } as const);
  if (environmentId === null) {
    return {
      allowed: false,
      controlAllowed: false,
      comment: unavailable,
      answer: unavailable,
      control: unavailable,
      steer: unavailable,
    };
  }
  const outcome = async (
    call: () => Promise<
      AtomCommandResult<Omit<Extract<LinkedActionOutcome, { ok: true }>, "ok">, unknown>
    >,
  ): Promise<LinkedActionOutcome> => {
    const result = await call();
    if (result._tag === "Failure") {
      return { ok: false, why: String(squashAtomCommandFailure(result)) };
    }
    return { ok: true, ...result.value };
  };
  return {
    allowed,
    controlAllowed,
    comment: (taskId: string, text: string) =>
      outcome(() => comment({ environmentId, input: { peerEnvironmentId, taskId, text } })),
    answer: (
      taskId: string,
      replyTo: number,
      answerBody: { readonly text: string } | { readonly option: string },
    ) =>
      outcome(() =>
        answer({
          environmentId,
          input: { peerEnvironmentId, taskId, replyTo, answer: answerBody },
        }),
      ),
    control: (taskId: string, action: "pause" | "resume") =>
      outcome(() => control({ environmentId, input: { peerEnvironmentId, taskId, action } })),
    steer: (taskId: string, text: string) =>
      outcome(() => steer({ environmentId, input: { peerEnvironmentId, taskId, text } })),
  };
}

/** What became of a setting only the owning machine changes: its new value, or why not. */
type OwnerSettingOutcome = { readonly ok: true } | { readonly ok: false; readonly why: string };

const ownerOutcome = <A>(result: AtomCommandResult<A, unknown>): OwnerSettingOutcome =>
  result._tag === "Failure"
    ? { ok: false, why: String(squashAtomCommandFailure(result)) }
    : { ok: true };

/** Sets whether a board of this environment is shared with the machines linked to it. */
export function useSetBoardLinkedVisibility(environmentId: EnvironmentId | null) {
  const set = useAtomCommand(deliveryEnvironment.setBoardLinkedVisibility, {
    label: "board linked visibility",
    reportFailure: false,
  });
  const person = usePersonName();
  const allowed = useAtomValue(
    deliveryEnvironment.setBoardLinkedVisibility.permissionAtom(environmentId ?? null),
  );
  return {
    allowed,
    set: (boardId: string, visibility: "shared" | "private"): Promise<OwnerSettingOutcome> =>
      environmentId === null
        ? Promise.resolve({ ok: false, why: "No environment is connected." })
        : set({ environmentId, input: { boardId, visibility, by: person } }).then(ownerOutcome),
  };
}

/** Sets whether a task of this environment is hidden from the machines linked to it. */
export function useSetTaskLinkedHidden(environmentId: EnvironmentId | null) {
  const set = useAtomCommand(deliveryEnvironment.setTaskLinkedHidden, {
    label: "task linked hidden",
    reportFailure: false,
  });
  const person = usePersonName();
  const allowed = useAtomValue(
    deliveryEnvironment.setTaskLinkedHidden.permissionAtom(environmentId ?? null),
  );
  return {
    allowed,
    set: (taskId: string, hidden: boolean): Promise<OwnerSettingOutcome> =>
      environmentId === null
        ? Promise.resolve({ ok: false, why: "No environment is connected." })
        : set({ environmentId, input: { taskId, hidden, by: person } }).then(ownerOutcome),
  };
}

export interface DraftTeamChoice {
  /** Null is "No team": the thread starts as an ordinary one. */
  readonly team: string | null;
  readonly role: string | null;
}

interface DeliveryDraftState {
  readonly choices: Record<string, DraftTeamChoice>;
  /**
   * What of its seat each draft has taken over, as one key. What the seat runs
   * on is taken over once for each seat, so that what a person chooses after
   * that stands. Kept apart from the choices: a draft that starts from the
   * remembered team has a seat too, and has made no choice.
   */
  readonly inherited: Record<string, string>;
  /**
   * The team last chosen on each environment, by environment id. Null is "No
   * team". New threads there start from it. Only the team's name is kept.
   */
  readonly remembered: Record<string, string | null>;
  /** Sets the choice of this thread alone. What is remembered for the environment stands. */
  readonly setChoice: (threadId: string, choice: DraftTeamChoice) => void;
  /** A person choosing in the picker: the thread's choice, remembered for the environment. */
  readonly chooseTeam: (
    threadId: string,
    environmentId: string | null,
    choice: DraftTeamChoice,
  ) => void;
  /** Remembers a team chosen elsewhere, as in Orchestrator mode. */
  readonly rememberTeam: (environmentId: string | null, team: string | null) => void;
  readonly markInherited: (threadId: string, key: string) => void;
  readonly clearChoice: (threadId: string) => void;
}

const MAX_INHERITED_MARKS = 200;

/**
 * The mark of a thread that was sent. What it runs on is the person's from
 * then on: no seat is taken over any more, whatever the picker shows while
 * the thread is on its way.
 */
export const SEAT_TAKEOVER_OVER = "sent";

const withMark = (marks: Record<string, string>, threadId: string, key: string) => ({
  // The newest are kept. A thread that was sent long ago needs no mark.
  ...Object.fromEntries(
    Object.entries(marks)
      .filter(([id]) => id !== threadId)
      .slice(-(MAX_INHERITED_MARKS - 1)),
  ),
  [threadId]: key,
});

/** The team chosen for a thread that has not been sent yet. Kept across reloads. */
export const useDeliveryDraftStore = create<DeliveryDraftState>()(
  persist(
    (set) => ({
      choices: {},
      inherited: {},
      remembered: {},
      setChoice: (threadId, choice) =>
        set((state) => ({ choices: { ...state.choices, [threadId]: choice } })),
      chooseTeam: (threadId, environmentId, choice) =>
        set((state) => ({
          choices: { ...state.choices, [threadId]: choice },
          ...(environmentId
            ? { remembered: { ...state.remembered, [environmentId]: choice.team } }
            : {}),
        })),
      rememberTeam: (environmentId, team) =>
        set((state) =>
          environmentId ? { remembered: { ...state.remembered, [environmentId]: team } } : state,
        ),
      markInherited: (threadId, key) =>
        set((state) =>
          state.inherited[threadId] === key || state.inherited[threadId] === SEAT_TAKEOVER_OVER
            ? state
            : { inherited: withMark(state.inherited, threadId, key) },
        ),
      clearChoice: (threadId) => {
        // A sent thread's orchestrator draft is spent with its team choice: the
        // saved lineup decides who receives every message after the first.
        useOrchestratorDraftStore.getState().leave(threadId);
        set((state) => {
          // The choice is cleared when the thread is sent, while the picker is still
          // shown. It then shows the remembered team, whose seat must not be taken over.
          const { [threadId]: _removed, ...rest } = state.choices;
          return {
            choices: rest,
            inherited: withMark(state.inherited, threadId, SEAT_TAKEOVER_OVER),
          };
        });
      },
    }),
    { name: "t3code:delivery-draft-teams:v1" },
  ),
);

/** A new thread is an ordinary one, with no team, unless the person chose otherwise. */
export const DEFAULT_DRAFT_TEAM_CHOICE: DraftTeamChoice = { team: null, role: null };

const rememberedTeam = (
  remembered: Record<string, string | null>,
  environmentId: string | null | undefined,
): string | null => (environmentId ? (remembered[environmentId] ?? null) : null);

/** The team last chosen on this environment, or null for "No team" and for none. */
export function readRememberedTeam(environmentId: string | null | undefined): string | null {
  return rememberedTeam(useDeliveryDraftStore.getState().remembered, environmentId);
}

const inheritedChoice = (team: string | null): DraftTeamChoice =>
  team === null ? DEFAULT_DRAFT_TEAM_CHOICE : { team, role: null };

/**
 * What the person chose for this thread, else the team remembered for its
 * environment, else "No team". A remembered team may be gone since: the
 * choice is held against the list of teams with `resolveDraftTeam`.
 */
export function readDraftTeamChoice(
  threadId: string,
  environmentId: string | null | undefined,
): DraftTeamChoice {
  const state = useDeliveryDraftStore.getState();
  return (
    state.choices[threadId] ?? inheritedChoice(rememberedTeam(state.remembered, environmentId))
  );
}

/** Whether the person chose for this thread, as opposed to the remembered team standing in. */
export function hasDraftTeamChoice(threadId: string): boolean {
  return threadId in useDeliveryDraftStore.getState().choices;
}

export function useHasDraftTeamChoice(threadId: string | null): boolean {
  return useDeliveryDraftStore((state) => threadId !== null && threadId in state.choices);
}

export function useDraftTeamChoice(
  threadId: string | null,
  environmentId: string | null | undefined,
): DraftTeamChoice {
  const chosen = useDeliveryDraftStore((state) =>
    threadId ? (state.choices[threadId] ?? null) : null,
  );
  const remembered = useDeliveryDraftStore((state) =>
    rememberedTeam(state.remembered, environmentId),
  );
  const inherited = useMemo(() => inheritedChoice(remembered), [remembered]);
  return chosen ?? inherited;
}

/** Replaces what is chosen for a seat, dropping what was set back to the team default. */
export function withSeatChoice(
  seats: Readonly<Record<string, SeatChoice>>,
  seat: string,
  choice: SeatChoice,
): Record<string, SeatChoice> {
  const kept = Object.fromEntries(
    Object.entries(choice).filter(([, value]) => typeof value === "string" && value !== ""),
  );
  const { [seat]: _previous, ...others } = seats;
  return Object.keys(kept).length > 0 ? { ...others, [seat]: kept } : others;
}

/** A workflow being prepared in the composer. It is saved to the engine as a draft. */
export interface OrchestratorDraft {
  readonly participantChoices?: Readonly<Record<string, OrchestratorParticipantChoice>>;
  /** Participants added for this conversation only; never saved to the team. */
  readonly extraParticipants?: ReadonlyArray<OrchestratorExtraParticipant>;
  /** When participants critique each other; absent is the first message only. */
  readonly critique?: OrchestratorCritique;
  /** The access participants run with; absent is the conversation's own. */
  readonly access?: OrchestratorAccess | undefined;
  /** When a seat is limited; absent is the team profile's default, else swap automatically. */
  readonly limitedSeat?: OrchestratorLimitedSeat | undefined;
  /** No team behind the conversation: every participant is added by hand. */
  readonly teamless?: boolean;
  readonly started?: boolean;
  readonly viewTask?: string | null;
  readonly team: string;
  readonly workflow: string;
  readonly seats: Readonly<Record<string, SeatChoice>>;
  /** The engine's id for the draft, once it has been saved there. */
  readonly engineThread: string | null;
  /** The text as it was when last saved, to tell a saved draft from a changed one. */
  readonly savedText: string | null;
  readonly board?: string | null;
  readonly useProjectFolder?: boolean;
  /**
   * Set on a draft whose team was taken from what is remembered and has not
   * been held against a list that offers a team yet: an empty list leaves an
   * unsaved draft waiting. Nothing is saved or started until it has. A draft
   * without it is not waiting.
   */
  readonly awaitingTeams?: boolean;
}

/** What the composer's controls are doing, for the buttons that stand in the place of Send. */
export interface OrchestratorActivity {
  readonly busy: "save" | "start" | null;
  /** Why the workflow cannot be started now, or null when it can. */
  readonly blocked: string | null;
  /** Whether the draft's team is still to be held against the list of teams. */
  readonly awaitingTeams: boolean;
  readonly teamAvailabilityReason: string | null;
  readonly team: string | null;
  /** `new` before the first save, then `saved` or `changed`. */
  readonly saved: "new" | "saved" | "changed";
  /** The flow that would be started: a chat, a plan, a review or a delivery. */
  readonly flow: string | null;
}

export const IDLE_ORCHESTRATOR_ACTIVITY: OrchestratorActivity = {
  busy: null,
  blocked: null,
  awaitingTeams: false,
  teamAvailabilityReason: null,
  team: null,
  saved: "new",
  flow: null,
};

interface OrchestratorDraftState {
  /** Threads whose composer is in Orchestrator mode, with what was chosen there. */
  readonly drafts: Record<string, OrchestratorDraft>;
  /** Counts what was asked of the composer's controls, so they can act on it. */
  readonly saveRequests: Record<string, number>;
  readonly startRequests: Record<string, number>;
  readonly activity: Record<string, OrchestratorActivity>;
  /** Starts a draft from the team remembered for the environment, else the default team. */
  readonly enter: (threadId: string, environmentId: string | null) => void;
  readonly leave: (threadId: string) => void;
  readonly update: (threadId: string, patch: Partial<OrchestratorDraft>) => void;
  /** A person choosing a team: it stands whatever the list says, and is remembered. */
  readonly chooseTeam: (threadId: string, environmentId: string | null, team: string) => void;
  // Reconcile unsaved defaults only after a nonempty catalog arrives; preserve explicit or saved teams.
  readonly reconcileTeam: (threadId: string, teams: ReadonlyArray<string>) => void;
  /** Replaces what is chosen for one seat. */
  readonly setSeat: (threadId: string, seat: string, choice: SeatChoice) => void;
  readonly requestSave: (threadId: string) => void;
  readonly requestStart: (threadId: string) => void;
  readonly setActivity: (threadId: string, activity: OrchestratorActivity) => void;
}

const newOrchestratorDraft = (team: string): OrchestratorDraft => ({
  team,
  // Empty until the team is read: the flow is then the one the team runs by default.
  workflow: "",
  seats: {},
  engineThread: null,
  savedText: null,
  awaitingTeams: true,
});

export const useOrchestratorDraftStore = create<OrchestratorDraftState>()(
  persist(
    (set) => ({
      drafts: {},
      saveRequests: {},
      startRequests: {},
      activity: {},
      enter: (threadId, environmentId) =>
        set((state) =>
          threadId in state.drafts
            ? state
            : {
                drafts: {
                  ...state.drafts,
                  [threadId]: newOrchestratorDraft(
                    readRememberedTeam(environmentId) ?? DELIVERY_DEFAULT_TEAM,
                  ),
                },
              },
        ),
      leave: (threadId) =>
        set((state) => {
          if (!(threadId in state.drafts)) return state;
          const { [threadId]: _removed, ...rest } = state.drafts;
          const { [threadId]: _activity, ...activity } = state.activity;
          return { drafts: rest, activity };
        }),
      update: (threadId, patch) =>
        set((state) => {
          const current = state.drafts[threadId];
          if (!current) return state;
          // Settings made for one team's seats mean nothing for another's.
          const seats =
            patch.team !== undefined && patch.team !== current.team && patch.seats === undefined
              ? {}
              : (patch.seats ?? current.seats);
          return {
            drafts: {
              ...state.drafts,
              [threadId]: {
                ...current,
                ...patch,
                seats,
                ...(patch.team !== undefined &&
                patch.team !== current.team &&
                current.participantChoices
                  ? { participantChoices: {} }
                  : {}),
              },
            },
          };
        }),
      chooseTeam: (threadId, environmentId, team) => {
        set((state) => {
          const current = state.drafts[threadId];
          if (!current) return state;
          const { awaitingTeams: _settled, ...settled } = current;
          const seats = team === current.team ? current.seats : {};
          return {
            drafts: {
              ...state.drafts,
              [threadId]: {
                ...settled,
                team,
                seats,
                ...(team !== current.team && current.participantChoices
                  ? { participantChoices: {} }
                  : {}),
              },
            },
          };
        });
        useDeliveryDraftStore.getState().rememberTeam(environmentId, team);
      },
      reconcileTeam: (threadId, teams) =>
        set((state) => {
          const current = state.drafts[threadId];
          if (!current?.awaitingTeams) return state;
          if (current.engineThread === null && teams.length === 0) return state;
          const { awaitingTeams: _settled, ...settled } = current;
          const next =
            current.engineThread !== null || teams.includes(current.team)
              ? settled
              : {
                  ...settled,
                  team: teams.includes(DELIVERY_DEFAULT_TEAM) ? DELIVERY_DEFAULT_TEAM : teams[0]!,
                  workflow: "",
                  seats: {},
                  ...(current.participantChoices ? { participantChoices: {} } : {}),
                };
          return { drafts: { ...state.drafts, [threadId]: next } };
        }),
      setSeat: (threadId, seat, choice) =>
        set((state) => {
          const current = state.drafts[threadId];
          if (!current) return state;
          const seats = withSeatChoice(current.seats, seat, choice);
          return { drafts: { ...state.drafts, [threadId]: { ...current, seats } } };
        }),
      requestSave: (threadId) =>
        set((state) => ({
          saveRequests: {
            ...state.saveRequests,
            [threadId]: (state.saveRequests[threadId] ?? 0) + 1,
          },
        })),
      requestStart: (threadId) =>
        set((state) => ({
          startRequests: {
            ...state.startRequests,
            [threadId]: (state.startRequests[threadId] ?? 0) + 1,
          },
        })),
      setActivity: (threadId, activity) =>
        set((state) => {
          const current = state.activity[threadId];
          if (
            current &&
            current.busy === activity.busy &&
            current.blocked === activity.blocked &&
            current.awaitingTeams === activity.awaitingTeams &&
            current.teamAvailabilityReason === activity.teamAvailabilityReason &&
            current.team === activity.team &&
            current.flow === activity.flow &&
            current.saved === activity.saved
          ) {
            return state;
          }
          return { activity: { ...state.activity, [threadId]: activity } };
        }),
    }),
    {
      name: "t3code:delivery-orchestrator-drafts:v1",
      partialize: (state) => ({ drafts: state.drafts }),
    },
  ),
);

/** The task a started chat workflow shows in place of its draft, or null while it is a draft. */
export function orchestratorDraftTask(draft: OrchestratorDraft | undefined): string | null {
  return draft?.started && ["chat", "non-code"].includes(draft.workflow)
    ? (draft.viewTask ?? draft.engineThread)
    : null;
}

/** A draft that became a task is not offered again as a new thread. */
export function hasStartedOrchestratorTask(threadId: string): boolean {
  return orchestratorDraftTask(useOrchestratorDraftStore.getState().drafts[threadId]) !== null;
}

export function useOrchestratorDraft(threadId: string | null): OrchestratorDraft | null {
  return useOrchestratorDraftStore((state) => (threadId ? (state.drafts[threadId] ?? null) : null));
}

/**
 * Lineup saves still in flight, by thread. A send that races one waits, so it
 * speaks to the roster that is actually saved and never to the one it replaces.
 */
const pendingLineupMutations = new Map<string, Promise<unknown>>();

/** Runs a lineup save and keeps it reachable until it settles, so sends can wait on it. */
export function trackLineupMutation<T>(threadId: string, mutation: Promise<T>): Promise<T> {
  const tracked = mutation.finally(() => {
    if (pendingLineupMutations.get(threadId) === tracked) {
      pendingLineupMutations.delete(threadId);
    }
  });
  pendingLineupMutations.set(threadId, tracked);
  return tracked;
}

/** Waits for a lineup save that started earlier, if one is still running. */
export async function awaitPendingLineupMutation(threadId: string): Promise<void> {
  const pending = pendingLineupMutations.get(threadId);
  if (pending) await pending.catch(() => {});
}

export function useBoardPreferences(environment: string | null) {
  return useBoardStore((state) => boardPreferencesOf(state, environment));
}

export function useBoardControls(environment: string | null) {
  const update = useBoardStore((state) => state.updateBoard);
  return {
    setBoardSet: (boardSet: string) => update(environment, () => ({ boardSet })),
    setView: (view: string) => update(environment, () => ({ view })),
    setFilters: (patch: Partial<BoardFilters>) =>
      update(environment, (current) => ({ filters: { ...current.filters, ...patch } })),
    clearFilters: () => update(environment, () => ({ filters: NO_FILTERS })),
    setGrouping: (grouping: BoardGrouping) => update(environment, () => ({ grouping })),
    foldLane: (lane: string, folded: boolean) =>
      update(environment, (current) => ({ laneFolds: { ...current.laneFolds, [lane]: folded } })),
    foldPanel: (group: string, folded: boolean) =>
      update(environment, (current) => ({
        panelFolds: { ...current.panelFolds, [group]: folded },
      })),
  };
}

/** The name to write on what is done. Empty, the engine writes "person". */
export function usePersonName(): string {
  return useBoardStore((state) => state.person.trim());
}

// Prefer the pinned or conversation environment, then the connected Board choice, then this window.
// Disabling delivery does not change which environment owns the displayed tasks.
export function useDeliveryEnvironmentId(
  fromConversation: string | null = null,
  requested: string | null = null,
): EnvironmentId | null {
  const primary = usePrimaryEnvironmentId();
  const chosen = useBoardStore((state) => state.deliveryEnvironment);
  const { environments, isReady } = useEnvironments();
  const connected = environments.map((environment) => environment.environmentId);
  return deliveryEnvironmentChoice({
    fromConversation,
    chosen,
    requested,
    isReady,
    connected,
    primary,
  });
}

export function enterOrchestratorChat(threadId: string, environmentId: string | null): void {
  useOrchestratorDraftStore.getState().enter(threadId, environmentId);
  const draft = useOrchestratorDraftStore.getState().drafts[threadId];
  if (draft && !useDeliveryDraftStore.getState().choices[threadId]) {
    useDeliveryDraftStore.getState().chooseTeam(threadId, environmentId, {
      team: draft.team,
      role: null,
    });
  }
}
