import {
  DELIVERY_HARNESS_BY_DRIVER,
  deliveryLimitedSeatPolicy,
  type DeliveryOrchestrationConfig,
} from "@t3tools/contracts/delivery";
import { type EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { useState } from "react";
import { type DeliveryTeam, selectableTeams } from "@t3tools/client-runtime/delivery/delivery";
import { resolveOrchestratorRoster } from "../../lib/orchestratorChat";
import type { ProviderInstanceEntry } from "../../providerInstances";
import {
  awaitPendingLineupMutation,
  deliveryEnvironment,
  trackLineupMutation,
  useDeliveryRead,
} from "../../state/delivery";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ModelEsque } from "../chat/providerIconUtils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useBoardTask } from "./BoardTaskContext";
import { TaskSeatSettings } from "./TaskSeatSettings";
import { TaskDisclosure } from "./TaskDisclosure";
import { NO_TEAM } from "./OrchestratorChatSetup";
import { type OrchestratorLineupValue, OrchestratorParticipants } from "./OrchestratorParticipants";

/** What is in force for a conversation, in the shape a person edits. */
function valueOfLineup(
  lineup: DeliveryOrchestrationConfig | undefined,
  team: DeliveryTeam | null,
): OrchestratorLineupValue {
  if (!lineup) return {};
  const seats = new Set(team?.seats.map((seat) => seat.seat));
  return {
    participantChoices: Object.fromEntries(
      (team?.seats ?? []).map((seat) => {
        const joined = lineup.participants.find((item) => item.seat === seat.seat);
        return [
          seat.seat,
          joined
            ? {
                included: true,
                modelSelection: joined.modelSelection,
                ...(joined.access ? { access: joined.access } : {}),
                ...(joined.picked ? { picked: true } : {}),
                ...(joined.substitute ? { substitute: joined.substitute } : {}),
              }
            : { included: false },
        ];
      }),
    ),
    extraParticipants: lineup.participants
      .filter((item) => !seats.has(item.seat))
      .map((item) => ({
        id: item.seat,
        role: item.role,
        modelSelection: item.modelSelection,
        ...(item.access ? { access: item.access } : {}),
        ...(item.substitute ? { substitute: item.substitute } : {}),
      })),
    ...(lineup.critique ? { critique: lineup.critique } : {}),
    ...(lineup.access ? { access: lineup.access } : {}),
    // A started conversation keeps its own answer; the team's default is for new ones.
    limitedSeat: deliveryLimitedSeatPolicy(lineup),
  };
}

/**
 * Changes who joins a conversation that has already started, from its next
 * message on. Every change is saved as it is made; one that would not make a
 * team stays visible with its reason until it does.
 */
