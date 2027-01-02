import { T, useGT } from "gt-react";
import type { DeliveryBoardExecutionMode } from "@t3tools/contracts/boardAgentTools";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";

import { parseBoardExecutionMode } from "@t3tools/client-runtime/delivery/board-delivery";
import {
  useBoardStore,
  useDeliveryRead,
  usePersonName,
  useSavedKeyEngineControl,
  useServe,
} from "../../state/delivery";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

/**
 * Who runs a board's model steps: the engine's own workers or T3 threads. The server previews
 * the change, then saves it with its approval key on a confirm of that preview, signed by a person.
 */
export function BoardExecutionControls(props: {
  readonly environmentId: EnvironmentId;
  readonly board: string;
}) {
  const gt = useGT();
  const labels = { engine: gt`Engine workers`, t3: gt`T3 threads` };
  const read = useDeliveryRead(props.environmentId, `/api/boards/${props.board}/execution`);
  const control = useSavedKeyEngineControl(props.environmentId);
  const serve = useServe(props.environmentId);
  const person = usePersonName();
  const setPerson = useBoardStore((state) => state.setPerson);
  const [saved, setSaved] = useState<DeliveryBoardExecutionMode | null>(null);
  const [pending, setPending] = useState<{
    readonly mode: DeliveryBoardExecutionMode;
    readonly token: string;
  } | null>(null);
  const [name, setName] = useState(person);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // Engines without the read route answer an error: the mode is then unknown, not "engine".
  const current = saved ?? (read.error ? null : parseBoardExecutionMode(read.body));

  const preview = (mode: DeliveryBoardExecutionMode) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    void serve.run({ action: "execution", board: props.board, mode }).then((outcome) => {
      setBusy(false);
      if (!outcome.ok) return setProblem(outcome.why);
      if (outcome.result.state === "current") return setSaved(mode);
      if (outcome.result.dryRunToken === null) return setProblem(outcome.result.note);
      setName(person);
      setPending({ mode, token: outcome.result.dryRunToken });
    });
  };

  const confirm = () => {
    const by = name.trim();
    if (!pending || !by || busy) return;
    setBusy(true);
    setProblem(null);
    void serve
      .run({
        action: "execution",
        board: props.board,
        mode: pending.mode,
        confirm: true,
        dryRunToken: pending.token,
        by,
      })
      .then((outcome) => {
        setBusy(false);
        // A refused confirm spends its preview: the person picks the mode again.
        if (!outcome.ok) {
          setPending(null);
          return setProblem(outcome.why);
        }
        setPerson(by);
        setSaved(outcome.result.mode ?? pending.mode);
        setPending(null);
        read.refresh();
      });
  };

  return (
    <section className="min-w-0 space-y-2" aria-label={gt`Board execution`} data-board-execution>
      <h3 className="text-sm font-medium">
        <T>Board execution</T>
      </h3>
      <p className="text-xs text-muted-foreground">
        <T>
          Who runs this board's model steps. Runs admitted after a change take the new mode; runs in
          flight keep theirs.
        </T>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={current}
          disabled={busy || !serve.allowed}
          onValueChange={(value) => {
            if ((value === "engine" || value === "t3") && value !== current) preview(value);
          }}
        >
          <SelectTrigger aria-label={gt`Who runs this board's model steps`} size="sm">
            <SelectValue placeholder={gt`Not reported`}>
              {current ? labels[current] : gt`Not reported`}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="engine">{labels.engine}</SelectItem>
            <SelectItem value="t3">{labels.t3}</SelectItem>
          </SelectPopup>
        </Select>
        {!control.usable ? (
          <span className="text-xs text-muted-foreground">
            <T>Save the board approval key in Settings to change this.</T>
          </span>
        ) : current === null ? (
          <span className="text-xs text-muted-foreground">
            <T>This engine does not report the current mode. Runs default to engine workers.</T>
          </span>
        ) : null}
      </div>
      {problem && pending === null ? <p className="text-xs text-warning">{problem}</p> : null}
      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        {pending ? (
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                <T>Switch board execution</T>
              </AlertDialogTitle>
              <AlertDialogDescription>
                {pending.mode === "t3"
                  ? gt`New runs on this board take their model steps in T3 threads.`
                  : gt`New runs on this board take their model steps in the engine's workers.`}
              </AlertDialogDescription>
              <Input
                aria-label={gt`Your name`}
                placeholder={gt`Your name`}
                autoComplete="name"
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
              {problem ? <p className="text-xs text-warning">{problem}</p> : null}
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>
                <T>Cancel</T>
              </AlertDialogClose>
              <Button disabled={!control.usable || busy || !name.trim()} onClick={confirm}>
                {busy ? gt`Saving…` : gt`Switch to ${{ mode: labels[pending.mode] }}`}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        ) : null}
      </AlertDialog>
    </section>
  );
}
