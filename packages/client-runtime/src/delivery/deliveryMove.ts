import type { VcsRef } from "@t3tools/contracts/git";
import type { DeliveryRepository, DeliveryTarget } from "./delivery.ts";

/** The board triage thinks a task belongs on. The task waits on a person until it is moved. */
export interface SuggestedBoard {
  readonly id: string;
  readonly title: string;
  readonly repository: string;
  /** The repository's name, to show; the engine's id when it gives none. */
  readonly repositoryTitle: string;
  readonly base: string | null;
}

export function parseSuggestedBoard(value: unknown): SuggestedBoard | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || !item.id) return null;
  const repository = typeof item.repository === "string" ? item.repository : "";
  return {
    id: item.id,
    title: typeof item.title === "string" && item.title ? item.title : item.id,
    repository,
    repositoryTitle:
      typeof item.repositoryTitle === "string" && item.repositoryTitle
        ? item.repositoryTitle
        : repository,
    base: typeof item.base === "string" && item.base ? item.base : null,
  };
}

/** A board of a person's own, with where its tasks are done when the engine says. */
export interface MoveBoard {
  readonly id: string;
  readonly title: string;
  readonly target: DeliveryTarget | null;
}

/**
 * What choosing a board does to a task. Putting it on a board done in the same repository only
 * places it ("place"). A board done elsewhere, or one whose repository is not known, moves the
 * task's work there, which a person confirms first ("move"). Taking it off every board places it.
 */
export function boardChoiceKind(
  taskRepository: string | null,
  board: MoveBoard | null,
): "place" | "move" {
  if (!board) return "place";
  const repository = board.target?.repository ?? null;
  if (!repository || !taskRepository) return "move";
  return repository === taskRepository ? "place" : "move";
}

/** What moving the task does, said before a person confirms it. */
export function moveOutcomeLine(input: {
  readonly isDraft: boolean;
  readonly to: string | null;
  readonly from: string | null;
}): string {
  const to = input.to ?? "the repository of that board";
  if (input.isDraft) return `It stays a draft, done in ${to}.`;
  const kept = input.from
    ? ` Anything built for ${input.from} stays as history.`
    : " Anything built before stays as history.";
  return `It will be done in ${to} and goes back to triage.${kept}`;
}

/** The body of a move: an empty base means the board's own base branch. */
export function relocateBody(input: {
  readonly board: string;
  readonly base: string;
  readonly by: string;
}): { readonly board: string; readonly base: string | null; readonly by: string } {
  const base = input.base.trim();
  return { board: input.board, base: base || null, by: input.by };
}

export function deliveryRemoteOf(entry: DeliveryRepository | null | undefined): string | null {
  if (!entry?.delivery || entry.delivery.mode === "local") return null;
  if (entry.fetch?.remote) return entry.fetch.remote;
  const remote = entry.delivery.remote;
  return remote && !/[\\/:]/.test(remote) ? remote : null;
}

export function eligibleMoveBases(
  refs: ReadonlyArray<VcsRef>,
  deliveryRemote: string | null,
): string[] {
  const names = new Set<string>();
  for (const ref of refs) {
    if (!ref.isRemote) {
      names.add(ref.name);
      continue;
    }
    const remote = ref.remoteName ?? ref.name.split("/")[0];
    if (!deliveryRemote || remote !== deliveryRemote) continue;
    const prefix = `${remote}/`;
    names.add(ref.name.startsWith(prefix) ? ref.name.slice(prefix.length) : ref.name);
  }
  return [...names];
}

/** Where a move to `board` reads its branches: the repository's folder, its remote and base. */
export function moveBaseSource(
  board: MoveBoard | null,
  repositories: ReadonlyArray<DeliveryRepository>,
): { readonly cwd: string | null; readonly remote: string | null; readonly base: string | null } {
  const repository = repositories.find((entry) => entry.id === board?.target?.repository);
  return {
    cwd: repository?.path || board?.target?.path || null,
    remote: deliveryRemoteOf(repository),
    base: board?.target?.base ?? null,
  };
}

/** One page of a repository's refs, as `vcsEnvironment.listRefs` answers. */
export type MoveBasePage =
  | {
      readonly ok: true;
      readonly isRepo: boolean;
      readonly refs: ReadonlyArray<VcsRef>;
      readonly nextCursor: number | null;
    }
  | { readonly ok: false; readonly problem: string };

/** Pages read before a base not yet seen is called missing; the query narrows each page. */
const MOVE_BASE_PAGES = 50;

/**
 * Whether a board's base is among the refs it may start from, read page by page as web's branch
 * list loads more, until it is found or the refs run out.
 */
export async function findMoveBase(
  base: string,
  deliveryRemote: string | null,
  page: (cursor: number | undefined) => Promise<MoveBasePage>,
): Promise<"found" | "missing" | "not-repo" | { readonly problem: string }> {
  let cursor: number | undefined;
  for (let read = 0; read < MOVE_BASE_PAGES; read += 1) {
    const result = await page(cursor);
    if (!result.ok) return { problem: result.problem };
    if (!result.isRepo) return "not-repo";
    if (eligibleMoveBases(result.refs, deliveryRemote).includes(base)) return "found";
    if (result.nextCursor === null) return "missing";
    cursor = result.nextCursor;
  }
  return "missing";
}
