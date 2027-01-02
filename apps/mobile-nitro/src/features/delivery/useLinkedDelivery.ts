import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { linkedBoardsLinks } from "@t3tools/client-runtime/delivery/linked-boards";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import type { MessageResolver } from "../../i18n/messages.ts";
import { deliveryEnvironment } from "../../state/delivery.ts";
import { formatQueryError } from "../../state/forge.ts";

const NO_READ = Atom.make(AsyncResult.initial<never, never>(false));

/**
 * A linked read, as web's: the first refresh asks with `fresh: true`, its own query, so it runs at
 * once; without it the server answers from what it read within its cache's window.
 */
function useLinkedQuery<A, E>(
  atomFor: (fresh: boolean) => Atom.Atom<AsyncResult.AsyncResult<A, E>> | null,
  m: MessageResolver,
) {
  const [fresh, setFresh] = useState(false);
  const atom = atomFor(fresh) ?? NO_READ;
  const result = useAtomValue(atom);
  const rerun = useAtomRefresh(atom);
  return {
    data: AsyncResult.getOrElse(result, () => null) as A | null,
    error: result._tag === "Failure" ? formatQueryError(result.cause, m) : null,
    isPending: result._tag === "Initial" || result.waiting,
    refresh: () => (fresh ? rerun() : setFresh(true)),
  };
}

/** The machines this environment links to, each with its shared boards; null while they read. */
export function useLinkedBoards(environmentId: EnvironmentId | null, m: MessageResolver) {
  const read = useLinkedQuery(
    (fresh) =>
      environmentId === null
        ? null
        : deliveryEnvironment.linkedBoards({ environmentId, input: fresh ? { fresh } : {} }),
    m,
  );
  return { ...read, links: read.data === null ? null : linkedBoardsLinks(read.data) };
}

/** One of a linked machine's boards, with its lanes. */
export function useLinkedBoard(
  environmentId: EnvironmentId,
  peerEnvironmentId: EnvironmentId,
  boardId: string | null,
  m: MessageResolver,
) {
  const read = useLinkedQuery(
    (fresh) =>
      boardId === null
        ? null
        : deliveryEnvironment.linkedBoard({
            environmentId,
            input: fresh
              ? { peerEnvironmentId, boardId, fresh: true }
              : { peerEnvironmentId, boardId },
          }),
    m,
  );
  return { ...read, board: read.data?.data ?? null, diagnostic: read.data?.diagnostic ?? null };
}

/** A linked machine's task: its facts, the messages said on it, and its timeline. */
export function useLinkedTask(
  environmentId: EnvironmentId,
  peerEnvironmentId: EnvironmentId,
  taskId: string,
  m: MessageResolver,
) {
  const read = useLinkedQuery(
    (fresh) =>
      deliveryEnvironment.linkedTask({
        environmentId,
        input: fresh ? { peerEnvironmentId, taskId, fresh: true } : { peerEnvironmentId, taskId },
      }),
    m,
  );
  return { ...read, task: read.data?.data ?? null, diagnostic: read.data?.diagnostic ?? null };
}
