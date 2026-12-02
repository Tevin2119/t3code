/**
 * Messages between a T3 server run from a git checkout and the supervisor that
 * runs it (`apps/server/scripts/checkout-supervisor.ts`), over Node's IPC
 * channel. Plain types and guards only: the supervisor runs outside the
 * server's runtime and imports this file directly.
 *
 * @module checkoutUpdate/protocol
 */

/** Set by the supervisor on the server it starts. */
export const CHECKOUT_SUPERVISOR_ENV = "T3CODE_CHECKOUT_SUPERVISOR";

export interface CheckoutCommit {
  readonly commit: string;
  /** The commit's first line. */
  readonly subject: string;
}

export type CheckoutUpdatePhase =
  | "idle"
  | "checking"
  | "installing"
  | "building"
  | "restarting"
  | "failed";

export interface CheckoutUpdateOutcome {
  readonly from: string;
  readonly to: string;
  readonly status: "updated" | "rolled-back";
  readonly reason: string | null;
}

/** What the supervisor knows, sent whenever it changes. */
export interface CheckoutUpdateSnapshot {
  readonly running: CheckoutCommit;
  /** The newest commit of the branch the supervisor follows, when it is not the running one. */
  readonly available: (CheckoutCommit & { readonly behind: number }) | null;
  readonly phase: CheckoutUpdatePhase;
  readonly message: string | null;
  readonly checkedAt: string | null;
  /** Why the last check failed, or null when it succeeded: `available` may then be stale. */
  readonly checkProblem: string | null;
  /** The last update this supervisor made, so a restarted server can say how it went. */
  readonly lastOutcome: CheckoutUpdateOutcome | null;
}

export type SupervisorMessage =
  | { readonly type: "t3-checkout.state"; readonly state: CheckoutUpdateSnapshot }
  /** Mark running turns to continue: the server is about to be stopped. */
  | { readonly type: "t3-checkout.prepare" }
  /** The answer to an update that named its approved commit and a request id. */
  | {
      readonly type: "t3-checkout.update-answer";
      readonly requestId: string;
      readonly accepted: boolean;
      readonly reason: string | null;
    };

export type ServerMessage =
  /** Asks for the state; sent once the server can take requests. */
  | { readonly type: "t3-checkout.ready" }
  | { readonly type: "t3-checkout.check" }
  /** Installs the current offer, as the sidebar asks. */
  | { readonly type: "t3-checkout.update" }
  /**
   * Installs only `expected`, and answers under `requestId`. A type of its own, so a supervisor
   * from before it drops the request instead of installing whatever it offers.
   */
  | {
      readonly type: "t3-checkout.update-pinned";
      readonly expected: string;
      readonly requestId: string;
    }
  | { readonly type: "t3-checkout.preparation-failed" }
  | { readonly type: "t3-checkout.prepared"; readonly threads: number };

const typeOf = (value: unknown): string | null =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string"
    ? (value as { type: string }).type
    : null;

export function isServerMessage(value: unknown): value is ServerMessage {
  const type = typeOf(value);
  return (
    type === "t3-checkout.ready" ||
    type === "t3-checkout.check" ||
    type === "t3-checkout.update" ||
    type === "t3-checkout.update-pinned" ||
    type === "t3-checkout.prepared" ||
    type === "t3-checkout.preparation-failed"
  );
}

export function isSupervisorMessage(value: unknown): value is SupervisorMessage {
  const type = typeOf(value);
  return (
    type === "t3-checkout.state" ||
    type === "t3-checkout.prepare" ||
    type === "t3-checkout.update-answer"
  );
}
