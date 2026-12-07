import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import type { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

const objectivesList = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:objectives:list",
  tag: WS_METHODS.objectivesList,
  staleTimeMs: 15_000,
  idleTtlMs: 5 * 60_000,
  // Teammates and agents change objectives too; this is a small read, only while the page is open.
  refreshIntervalMs: 30_000,
});

export const objectivesListAtom = (environmentId: EnvironmentId) =>
  objectivesList({ environmentId, input: {} });

const refreshList = (
  target: { readonly environmentId: EnvironmentId },
  registry: AtomRegistry.AtomRegistry,
) => Effect.sync(() => registry.refresh(objectivesListAtom(target.environmentId)));

export const objectivesCreate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:objectives:create",
  tag: WS_METHODS.objectivesCreate,
  onSuccess: refreshList,
});

export const objectivesUpdate = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:objectives:update",
  tag: WS_METHODS.objectivesUpdate,
  onSuccess: refreshList,
});

export const objectivesRemove = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:objectives:remove",
  tag: WS_METHODS.objectivesRemove,
  onSuccess: refreshList,
});
