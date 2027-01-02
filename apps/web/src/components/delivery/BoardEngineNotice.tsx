import { Link } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, plural, part } from "gt-react";
import { BellIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { useState } from "react";
import { deliveryEnvironment, useDeliveryAct, usePersonName } from "../../state/delivery";
import { useEnvironmentQuery } from "../../state/query";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { EngineDownNotice } from "./EnginePanel";

export function BoardEngineNotice(props: ComponentProps<typeof EngineDownNotice>) {
  return (
    <BoardNotice summary="Delivery engine not reachable. Tap for details.">
      <EngineDownNotice {...props} />
    </BoardNotice>
  );
}

/**
 * Says so when this server holds no board approval key: without it no task links to a thread and
 * no step runs here. Silent on a server too old to tell.
 */
export function BoardApprovalKeyNotice(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const status = useEnvironmentQuery(
    deliveryEnvironment.boardApprovalKey({ environmentId: props.environmentId, input: {} }),
  );
  if (status.data?.source !== "none") return null;
  return (
    <BoardNotice summary={gt`Board approval key not set: tasks can't run in T3.`}>
      <p
        role="status"
        className="flex flex-wrap items-baseline gap-x-2 px-4 pt-2 text-sm text-warning"
        data-board-approval-key-missing
      >
        <span>{gt`Board approval key not set: tasks can't run in T3.`}</span>
        <Button
          size="xs"
          variant="link"
          render={<Link to="/settings/threads" search={{ machine: props.environmentId }} />}
        >
          {gt`Set it in Settings`}
        </Button>
      </p>
    </BoardNotice>
  );
}

export function BoardNotice({
  summary,
  children,
}: {
  readonly summary: string;
  readonly children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="hidden md:contents">{children}</div>
      <div className="min-w-0 shrink-0 px-4 pt-2 md:hidden">
        <Button
          size="xs"
          variant="ghost"
          className="max-w-full"
          onClick={() => setOpen(true)}
          aria-label="Read engine notice"
        >
          <span className="truncate">{summary}</span>
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Engine notice</DialogTitle>
          </DialogHeader>
          <DialogPanel>{children}</DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

/**
 * The board's engine notices behind one button with their count, listed in a dialog. Closing
 * needs no passphrase: the engine raises a notice again by itself if it happens again, so
 * closing only clears what has stopped happening.
 */
export function BoardNotices({
  environmentId,
  notices,
  onClosed,
}: {
  readonly environmentId: EnvironmentId;
  readonly notices: ReadonlyArray<{
    readonly key: string;
    readonly text: string;
    readonly count: number;
  }>;
  readonly onClosed: () => void;
}) {
  const gt = useGT();
  const act = useDeliveryAct(environmentId, "close engine notice");
  const person = usePersonName();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (notices.length === 0) return null;

  const close = async (keys: ReadonlyArray<string>) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const why = person ? `closed by ${person}` : "closed by a person";
    for (const key of keys) {
      const result = await act("/api/notices/close", { notice: key, why });
      if (!result.ok) {
        setProblem(result.why);
        break;
      }
    }
    setBusy(false);
    onClosed();
  };

  const label = gt`${plural({ count: notices.length }, { one: part`${{ count: notices.length }} engine notice`, other: part`${{ count: notices.length }} engine notices` })}`;
  return (
    <>
      <div className="shrink-0 px-4 pt-2">
        <Button size="xs" variant="outline" onClick={() => setOpen(true)} data-board-notices>
          <BellIcon aria-hidden="true" />
          {label}
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Engine notices`}</DialogTitle>
          </DialogHeader>
          <DialogPanel className="space-y-3">
            <p className="text-xs text-muted-foreground">
              {gt`The engine shows a notice again if it happens again.`}
            </p>
            <ul className="space-y-2">
              {notices.map((notice) => (
                <li key={notice.key} className="flex items-start gap-2">
                  <p className="min-w-0 flex-1 text-sm">
                    {notice.text}{" "}
                    <span className="text-xs text-muted-foreground">
                      {gt`${plural({ count: notice.count }, { one: "Seen once.", other: part`Seen ${{ count: notice.count }} times.` })}`}
                    </span>
                  </p>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void close([notice.key])}
                  >
                    {gt`Close`}
                  </Button>
                </li>
              ))}
            </ul>
            {problem ? <p className="text-xs text-destructive">{problem}</p> : null}
          </DialogPanel>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => void close(notices.map((notice) => notice.key))}
            >
              {gt`Close all`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
