import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";
import { deliveryReadValue } from "./deliveryRead.logic.ts";

describe("a delivery read's answer", () => {
  it("keeps when the server read the engine with the body, and nothing before an answer", () => {
    const answer = { readAt: "2026-12-08T06:00:00Z", body: { projects: [] } };
    expect(deliveryReadValue(AsyncResult.success(answer))).toEqual(answer);
    expect(deliveryReadValue(AsyncResult.initial())).toEqual({ body: null, readAt: null });
  });
});
