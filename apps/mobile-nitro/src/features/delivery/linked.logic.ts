import type {
  LinkedBoardChoice,
  LinkedBoardsLink,
} from "@t3tools/client-runtime/delivery/linked-boards";
import { linkedBoardsState } from "@t3tools/client-runtime/delivery/linked-boards";
import type { LinkedDeliveryDiagnostic } from "@t3tools/contracts/linkedDelivery";
import { msg, part, plural } from "gt-i18n";
import type { MessageResolver } from "../../i18n/messages.ts";

/** web's LINKED_DIAGNOSTIC_TEXT: what a link's diagnostic says, in one quiet line. */
export function linkedDiagnosticWords(
  diagnostic: LinkedDeliveryDiagnostic,
  m: MessageResolver,
): string {
  switch (diagnostic) {
    case "offline":
      return m(msg("Not answering right now."));
    case "unauthorized":
      return m(msg("The link has expired or was revoked. Link it again in Connections settings."));
    case "read-only":
      return m(
        msg("This link is read-only: the board can be read, but nothing can be done from here."),
      );
    case "not-linked":
      return m(msg("No longer linked. Link it again in Connections settings."));
    case "environment-mismatch":
      return m(msg("A different machine answered than the one this link names."));
    case "unsupported":
      return m(msg("That machine runs a version that does not share boards."));
    case "not-found":
      return m(msg("The board is no longer shared."));
    case "refused":
      return m(msg("That machine refused the request."));
    case "response-too-large":
      return m(msg("The answer was too large to read."));
  }
}

const SEPARATOR = "\u0000";

/** A title-menu id for a linked machine's board; an empty board opens the machine's list. */
export const linkedMenuId = (peerEnvironmentId: string, boardId: string | null) =>
  ["linked", peerEnvironmentId, boardId ?? ""].join(SEPARATOR);

export function parseLinkedMenuId(
  id: string,
): { readonly peerEnvironmentId: string; readonly boardId: string | null } | null {
  const [kind, peer, board] = id.split(SEPARATOR);
  if (kind !== "linked" || !peer) return null;
  return { peerEnvironmentId: peer, boardId: board ? board : null };
}

/** The picker row that reads the linked machines again after their read failed. */
export const LINKED_RETRY_ID = ["linked-retry"].join(SEPARATOR);

/**
 * What a Board-menu choice is. Only a local board's id is saved as the chosen board: the retry
 * row and any linked row, even one that does not parse, never reach it.
 */
export function boardMenuSelection(
  id: string,
):
  | { readonly kind: "retry-linked" }
  | { readonly kind: "linked"; readonly peerEnvironmentId: string; readonly boardId: string | null }
  | { readonly kind: "board"; readonly id: string }
  | { readonly kind: "none" } {
  if (id === LINKED_RETRY_ID) return { kind: "retry-linked" };
  const linked = parseLinkedMenuId(id);
  if (linked !== null) return { kind: "linked", ...linked };
  return id.includes(SEPARATOR) ? { kind: "none" } : { kind: "board", id };
}

/**
 * The board picker's linked machines, each under its own name: its shared boards, or one row
 * saying why none can be read, which opens the machine to say so in full. A failed read of the
 * machines themselves is one row that tries again.
 */
export function linkedMenuItems(
  links: ReadonlyArray<LinkedBoardsLink> | null,
  failed: boolean,
  m: MessageResolver,
): ReadonlyArray<{ readonly id: string; readonly title: string; readonly group: string }> {
  const retry = failed
    ? [
        {
          id: LINKED_RETRY_ID,
          title: m(msg("Linked machines could not be read. Try again")),
          group: m(msg({ context: "menu section, linked machines' boards" })`Linked machines`),
        },
      ]
    : [];
  return [...machineItems(links, m), ...retry];
}

function machineItems(
  links: ReadonlyArray<LinkedBoardsLink> | null,
  m: MessageResolver,
): ReadonlyArray<{ readonly id: string; readonly title: string; readonly group: string }> {
  return (links ?? []).flatMap((link) => {
    const state = linkedBoardsState(link);
    const group = m(msg`On ${{ machine: link.label }}`);
    switch (state.kind) {
      case "ready":
        return state.boards.map((board) => ({
          id: linkedMenuId(link.environmentId, board.id),
          title: board.title,
          group,
        }));
      case "blocked":
        return [
          {
            id: linkedMenuId(link.environmentId, null),
            title: linkedDiagnosticWords(state.diagnostic, m),
            group,
          },
        ];
      case "empty":
        return [
          {
            id: linkedMenuId(link.environmentId, null),
            title: m(msg("Shares no boards")),
            group,
          },
        ];
      case "unread":
        return [];
    }
  });
}

/** A shared board's counts in one line: its tasks, and what waits on the person. */
export function linkedBoardCounts(counts: LinkedBoardChoice["counts"], m: MessageResolver): string {
  const tasks = counts.tasks;
  const waiting = counts.waitingOnYou;
  const questions = counts.questions;
  const parts = [
    m(
      msg`${plural({ count: tasks }, { one: part`${{ count: tasks }} task`, other: part`${{ count: tasks }} tasks` })}`,
    ),
  ];
  if (waiting > 0) parts.push(m(msg`${{ count: waiting }} waiting on you`));
  if (questions > 0) {
    parts.push(
      m(
        msg`${plural({ count: questions }, { one: part`${{ count: questions }} question`, other: part`${{ count: questions }} questions` })}`,
      ),
    );
  }
  return parts.join(" · ");
}
