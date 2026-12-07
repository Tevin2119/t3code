import { OBJECTIVE_TASK_IDS_MAX, type Objective, type ObjectiveStatus } from "@t3tools/contracts";
import { XIcon } from "lucide-react";
import { useId, useState } from "react";

import { parseCards } from "../../lib/delivery";
import { boardSetOf } from "../../lib/deliveryBoard";
import {
  useBoardPreferences,
  useDeliveryEnabled,
  useDeliveryEnvironmentId,
  useDeliveryRead,
} from "../../state/delivery";
import { boardTaskSearchPath } from "../CommandPalette.logic";
import { Choice } from "../delivery/Choice";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { progressFor, STATUS_CHOICES } from "./Objectives.logic";

export interface ObjectiveDraft {
  readonly product: string;
  readonly title: string;
  readonly description: string;
  readonly status: ObjectiveStatus;
  readonly progress: number;
  readonly taskIds: ReadonlyArray<string>;
}

export function ObjectiveDialog(props: {
  objective: Objective | null;
  products: ReadonlyArray<string>;
  defaultProduct: string;
  onClose: () => void;
  onSave: (draft: ObjectiveDraft) => Promise<void>;
}) {
  const { objective } = props;
  const productListId = useId();
  const [product, setProduct] = useState(objective?.product ?? props.defaultProduct);
  const [title, setTitle] = useState(objective?.title ?? "");
  const [description, setDescription] = useState(objective?.description ?? "");
  const [status, setStatus] = useState<ObjectiveStatus>(objective?.status ?? "not_started");
  const [progress, setProgress] = useState(objective?.progress ?? 0);
  const [taskIds, setTaskIds] = useState<ReadonlyArray<string>>(objective?.taskIds ?? []);
  const [saving, setSaving] = useState(false);
  const settled = progressFor(status, progress);
  const valid = product.trim().length > 0 && title.trim().length > 0;

  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{objective ? "Edit objective" : "New objective"}</DialogTitle>
          <DialogDescription>
            A goal above board tasks. Done sets progress to 100%; not started sets it to 0%.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <label className="flex flex-col gap-1 text-sm">
              <span>Product</span>
              <Input
                nativeInput
                list={productListId}
                value={product}
                onChange={(event) => setProduct(event.target.value)}
              />
              <datalist id={productListId}>
                {props.products.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span>Title</span>
              <Input
                nativeInput
                value={title}
                maxLength={200}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span>Description</span>
              <Textarea
                value={description}
                maxLength={5000}
                onChange={(event) => setDescription(event.target.value)}
              />
            </label>
            <div className="flex flex-wrap gap-4">
              <label className="flex flex-col gap-1 text-sm">
                <span>Status</span>
                <Choice
                  label="Status"
                  value={status}
                  items={STATUS_CHOICES}
                  onChange={(value) => setStatus(value as ObjectiveStatus)}
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span>Progress (%)</span>
                <Input
                  nativeInput
                  type="number"
                  min={0}
                  max={100}
                  step={5}
                  className="w-24"
                  disabled={status !== "in_progress"}
                  value={settled}
                  onChange={(event) => {
                    const next = Math.round(Number(event.target.value));
                    setProgress(Number.isFinite(next) ? Math.min(100, Math.max(0, next)) : 0);
                  }}
                />
              </label>
            </div>
            <LinkedTasks taskIds={taskIds} onChange={setTaskIds} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={props.onClose}>
            Cancel
          </Button>
          <Button
            disabled={!valid || saving}
            onClick={() => {
              setSaving(true);
              void props
                .onSave({
                  product: product.trim(),
                  title: title.trim(),
                  description: description.trim(),
                  status,
                  progress: settled,
                  taskIds,
                })
                .finally(() => setSaving(false));
            }}
          >
            {objective ? "Save" : "Add objective"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Linked board tasks, found with the same search the command palette uses. */
function LinkedTasks(props: {
  taskIds: ReadonlyArray<string>;
  onChange: (taskIds: ReadonlyArray<string>) => void;
}) {
  const environmentId = useDeliveryEnvironmentId();
  const enabled = useDeliveryEnabled(environmentId);
  const { boardSet } = useBoardPreferences(environmentId);
  const [search, setSearch] = useState("");
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const path = boardTaskSearchPath(search, boardSetOf(boardSet));
  const read = useDeliveryRead(enabled && path ? environmentId : null, path);
  const found = parseCards(read.body).filter((card) => !props.taskIds.includes(card.id));
  const full = props.taskIds.length >= OBJECTIVE_TASK_IDS_MAX;

  return (
    <div className="flex flex-col gap-2 text-sm">
      <span>Linked board tasks</span>
      {props.taskIds.length > 0 ? (
        <ul className="flex flex-wrap gap-1">
          {props.taskIds.map((id) => (
            <li
              key={id}
              className="flex items-center gap-1 rounded-sm border px-1.5 py-0.5 text-xs"
            >
              <span className="max-w-60 truncate">{names.get(id) ?? id}</span>
              <button
                type="button"
                aria-label={`Unlink ${names.get(id) ?? id}`}
                className="text-muted-foreground hover:text-foreground"
                onClick={() => props.onChange(props.taskIds.filter((task) => task !== id))}
              >
                <XIcon className="size-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {enabled ? (
        <>
          <Input
            nativeInput
            type="search"
            placeholder="Search board tasks by title or #number"
            aria-label="Search board tasks to link"
            disabled={full}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {path && found.length > 0 ? (
            <ul className="max-h-40 overflow-auto rounded-md border">
              {found.slice(0, 20).map((card) => (
                <li key={card.id}>
                  <button
                    type="button"
                    className="flex w-full gap-2 px-2 py-1 text-left hover:bg-accent"
                    onClick={() => {
                      setNames(new Map(names).set(card.id, `#${card.number} ${card.title}`));
                      props.onChange([...props.taskIds, card.id]);
                    }}
                  >
                    <span className="text-muted-foreground tabular-nums">#{card.number}</span>
                    <span className="truncate">{card.title}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">Turn on Delivery to link board tasks.</p>
      )}
    </div>
  );
}
