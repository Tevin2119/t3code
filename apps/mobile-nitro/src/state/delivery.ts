import { createDeliveryEnvironmentAtoms } from "@t3tools/client-runtime/state/delivery";
import { Atom } from "effect/reactivity";
import type { DeliveryThreadBinding } from "@t3tools/contracts";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { serverEnvironment } from "./server.ts";
import { environmentThreadShells } from "./threads.ts";

export const deliveryEnvironment = createDeliveryEnvironmentAtoms(connectionAtomRuntime, {
  threadShellAtom: environmentThreadShells.threadShellAtom,
  settingsAtom: serverEnvironment.settingsValueAtom,
  providersAtom: serverEnvironment.providersValueAtom,
});
export const emptyDeliveryBindingAtom = Atom.make<DeliveryThreadBinding | null>(null);