export function OrchestratorLineup(props: {
  readonly environmentId: EnvironmentId;
  /** The project a thread that fixes a provider problem opens in. */
  readonly projectId?: ProjectId | null | undefined;
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly models: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  /** Starts a single chat with one participant; the team conversation is untouched. */
  readonly onFocusChat?: (participant: {
    readonly role: string;
    readonly modelSelection: ModelSelection;
  }) => void;
  /** A board task's conversation: the engine picks its team and models, so it is shown only. */
  readonly boardOwned?: boolean | undefined;
  /** What the conversation's lead runs on now, shown on a board task's lead seat. */
  readonly leadModelSelection?: ModelSelection | null | undefined;
  /** Leaves the team for ordinary chat; the composer remembers it server-side. */
  readonly onLeaveToSingle?: () => void;
}) {
  const { threadId } = props;
  const board = useBoardTask();
  const editableTask =
    props.boardOwned &&
    board?.thread?.threadId === threadId &&
    board.thread.environmentId === props.environmentId &&
    board.environmentId === props.environmentId &&
    !board.stale &&
    board.task &&
    board.task.settings.length > 0 &&
    !["approved", "rejected", "closed", "merged", "pr-open", "moved", "moving"].includes(
      board.task.state,
    )
      ? board.task
      : null;
  const state = useEnvironmentQuery(
    deliveryEnvironment.threadBinding({
      environmentId: props.environmentId,
      input: { threadId },
    }),
  );
  const setLineup = useAtomCommand(deliveryEnvironment.setThreadLineup, {
    label: "change participants",
    reportFailure: false,
  });
  const read = useDeliveryRead(props.environmentId, "/api/teams");
  const teams = selectableTeams(read.body);
  // A change already shown but not saved yet; absent, the panel shows what is in force.
  const [edit, setEdit] = useState<{
    readonly team: string | null | undefined;
    readonly value: OrchestratorLineupValue | undefined;
  }>({ team: undefined, value: undefined });
  const [failure, setFailure] = useState<string | null>(null);

  // A board task's team is the board's: a person's binding saved on its thread is not shown.
  const binding = props.boardOwned ? null : (state.data?.binding ?? null);
  const lineup = state.data?.boardLineup ?? state.data?.lineup;
  const teamName = binding?.team ?? (edit.team !== undefined ? edit.team : (lineup?.team ?? null));
  const team = teams.find((item) => item.team === teamName) ?? null;
  // A board task's thread is bound to no team: its lead holds the team's lead seat, as the board
  // reads it, on whatever model it runs now, a hand-off's included.
  const boardLead =
    props.boardOwned && !binding
      ? (team?.seats.find((seat) => seat.role === "team-lead") ??
        team?.seats.find((seat) => seat.seat === "lead"))
      : undefined;
  const value = edit.value ?? valueOfLineup(lineup, team);
  const resolveFor = (forTeam: DeliveryTeam | null, forValue: OrchestratorLineupValue) =>
    resolveOrchestratorRoster({
      team: forTeam,
      teamless: forTeam === null,
      // A conversation bound to no team names the one its participants take their roles from.
      ...(binding === null && forTeam ? { callsTeam: forTeam.team } : {}),
      choices: forValue.participantChoices,
      entries: props.entries,
      critique: forValue.critique,
      access: forValue.access,
      limitedSeat: forValue.limitedSeat,
      extras: forValue.extraParticipants,
      orchestrator: {
        harness:
          binding?.harness ??
          boardLead?.harness ??
          (props.driver ? (DELIVERY_HARNESS_BY_DRIVER[props.driver] ?? null) : null),
        role: binding?.role ?? boardLead?.role ?? null,
        ...(boardLead ? { seat: boardLead.seat } : {}),
        ...(boardLead && props.leadModelSelection
          ? { modelSelection: props.leadModelSelection }
          : {}),
      },
    });
  const roster = resolveFor(team, value);

  const apply = async (
    orchestration: DeliveryOrchestrationConfig | null,
    appliedEdit: typeof edit,
  ) => {
    setFailure(null);
    // Lineup saves for one thread run one at a time, in the order made.
    await awaitPendingLineupMutation(threadId);
    const result = await trackLineupMutation(
      threadId,
      setLineup({
        environmentId: props.environmentId,
        input: { threadId, orchestration },
      }),
    );
    if (result._tag === "Failure") {
      setFailure("The participants could not be changed. Try again.");
      setEdit({ team: undefined, value: undefined });
      state.refresh();
      return;
    }
    // Only clear a change that has not been replaced by a newer one.
    setEdit((current) =>
      current === appliedEdit ? { team: undefined, value: undefined } : current,
    );
    state.refresh();
  };

  const change = (nextTeam: string | null | undefined, nextValue: OrchestratorLineupValue) => {
    if (props.boardOwned) return;
    const nextEdit = { team: nextTeam, value: nextValue };
    setEdit(nextEdit);
    const candidateTeam =
      nextTeam !== undefined ? (teams.find((item) => item.team === nextTeam) ?? null) : team;
    const candidate = resolveFor(candidateTeam, nextValue);
    if (candidate.configuration) void apply(candidate.configuration, nextEdit);
  };

  if (state.data === null) {
    return (
      <p role="status" className="p-3 text-xs text-muted-foreground">
        {state.error ?? "Loading this conversation's participants…"}
      </p>
    );
  }

  return (
    <div className="flex max-h-96 flex-col gap-3 overflow-y-auto p-3" data-orchestrator-lineup>
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium">Orchestrator</span>
        {binding || (props.boardOwned && teamName) ? (
          <Badge variant="secondary" data-orchestrator-lineup-team={binding?.team ?? teamName}>
            Team {binding?.team ?? teamName}
          </Badge>
        ) : null}
      </div>
      {editableTask && board ? (
        <TaskDisclosure title="Seat settings" defaultOpen={false}>
          <TaskSeatSettings key={editableTask.id} board={board} task={editableTask} />
        </TaskDisclosure>
      ) : (
        <p className="text-xs text-muted-foreground">
          {props.boardOwned
            ? "The board picks this task's team and models. Change them on the board."
            : lineup
              ? "Changes here join or leave from your next message on."
              : "Bring participants into this conversation. From your next message they contribute first and this chat's model brings the results together."}
        </p>
      )}
      {binding || props.boardOwned ? null : (
        <Select
          value={team?.team ?? NO_TEAM}
          onValueChange={(next) => {
            if (typeof next !== "string" || !next) return;
            // Another team's seats are another lineup; added participants come along.
            change(
              next === NO_TEAM ? null : next,
              value.extraParticipants ? { extraParticipants: value.extraParticipants } : {},
            );
          }}
        >
          <SelectTrigger aria-label="Team to bring in">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value={NO_TEAM}>No team: choose your own participants</SelectItem>
            {teams.map((item) => (
              <SelectItem key={item.team} value={item.team}>
                {item.team}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      {read.error ? (
        <p role="alert" className="text-xs text-warning">
          {read.error}
        </p>
      ) : null}
      <OrchestratorParticipants
        environmentId={props.environmentId}
        projectId={props.projectId ?? null}
        team={team}
        value={value}
        onChange={(patch) => change(undefined, { ...value, ...patch })}
        roster={roster}
        entries={props.entries}
        models={props.models}
        boardOwned={props.boardOwned}
        {...(props.onFocusChat && !props.boardOwned ? { onFocus: props.onFocusChat } : {})}
        {...(binding ? { about: "A conversation keeps the team it started with." } : {})}
        {...(lineup && props.onLeaveToSingle && !props.boardOwned
          ? {
              footer: (
                <Button size="xs" variant="ghost" onClick={props.onLeaveToSingle}>
                  Use ordinary chat
                </Button>
              ),
            }
          : {})}
      />
      {failure ? (
        <p role="alert" className="text-xs text-warning">
          {failure}
        </p>
      ) : null}
    </div>
  );
}
