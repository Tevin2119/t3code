import type { LinkedBoardsLink } from "@t3tools/client-runtime/delivery/linked-boards";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
  boardMenuSelection,
  LINKED_RETRY_ID,
  linkedBoardCounts,
  linkedMenuId,
  linkedMenuItems,
  parseLinkedMenuId,
} from "./linked.logic.ts";

const link = (patch: Partial<LinkedBoardsLink>): LinkedBoardsLink => ({
  environmentId: "peer",
  label: "Studio Mac",
  access: "full-access",
  diagnostic: null,
  boards: [],
  ...patch,
});
const board = (id: string) => ({
  id,
  title: id.toUpperCase(),
  icon: null,
  description: "",
  counts: { tasks: 1, waitingOnYou: 0, questions: 0 },
});

describe("the board picker's linked machines", () => {
  it("lists each machine's shared boards under its name", () => {
    expect(
      linkedMenuItems([link({ boards: [board("web"), board("api")] })], false, mFallback),
    ).toEqual([
      { id: linkedMenuId("peer", "web"), title: "WEB", group: "On Studio Mac" },
      { id: linkedMenuId("peer", "api"), title: "API", group: "On Studio Mac" },
    ]);
  });
  it("says why a machine can't be read, in one row that opens the machine", () => {
    const [row] = linkedMenuItems([link({ diagnostic: "offline" })], false, mFallback);
    expect(row?.title).toBe("Not answering right now.");
    expect(parseLinkedMenuId(row?.id ?? "")).toEqual({ peerEnvironmentId: "peer", boardId: null });
    expect(linkedMenuItems([link({})], false, mFallback)[0]?.title).toBe("Shares no boards");
    expect(linkedMenuItems(null, false, mFallback)).toEqual([]);
  });
  it("offers to read the machines again when their read failed, apart from any board id", () => {
    expect(linkedMenuItems(null, true, mFallback)).toEqual([
      {
        id: LINKED_RETRY_ID,
        title: "Linked machines could not be read. Try again",
        group: "Linked machines",
      },
    ]);
    expect(linkedMenuItems([link({ boards: [board("web")] })], true, mFallback)).toHaveLength(2);
    expect(parseLinkedMenuId(LINKED_RETRY_ID)).toBeNull();
  });
  it("never takes the retry row or a linked row for a board to save", () => {
    expect(boardMenuSelection(LINKED_RETRY_ID)).toEqual({ kind: "retry-linked" });
    expect(boardMenuSelection(linkedMenuId("peer", "web"))).toEqual({
      kind: "linked",
      peerEnvironmentId: "peer",
      boardId: "web",
    });
    expect(boardMenuSelection(linkedMenuId("", "web"))).toEqual({ kind: "none" });
    expect(boardMenuSelection("web")).toEqual({ kind: "board", id: "web" });
  });
  it("tells a linked board's id from a local board's", () => {
    expect(parseLinkedMenuId(linkedMenuId("peer", "web"))).toEqual({
      peerEnvironmentId: "peer",
      boardId: "web",
    });
    expect(parseLinkedMenuId("web")).toBeNull();
  });
  it("counts a board's tasks, and what waits on the person only when something does", () => {
    expect(linkedBoardCounts({ tasks: 1, waitingOnYou: 0, questions: 0 }, mFallback)).toBe(
      "1 task",
    );
    expect(linkedBoardCounts({ tasks: 4, waitingOnYou: 2, questions: 1 }, mFallback)).toBe(
      "4 tasks · 2 waiting on you · 1 question",
    );
  });
});
