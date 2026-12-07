import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, Objective, ObjectiveStatus } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { PencilIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  objectivesCreate,
  objectivesListAtom,
  objectivesRemove,
  objectivesUpdate,
} from "../../state/objectives";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Choice } from "../delivery/Choice";
import { when } from "../delivery/DeploymentInstance";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import {
  countByStatus,
  groupObjectives,
  productsOf,
  STATUS_CHOICES,
  STATUS_LABELS,
} from "./Objectives.logic";
import { ObjectiveDialog, type ObjectiveDraft } from "./ObjectiveDialog";

const ALL_PRODUCTS = "__all__";

const STATUS_BADGE: Record<ObjectiveStatus, "success" | "info" | "outline"> = {
  done: "success",
  in_progress: "info",
  not_started: "outline",
};

export function ObjectivesPage() {
  const environmentId = usePrimaryEnvironmentId();
  return (
    <SidebarInset>
      <div className="flex h-dvh min-h-0 flex-col overflow-hidden">
        <WorkspacePageHeader electron={isElectron}>
          <h1 className="py-2 text-sm font-medium">Objectives</h1>
        </WorkspacePageHeader>
        {environmentId ? (
          <ObjectivesContent key={environmentId} environmentId={environmentId} />
        ) : (
          <p className="p-6 text-sm text-muted-foreground">Connecting to T3 Code…</p>
        )}
      </div>
    </SidebarInset>
  );
}

function ObjectivesContent({ environmentId }: { environmentId: EnvironmentId }) {
  const query = useEnvironmentQuery(objectivesListAtom(environmentId));
  const canCreate = useAtomValue(objectivesCreate.permissionAtom(environmentId));
  const canChange = useAtomValue(objectivesUpdate.permissionAtom(environmentId));
  const canRemove = useAtomValue(objectivesRemove.permissionAtom(environmentId));
  const create = useAtomCommand(objectivesCreate);
  const update = useAtomCommand(objectivesUpdate);
  const remove = useAtomCommand(objectivesRemove);
  const [product, setProduct] = useState(ALL_PRODUCTS);
  const [editing, setEditing] = useState<Objective | "new" | null>(null);
  const [removing, setRemoving] = useState<Objective | null>(null);

  const all = query.data?.objectives ?? [];
  const products = productsOf(all);
  const shown = product === ALL_PRODUCTS ? all : all.filter((o) => o.product === product);
  const counts = countByStatus(shown);

  const save = async (draft: ObjectiveDraft) => {
    const result =
      editing === "new" || editing === null
        ? await create({ environmentId, input: draft })
        : await update({ environmentId, input: { id: editing.id, ...draft } });
    if (result._tag === "Success") setEditing(null);
  };

  return (
    <main className="scrollbar-gutter-both min-h-0 flex-1 overflow-auto p-4 md:p-6">
      <div className="mx-auto flex max-w-5xl flex-col gap-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold">Product goals</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              What is done, what is being worked on, and what has not started. Board tasks can be
              linked to the goal they serve.
            </p>
            <p className="mt-2 flex flex-wrap gap-2 text-xs" aria-label="Summary">
              <Badge variant="success">{counts.done} done</Badge>
              <Badge variant="info">{counts.in_progress} in progress</Badge>
              <Badge variant="outline">{counts.not_started} not started</Badge>
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div className="w-44">
              <Choice
                label="Product"
                value={product}
                items={[
                  { value: ALL_PRODUCTS, label: "All products" },
                  ...products.map((name) => ({ value: name, label: name })),
                ]}
                onChange={setProduct}
              />
            </div>
            <Button size="sm" variant="outline" onClick={query.refresh}>
              <RefreshCwIcon aria-hidden="true" />
              Refresh
            </Button>
            <Button size="sm" disabled={!canCreate} onClick={() => setEditing("new")}>
              <PlusIcon aria-hidden="true" />
              New objective
            </Button>
          </div>
        </div>

        {query.error ? (
          <p role="alert" className="text-sm text-destructive-foreground">
            {query.error}
          </p>
        ) : null}

        {query.data && shown.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No objectives yet</EmptyTitle>
              <EmptyDescription>
                Add the goals this product is working toward, then move each one along as work
                lands.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}

        {groupObjectives(shown).map((group) =>
          group.objectives.length === 0 ? null : (
            <section key={group.status} aria-labelledby={`objectives-${group.status}`}>
              <h3
                id={`objectives-${group.status}`}
                className="mb-2 text-sm font-medium text-muted-foreground"
              >
                {STATUS_LABELS[group.status]} · {group.objectives.length}
              </h3>
              <ul className="flex flex-col gap-2">
                {group.objectives.map((objective) => (
                  <ObjectiveRow
                    key={objective.id}
                    objective={objective}
                    showProduct={product === ALL_PRODUCTS && products.length > 1}
                    canChange={canChange}
                    canRemove={canRemove}
                    onStatus={(status) =>
                      void update({ environmentId, input: { id: objective.id, status } })
                    }
                    onEdit={() => setEditing(objective)}
                    onRemove={() => setRemoving(objective)}
                  />
                ))}
              </ul>
            </section>
          ),
        )}
      </div>

      {editing !== null ? (
        <ObjectiveDialog
          objective={editing === "new" ? null : editing}
          products={products}
          defaultProduct={product === ALL_PRODUCTS ? (products[0] ?? "") : product}
          onClose={() => setEditing(null)}
          onSave={save}
        />
      ) : null}

      <AlertDialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this objective?</AlertDialogTitle>
            <AlertDialogDescription>
              “{removing?.title}” is removed for everyone. Its linked board tasks are not changed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              variant="destructive"
              onClick={async () => {
                if (removing === null) return;
                const result = await remove({ environmentId, input: { id: removing.id } });
                if (result._tag === "Success") setRemoving(null);
              }}
            >
              Delete
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </main>
  );
}

