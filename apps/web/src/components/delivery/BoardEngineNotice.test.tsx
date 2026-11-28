import { create, type ReactTestInstance } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";
import { act } from "../../../test/act";
import { BoardNotices } from "./BoardEngineNotice";

const state = vi.hoisted(() => ({ action: vi.fn(), person: "QA person" }));
vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT:
    () =>
    (text: string, vars: Record<string, string | number> = {}) =>
      String(vars.count ?? "") + "|" + text,
}));
vi.mock("../../state/delivery", () => ({
  deliveryEnvironment: {},
  useDeliveryAct: () => state.action,
  usePersonName: () => state.person,
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("./EnginePanel", () => ({ EngineDownNotice: () => null }));
vi.mock("../ui/button", () => ({ Button: "button" }));
vi.mock("../ui/dialog", () => ({
  Dialog: "dialog",
  DialogPopup: "dialog-popup",
  DialogPanel: "section",
  DialogHeader: "header",
  DialogTitle: "h2",
  DialogFooter: "footer",
}));

const NOTICES = [
  { key: "publication:1", text: "The host could not be asked about a pull request.", count: 3 },
  { key: "local-ahead:app:main", text: "Local main is ahead of its remote.", count: 1 },
];
const text = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === "string" ? child : text(child))).join("");
const buttons = (view: ReturnType<typeof create>, label: string) =>
  view.root.findAllByType("button").filter((node) => text(node).endsWith(label));

async function render(notices = NOTICES, onClosed = () => {}) {
  let view!: ReturnType<typeof create>;
  await act(() => {
    view = create(
      <BoardNotices environmentId={"host" as never} notices={notices} onClosed={onClosed} />,
    );
  });
  return view;
}

it("shows every notice behind one button with their count", async () => {
  const view = await render();
  try {
    const [opener] = view.root.findAll((node) => node.props["data-board-notices"] === true);
    expect(text(opener!)).toContain("2|");
    expect(view.root.findAllByType("li").map(text)).toEqual([
      expect.stringContaining(NOTICES[0]!.text),
      expect.stringContaining(NOTICES[1]!.text),
    ]);
  } finally {
    await act(() => view.unmount());
  }
});

it("renders nothing when there are no notices", async () => {
  const view = await render([]);
  try {
    expect(view.toJSON()).toBeNull();
  } finally {
    await act(() => view.unmount());
  }
});

it("closes one notice, or all of them, without asking for a passphrase", async () => {
  state.action.mockReset().mockResolvedValue({ ok: true, body: [] });
  const onClosed = vi.fn();
  const view = await render(NOTICES, onClosed);
  try {
    await act(() => buttons(view, "|Close")[1]!.props.onClick());
    expect(state.action).toHaveBeenCalledTimes(1);
    expect(state.action).toHaveBeenCalledWith("/api/notices/close", {
      notice: "local-ahead:app:main",
      why: "closed by QA person",
    });
    await act(() => buttons(view, "|Close all")[0]!.props.onClick());
    expect(state.action.mock.calls.slice(1).map(([, body]) => body.notice)).toEqual([
      "publication:1",
      "local-ahead:app:main",
    ]);
    expect(state.action.mock.calls.every(([, body]) => !("key" in body))).toBe(true);
    expect(onClosed).toHaveBeenCalledTimes(2);
  } finally {
    await act(() => view.unmount());
  }
});

it("stops at the first refusal and says why", async () => {
  state.action.mockReset().mockResolvedValue({ ok: false, why: "engine refused", problems: [] });
  const view = await render();
  try {
    await act(() => buttons(view, "|Close all")[0]!.props.onClick());
    expect(state.action).toHaveBeenCalledTimes(1);
    expect(view.root.findAllByType("p").map(text)).toContain("engine refused");
  } finally {
    await act(() => view.unmount());
  }
});
