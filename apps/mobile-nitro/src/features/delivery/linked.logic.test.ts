import type { LinkedBoardsLink } from "@t3tools/client-runtime/delivery/linked-boards";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import {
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
    expect(linkedMenuItems([link({ boards: [board("web"), board("api")] })], mFallback)).toEqual([
      { id: linkedMenuId("peer", "web"), title: "WEB", group: "On Studio Mac" },
      { id: linkedMenuId("peer", "api"), title: "API", group: "On Studio Mac" },
    ]);
  });
  it("says why a machine can't be read, in one row that opens the machine", () => {
    const [row] = linkedMenuItems([link({ diagnostic: "offline" })], mFallback);
    expect(row?.title).toBe("Not answering right now.");
    expect(parseLinkedMenuId(row?.id ?? "")).toEqual({ peerEnvironmentId: "peer", boardId: null });
    expect(linkedMenuItems([link({})], mFallback)[0]?.title).toBe("Shares no boards");
    expect(linkedMenuItems(null, mFallback)).toEqual([]);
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