function ObjectiveRow(props: {
  objective: Objective;
  showProduct: boolean;
  canChange: boolean;
  canRemove: boolean;
  onStatus: (status: ObjectiveStatus) => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { objective } = props;
  return (
    <li className="rounded-lg border bg-card p-3 text-card-foreground">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{objective.title}</span>
            <Badge variant={STATUS_BADGE[objective.status]}>
              {STATUS_LABELS[objective.status]}
            </Badge>
            {props.showProduct ? <Badge variant="secondary">{objective.product}</Badge> : null}
          </div>
          {objective.description ? (
            <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-sm text-muted-foreground">
              {objective.description}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {props.canChange ? (
            <Choice
              label={`Status of ${objective.title}`}
              value={objective.status}
              items={STATUS_CHOICES}
              onChange={(value) => props.onStatus(value as ObjectiveStatus)}
            />
          ) : null}
          {props.canChange ? (
            <Button size="icon-sm" variant="ghost" aria-label="Edit" onClick={props.onEdit}>
              <PencilIcon aria-hidden="true" />
            </Button>
          ) : null}
          {props.canRemove ? (
            <Button size="icon-sm" variant="ghost" aria-label="Delete" onClick={props.onRemove}>
              <Trash2Icon aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <div
          role="progressbar"
          aria-label={`${objective.title} progress`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={objective.progress}
          className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
        >
          <div
            className={objective.status === "done" ? "h-full bg-success" : "h-full bg-primary"}
            style={{ width: `${objective.progress}%` }}
          />
        </div>
        <span className="w-10 text-right text-xs tabular-nums text-muted-foreground">
          {objective.progress}%
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        {objective.taskIds.length > 0 ? (
          <span className="flex flex-wrap items-center gap-1">
            Tasks:
            {objective.taskIds.map((task) => (
              <Link
                key={task}
                to="/board"
                search={{ task }}
                className="rounded-sm border px-1 font-mono hover:bg-accent"
              >
                {task.length > 12 ? `${task.slice(0, 12)}…` : task}
              </Link>
            ))}
          </span>
        ) : null}
        <span>
          Updated {when(objective.updatedAt)}
          {objective.updatedBy.startsWith("agent") ? " by an agent" : ""}
        </span>
      </div>
    </li>
  );
}
