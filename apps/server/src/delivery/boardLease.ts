import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import {
  NativeAttempt,
  nativeAttemptPath,
  briefMessageId,
  turnCommandId,
  seatCommandId,
} from "./boardTaskAttempts.ts";
import type { DeliveryService } from "./DeliveryService.ts";

// The board pass owns renewals. Queued provider turns can only use an existing live lease.
export class BoardLeases extends Context.Service<
  BoardLeases,
  Map<string, { threadId: string; verified: boolean; holder: Redacted.Redacted<string> }>
>()("t3/delivery/boardLease/BoardLeases") {}
export const layer = Layer.sync(BoardLeases, () => new Map());

export function matchesBinding(
  record: NativeAttempt,
  environmentId: string,
  threadId: ThreadId,
  childThreadId: string | null,
) {
  const binding = record.leadBinding;
  return (
    binding?.environmentId === environmentId &&
    binding.threadId === threadId &&
    binding.commandId ===
      (record.lead
        ? turnCommandId(briefMessageId(record.id))
        : seatCommandId(threadId, record.id)) &&
    binding.childThreadId === childThreadId &&
    record.owner === "t3-board:" + environmentId
  );
}

const decode = Schema.decodeUnknownOption(NativeAttempt);
// Replaying the same attachment checks the live lease, candidate, cancellation and run in one engine call.
export const authorizeLaunch = Effect.fn("BoardLease.authorizeLaunch")(function* (
  delivery: DeliveryService["Service"],
  record: NativeAttempt,
  holder: Redacted.Redacted<string>,
  environmentId: string,
  threadId: ThreadId,
  receipt: { runId: string } | { childThreadId: string },
) {
  const child = "childThreadId" in receipt ? receipt.childThreadId : null;
  if (record.lead !== (child === null) || !matchesBinding(record, environmentId, threadId, child))
    return false;
  const response = yield* delivery.nativeBuildAct({
    path: nativeAttemptPath(record.id) + "/attach",
    body: {
      owner: record.owner,
      holder: Redacted.value(holder),
      environmentId,
      ...(record.lead ? { threadId } : {}),
      ...receipt,
    },
  });
  const current = Option.getOrUndefined(decode(response.body));
  return (
    current?.id === record.id &&
    current.task === record.task &&
    current.run === record.run &&
    current.lead === record.lead &&
    current.leadCandidate === record.leadCandidate &&
    current.state === "claimed" &&
    !current.cancelRequested &&
    matchesBinding(current, environmentId, threadId, child) &&
    current.native?.environmentId === environmentId &&
    ("runId" in receipt
      ? current.native.threadId === threadId && current.native.runId === receipt.runId
      : current.native.childThreadId === child)
  );
});
