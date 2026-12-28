import { useState } from "react";
import {
  seatSettingsToSend,
  type SeatChoice,
  type TaskView,
} from "@t3tools/client-runtime/delivery/delivery";
import { seatsChangedForTask } from "../../lib/deliverySeats";
import { useDeliveryAct, usePersonName, withSeatChoice } from "../../state/delivery";
import type { BoardTask } from "./BoardTaskContext";
import { SeatSettingsPanel } from "./SeatSettingsPanel";

/** Both task views edit the engine's roster. The current thread's lineup stays pinned. */
export function TaskSeatSettings({
  board,
  task,
}: {
  readonly board: BoardTask;
  readonly task: TaskView;
}) {
  const { environmentId } = board;
  const act = useDeliveryAct(environmentId, "task edit");
  const person = usePersonName();
  const [problems, setProblems] = useState<ReadonlyArray<string>>([]);
  const flow = task.flows.find((item) => item.id === task.workflow);
  // Keep the submitted choices visible until the engine refreshes this task.
  const [pendingSeats, setPendingSeats] = useState<{
    readonly updated: string;
    readonly choices: Readonly<Record<string, SeatChoice>>;
    readonly saving: boolean;
  } | null>(null);
  const choices =
    pendingSeats && (pendingSeats.saving || task.updated <= pendingSeats.updated)
      ? pendingSeats.choices
      : Object.fromEntries(task.settings.map((item) => [item.seat, item.set]));
  const changeSeat = async (seat: string, choice: SeatChoice) => {
    if (pendingSeats?.saving) return;
    setProblems([]);
    const next = withSeatChoice(choices, seat, choice);
    setPendingSeats({ updated: task.updated, choices: next, saving: true });
    const result = await act(`/api/tasks/${task.id}/edit`, {
      seats: seatSettingsToSend(task.settings, next),
      by: person,
    });
    if (result.ok) {
      setPendingSeats({ updated: task.updated, choices: next, saving: false });
    } else {
      setPendingSeats({ updated: task.updated, choices, saving: false });
      setProblems(result.problems.length > 0 ? result.problems : [result.why]);
    }
    board.refresh();
  };
  return (
    <div className="flex flex-col gap-2" data-task-seats>
      <p className="text-2xs text-muted-foreground">
        {task.workflow === "chat"
          ? "A change counts from the next message on."
          : "A run keeps the seats it started with. A change counts for the next run. A seat that is working when it is switched off is asked to stop."}
      </p>
      <div inert={board.stale || pendingSeats?.saving} aria-busy={pendingSeats?.saving}>
        <SeatSettingsPanel
          environmentId={environmentId}
          settings={task.settings}
          chosen={choices}
          taking={flow?.seats}
          onChange={(seat, choice) => void changeSeat(seat, choice)}
        />
      </div>
      {seatsChangedForTask(task.settings).length > 0 ? (
        <div
          className="rounded border border-border bg-muted/40 px-2 py-1.5 text-2xs"
          data-task-seats-changed
        >
          <p className="font-medium">
            Changed for this task only. The team's own setting is as it was.
          </p>
          <ul className="list-disc pl-4 text-muted-foreground">
            {seatsChangedForTask(task.settings).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {problems.length > 0 ? (
        <ul role="alert" className="list-disc pl-5 text-2xs text-warning" data-delivery-problem>
          {problems.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
