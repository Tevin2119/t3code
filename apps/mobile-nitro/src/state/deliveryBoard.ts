import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { createSharedPoll } from "@t3tools/client-runtime/delivery/shared-poll";
import { deliveryReadDiagnostic } from "@t3tools/client-runtime/delivery/delivery-states";
import type { DeliveryPath, EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { deliveryBoardEnabled } from "../features/delivery/board.logic.ts";
import type { MessageResolver } from "../i18n/messages.ts";
import { currentAppState } from "../platform/deviceSignals.ts";
import { deliveryEnvironment } from "./delivery.ts";
import { environmentPresentations } from "./environments.ts";
import { formatQueryError } from "./forge.ts";
import { serverEnvironment } from "./server.ts";

const NO_READ = Atom.make(AsyncResult.initial<never, never>(false));

const orNoRead = <A, E>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
): Atom.Atom<AsyncResult.AsyncResult<A, E>> => atom ?? NO_READ;

// Web pauses on a hidden page; Nitro pauses while the app is in the background.
const pollDeliveryRead = createSharedPoll(() => currentAppState() === "active");

/** The connected environments whose servers have delivery on: those with a Board to open. */
export const deliveryEnvironmentsAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom).values()].flatMap((presentation) => {
    const environmentId = presentation.entry.target.environmentId;
    return presentation.connection.phase === "connected" &&
      deliveryBoardEnabled(get(serverEnvironment.settingsValueAtom(environmentId)))
      ? [{ environmentId, label: presentation.entry.target.label }]
      : [];
  }),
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
  return {
    body: AsyncResult.getOrElse(result, () => null)?.body ?? null,
    error: result._tag === "Failure" ? formatQueryError(result.cause, options.m) : null,
    /** web's split: the engine is down, or the read was refused for another reason. */
    unreachable: result._tag === "Failure" && deliveryReadDiagnostic(failure) === "unreachable",
    isPending: path !== null && result.waiting,
    refresh,
  };
}
