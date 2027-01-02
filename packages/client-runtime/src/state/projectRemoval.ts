import { isServerOwnedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { type OrchestrationV2ShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import { type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * The threads of these projects that the server started for itself, such as a board task's
 * conversation. The shell leaves their rows out and counts them instead, as of its last snapshot;
 * a server that does not count sends every row, so the larger of the two is used.
 */
export function serverOwnedThreadCount(input: {
  readonly members: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
  }>;
  readonly counted: (
    environmentId: EnvironmentId,
  ) => OrchestrationV2ShellSnapshot["serverOwnedThreads"];
  /** The rows this client holds. */
  readonly threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "lineage">
  >;
}): number {
  let total = 0;
  for (const member of input.members) {
    const counted =
      input.counted(member.environmentId)?.find((entry) => entry.projectId === member.id)?.count ??
      0;
    const held = input.threads.filter(
      (thread) =>
        thread.environmentId === member.environmentId &&
        thread.projectId === member.id &&
        isServerOwnedThreadLineage(thread.lineage),
    ).length;
    total += Math.max(counted, held);
  }
  return total;
}

/** An archived board task conversation, as `delivery.archivedBoardThreads` lists it. */
type ArchivedServerOwnedThread = { readonly projectId: ProjectId };

/**
 * The archived board task conversations of these projects. The shell's count covers only the
 * active ones, and a removal keeps the archived ones, so each environment is asked for its list.
 * An environment that does not answer in time, or has no such list, counts as none: the
 * confirmation must not wait on it.
 */
export async function archivedServerOwnedThreadCount(input: {
  readonly members: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
  }>;
  readonly read: (
    environmentId: EnvironmentId,
  ) => Promise<ReadonlyArray<ArchivedServerOwnedThread> | null>;
  readonly timeoutMs?: number;
}): Promise<number> {
  const environmentIds = [...new Set(input.members.map((member) => member.environmentId))];
  const counts = await Promise.all(
    environmentIds.map(async (environmentId) => {
      const rows = await Effect.runPromise(
        Effect.tryPromise({ try: () => input.read(environmentId), catch: () => null }).pipe(
          Effect.timeoutOption(input.timeoutMs ?? 2_000),
          Effect.map(Option.getOrNull),
          Effect.orElseSucceed(() => null),
        ),
      );
      const projectIds = new Set(
        input.members
          .filter((member) => member.environmentId === environmentId)
          .map((member) => member.id),
      );
      return (rows ?? []).filter((row) => projectIds.has(row.projectId)).length;
    }),
  );
  return counts.reduce((total, count) => total + count, 0);
}

export function planProjectRemoval<
  Thread extends Pick<EnvironmentThreadShell, "id" | "environmentId" | "projectId" | "lineage">,
>(
  options: {
    readonly members: ReadonlyArray<
      Pick<EnvironmentProject, "id" | "environmentId" | "title" | "workspaceRoot"> & {
        readonly environmentLabel?: string | null;
      }
    >;
    readonly groupMemberCount: number;
    readonly hasOtherMembers: boolean;
    /** Every checkout of the project, `members` included; only `draftMoves` reads it. */
    readonly checkouts: ReadonlyArray<Pick<EnvironmentProject, "id" | "environmentId">>;
    readonly displayName: string;
    readonly threads: ReadonlyArray<Thread>;
    /** The members' threads this client does not hold: older settled threads its shell left out. */
    readonly unloadedThreadCount?: number;
    /** The members' server-owned threads, which are archived, not deleted: `serverOwnedThreadCount`. */
    readonly serverOwnedThreadCount?: number;
    /** The members' board task conversations already archived, which are kept: `archivedServerOwnedThreadCount`. */
    readonly archivedServerOwnedThreadCount?: number;
    /** The shell sequence `threads` were read at, per environment. */
    readonly snapshotSequence?: (environmentId: EnvironmentId) => number | undefined;
  },
  resolve: M = mSource,
) {
  const { members, groupMemberCount, hasOtherMembers, displayName, threads } = options;
  const memberKeys = new Set(members.map((member) => `${member.environmentId}:${member.id}`));
  const projectThreads = threads.filter((thread) =>
    memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
  );
  // Side chats and subagents go with their parent but never show in thread lists.
  const threadCount =
    projectThreads.filter((thread) => isListedThreadLineage(thread.lineage)).length +
    (options.unloadedThreadCount ?? 0);
  const keptCount = options.serverOwnedThreadCount ?? 0;
  const archivedKeptCount = options.archivedServerOwnedThreadCount ?? 0;
  const isWholeGroup = members.length === groupMemberCount;
  const targetKind = hasOtherMembers || !isWholeGroup ? "checkout" : "project";
  const singleMember = members.length === 1 ? members[0]! : null;
  const targetLabel = singleMember?.title ?? displayName;
  const confirmationMessage = [
    threadCount > 0
      ? targetKind === "checkout"
        ? resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
      : targetKind === "checkout"
        ? resolve(msg`Remove checkout "${{ label: targetLabel }}"?`)
        : resolve(msg`Remove project "${{ label: targetLabel }}"?`),
    ...(singleMember
      ? [
          resolve(msg`Path: ${{ path: singleMember.workspaceRoot }}`),
          ...(singleMember.environmentLabel
            ? [resolve(msg`Environment: ${{ environment: singleMember.environmentLabel }}`)]
            : []),
        ]
      : [resolve(msg`This removes ${{ count: members.length }} grouped project entries.`)]),
    ...(threadCount > 0
      ? [
          resolve(
            msg(
              "Those threads and any archived threads are deleted from T3 Code. Provider sessions are kept.",
            ),
          ),
        ]
      : [
          resolve(
            msg("Any archived threads are deleted from T3 Code. Provider sessions are kept."),
          ),
        ]),
    // No list shows these, so this line is the only place a person learns they exist. Its last
    // sentence is the exception to "any archived threads are deleted" above.
    ...(keptCount > 0
      ? [
          resolve(
            msg`${plural({ count: keptCount }, { one: part`${{ count: keptCount }} conversation started by a board or the engine is archived, not deleted.`, other: part`${{ count: keptCount }} conversations started by a board or the engine are archived, not deleted.` })} Board and engine conversations already archived are kept.`,
          ),
        ]
      : // With none active that sentence is absent, and "any archived threads are deleted" would
        // be false for these.
        archivedKeptCount > 0
        ? [
            resolve(
              msg`${plural({ count: archivedKeptCount }, { one: part`${{ count: archivedKeptCount }} archived conversation started by a board is kept, not deleted.`, other: part`${{ count: archivedKeptCount }} archived conversations started by a board are kept, not deleted.` })}`,
            ),
          ]
        : []),
    isWholeGroup && !hasOtherMembers
      ? resolve(msg("This removes only the project entries, not the files on disk."))
      : resolve(msg("Other entries in this grouped project are unaffected.")),
    resolve(msg("This action cannot be undone.")),
  ].join("\n");

  // Read now, with `threads`: a later sequence would vouch for threads this confirm never counted.
  const sequences = new Map(
    members.map((member) => [
      member.environmentId,
      options.snapshotSequence?.(member.environmentId),
    ]),
  );
  /** What a member's delete sends so the server refuses threads this confirm did not count. */
  const confirmedThreads = (member: Pick<EnvironmentProject, "id" | "environmentId">) => {
    const snapshotSequence = sequences.get(member.environmentId);
    return snapshotSequence === undefined
      ? {}
      : {
          expectedThreadIds: projectThreads.flatMap((thread) =>
            thread.environmentId === member.environmentId && thread.projectId === member.id
              ? [thread.id]
              : [],
          ),
          snapshotSequence,
        };
  };

  /**
   * Where each removed checkout's unsent work goes, `to` being undefined when none is left. Call
   * once every delete has settled: a draft moved to a checkout that goes next would upload its
   * files there, and one dropped before a later delete fails would be lost for nothing.
   */
  const draftMoves = <Checkout extends Pick<EnvironmentProject, "id" | "environmentId">>(
    removed: ReadonlyArray<Checkout>,
  ) => {
    const left = options.checkouts.filter(
      (checkout) =>
        !removed.some(
          (gone) => gone.environmentId === checkout.environmentId && gone.id === checkout.id,
        ),
    );
    return removed.map((from) => ({
      from,
      // Uploads stay usable only on their own machine, so prefer another checkout there.
      to: left.find((checkout) => checkout.environmentId === from.environmentId) ?? left[0],
    }));
  };

  return {
    projectThreads,
    isWholeGroup,
    targetKind,
    confirmationMessage,
    confirmedThreads,
    draftMoves,
  };
}
