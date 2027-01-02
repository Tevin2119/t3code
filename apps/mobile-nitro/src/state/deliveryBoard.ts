import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { createSharedPoll } from "@t3tools/client-runtime/delivery/shared-poll";
import { deliveryReadDiagnostic } from "@t3tools/client-runtime/delivery/delivery-states";
import type { DeliveryPath } from "@t3tools/contracts/delivery";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";

import { deliveryBoardEnabled } from "../features/delivery/board.logic.ts";
import type { MessageResolver } from "../i18n/messages.ts";
import { currentAppState } from "../platform/deviceSignals.ts";
import { deliveryEnvironment } from "./delivery.ts";
import { deliveryReadValue } from "./deliveryRead.logic.ts";
import { formatQueryError } from "./forge.ts";
import { serverEnvironment } from "./server.ts";
import { workspaceConnections } from "./threadList.ts";

const NO_READ = Atom.make(AsyncResult.initial<never, never>(false));

const orNoRead = <A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
): Atom.Atom<AsyncResult.AsyncResult<A, E>> => atom ?? NO_READ;

// Web pauses on a hidden page; Nitro pauses while the app is in the background.
const pollDeliveryRead = createSharedPoll(() => currentAppState() === "active");

/** The connected environments whose servers have delivery on: those with a Board to open. */
export const deliveryEnvironmentsAtom = Atom.make((get) =>
  get(workspaceConnections.environmentsAtom).filter(
    (environment) =>
      environment.connectionState === "connected" &&
      deliveryBoardEnabled(get(serverEnvironment.settingsValueAtom(environment.environmentId))),
  ),
);

/** Whether the environment's server has delivery on, as web decides before showing its Board. */
export function useDeliveryBoardEnabled(environmentId: EnvironmentId): boolean {
  return useAtomValue(serverEnvironment.settingsValueAtom(environmentId), deliveryBoardEnabled);
}

/**
 * web's useDeliveryRead: an engine path read through the server, polled every `pollMs` while
 * `polling` (the screen is focused), since the engine has no push channel. Null `path` reads nothing.
 */
export function useDeliveryRead(
  environmentId: EnvironmentId,
  path: string | null,
  options: { readonly pollMs: number; readonly polling: boolean; readonly m: MessageResolver },
) {
  const atom = orNoRead(
    path === null
      ? null
      : deliveryEnvironment.read({ environmentId, input: { path: path as DeliveryPath } }),
  );
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  const { pollMs, polling } = options;
  useEffect(() => {
    if (path === null || !polling) return;
    return pollDeliveryRead(atom, pollMs, refresh);
  }, [atom, path, pollMs, polling, refresh]);
  const failure =
    result._tag === "Failure" ? Option.getOrNull(Cause.findErrorOption(result.cause)) : null;
  const { body, readAt } = deliveryReadValue(result);
  return {
    body,
    /** When the server read the engine: what web's stale check compares against. */
    readAt,
    error: result._tag === "Failure" ? formatQueryError(result.cause, options.m) : null,
    /** web's split: the engine is down, or the read was refused for another reason. */
    unreachable: result._tag === "Failure" && deliveryReadDiagnostic(failure) === "unreachable",
    /** Nothing has answered yet; an answer without a body is read, not loading. */
    isPending: path !== null && result._tag === "Initial",
    refresh,
  };
}
