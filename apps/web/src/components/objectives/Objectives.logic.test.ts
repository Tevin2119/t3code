import type { Objective } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { countByStatus, groupObjectives, productsOf, progressFor } from "./Objectives.logic";

const objective = (over: Partial<Objective>): Objective => ({
  id: "obj-1",
  product: "PolyMania",
  title: "Goal",
  description: "",
  status: "not_started",
  progress: 0,
  taskIds: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  updatedBy: "person",
  ...over,
});

describe("objectives logic", () => {
  it("groups in progress first, then not started, then done, newest change first", () => {
    const groups = groupObjectives([
      objective({ id: "obj-done", status: "done" }),
      objective({ id: "obj-old", status: "in_progress", updatedAt: "2026-12-01T00:00:00.000Z" }),
      objective({ id: "obj-new", status: "in_progress", updatedAt: "2026-12-05T00:00:00.000Z" }),
      objective({ id: "obj-todo" }),
    ]);
    expect(groups.map((group) => group.status)).toEqual(["in_progress", "not_started", "done"]);
    expect(groups[0]!.objectives.map((o) => o.id)).toEqual(["obj-new", "obj-old"]);
  });

  it("counts each status", () => {
    expect(
      countByStatus([objective({ status: "done" }), objective({ status: "done" }), objective({})]),
    ).toEqual({ done: 2, in_progress: 0, not_started: 1 });
  });

  it("always offers the default product", () => {
    expect(productsOf([])).toEqual(["PolyMania"]);
    expect(productsOf([objective({ product: "Atlas" })])).toEqual(["Atlas", "PolyMania"]);
  });

  it("settles progress as the server does", () => {
    expect(progressFor("done", 20)).toBe(100);
    expect(progressFor("not_started", 60)).toBe(0);
    expect(progressFor("in_progress", 60)).toBe(60);
  });
});
