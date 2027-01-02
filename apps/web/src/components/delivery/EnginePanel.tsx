import { T, Var } from "gt-react";
import { ApprovalControls } from "./ApprovalControls";
import { GlobalMergePermission } from "./MergePermissionControls";
import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type DeliveryEngineControlInput,
  type DeliveryEngineControlResult,
} from "@t3tools/contracts/boardAgentTools";
import { type DeliveryReleaseChannel } from "@t3tools/contracts/delivery";
import { useRef, useState } from "react";
import { PowerIcon } from "lucide-react";
import { useProjects } from "../../state/entities";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { shortCommit } from "../CheckoutUpdate.logic";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  controlDeliveryEngine,
  deliveryEngineDiagnostics,
  deliveryEngineFixPrompt,
  deliveryEngineUpdateStatus,
  deliveryUpdatePending,
  engineAttention,
  parseDeliveryEngineHealth,
  requireDeliveryUpdateReceipt,
} from "../../lib/deliveryEngineControl";
import { useEnvironment } from "../../state/environments";
import { useDeliveryAct, useDeliveryRead, useSavedKeyEngineControl } from "../../state/delivery";
import { primaryServerKeybindingsAtom, serverEnvironment } from "../../state/server";
import { terminalEnvironment } from "../../state/terminal";
import { useAtomCommand } from "../../state/use-atom-command";
import { TerminalViewport } from "../ThreadTerminalDrawer";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { TaskDisclosure } from "./TaskDisclosure";

const ENGINE_THREAD = ThreadId.make("delivery-engine");
const ENGINE_TERMINAL = "engine";

export function EngineDownNotice(props: {
  readonly environmentId: EnvironmentId | null;
  readonly message: string;
  readonly className?: string;
}) {
  return (
    <div className={props.className} data-delivery-engine-down>
      <p className="text-warning">{props.message}</p>
      {props.environmentId ? (
        <p className="mt-1 text-xs text-muted-foreground">
          Open Engine beside the environment picker to inspect or start it.
        </p>
      ) : null}
    </div>
  );
}

export function EnginePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly compact?: boolean;
}) {
  return <EnvironmentEnginePanel key={props.environmentId} {...props} />;
}

function EnvironmentEnginePanel({
  environmentId,
  compact = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [updateId, setUpdateId] = useState<string | null>(null);
  const health = useDeliveryRead(environmentId, "/api/health", { pollMs: 30_000 });
  const versions = !health.error ? parseDeliveryEngineHealth(health.body).versions : null;
  const updateNotice =
    deliveryUpdatePending(updateId, versions) || engineAttention(versions) !== null;
  return (
    <>
      <Button
        size={compact ? "icon-sm" : "sm"}
        variant="ghost"
        aria-label="PaperClip engine controls"
        title={
          updateNotice
            ? "PaperClip engine: update, restart or inspection needed"
            : "PaperClip engine"
        }
        onClick={() => setOpen(true)}
      >
        <PowerIcon className="size-3.5" />
        {updateNotice ? (
          <span className="size-1.5 rounded-full bg-warning" aria-label="Engine needs attention" />
        ) : null}
        <span className={compact ? "sr-only" : undefined}>Engine</span>
      </Button>
      {open ? (
        <EngineControl
          environmentId={environmentId}
          onClose={() => setOpen(false)}
          updateId={updateId}
          onUpdateAccepted={setUpdateId}
        />
      ) : null}
    </>
  );
}

/**
 * The board's bar for an engine that needs a person, such as an update to install. It opens the
 * same engine controls as the Engine button, where the update is approved.
 */
export function EngineAttentionBar(props: { readonly environmentId: EnvironmentId }) {
  return <EnvironmentEngineAttentionBar key={props.environmentId} {...props} />;
}

function EnvironmentEngineAttentionBar({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const [open, setOpen] = useState(false);
  const [updateId, setUpdateId] = useState<string | null>(null);
  const health = useDeliveryRead(environmentId, "/api/health", { pollMs: 30_000 });
  const attention = health.error
    ? null
    : engineAttention(parseDeliveryEngineHealth(health.body).versions);
  if (attention === null && !open) return null;
  return (
    <>
      {attention !== null ? (
        <div className="mx-4 mt-2">
          {/* ui/alert puts role="alert" on the whole bar, button included. Its props spread after that
              role, so the bar drops it here and only the message is the live region. */}
          <Alert variant="warning" role={undefined}>
            <PowerIcon aria-hidden="true" />
            <AlertDescription role="alert">{attention}</AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
                Open engine
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}
      {open ? (
        <EngineControl
          environmentId={environmentId}
          onClose={() => setOpen(false)}
          updateId={updateId}
          onUpdateAccepted={setUpdateId}
        />
      ) : null}
    </>
  );
}

function EngineControl(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
  readonly updateId: string | null;
  readonly onUpdateAccepted: (id: string) => void;
}) {
  const { environmentId } = props;
  const environment = useEnvironment(environmentId);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const newThread = useNewThreadHandler();
  const [projectId, setProjectId] = useState<string | null>(null);
  const fixing = useRef(false);
  const [fixBusy, setFixBusy] = useState(false);
  const fixInThread = async () => {
    const project = projects.find((item) => item.id === projectId);
    if (!project || fixing.current) return;
    fixing.current = true;
    setFixBusy(true);
    const prompt = deliveryEngineFixPrompt(health.body, {
      reachable: !health.error && health.body !== null,
      error: health.error,
      readAt: health.readAt,
    });
    const problem = await newThread(scopeProjectRef(environmentId, project.id), { prompt })
      .then((opened) => {
        if (!opened) return "The diagnostic thread was not opened.";
        props.onClose();
        return null;
      })
      .catch((error: unknown) =>
        error instanceof Error ? error.message : "Could not open a diagnostic thread.",
      );
    if (problem !== null) setProblem(problem);
    fixing.current = false;
    setFixBusy(false);
  };
  const command = useEnvironmentSettings(
    environmentId,
    (settings) => settings.delivery.engineCommand,
  );
  const health = useDeliveryRead(environmentId, "/api/health", { pollMs: 5000 });
  const act = useDeliveryAct(environmentId, "engine control");
  const [approval, setApproval] = useState("");
  const savedKey = useSavedKeyEngineControl(environmentId);
  // Every keyed control: with the key saved on the server when there is one, else the one typed.
  const keyed = (input: DeliveryEngineControlInput) =>
    savedKey.usable
      ? savedKey.run(input)
      : act(
          input.action === "stop" || input.action === "restart"
            ? "/api/engine/lifecycle"
            : input.action === "channel"
              ? "/api/engine/channel"
              : input.action === "later"
                ? "/api/engine/update/later"
                : "/api/engine/update",
          input.action === "stop" || input.action === "restart"
            ? { key: approval, action: input.action }
            : { key: approval, commit: input.commit, channel: input.channel },
        );
  const keyReady = savedKey.usable || approval !== "";
  const configuration = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const terminalOpen = useAtomCommand(terminalEnvironment.open, { reportFailure: false });
  const terminalWrite = useAtomCommand(terminalEnvironment.write, { reportFailure: false });
  const threadRef = scopeThreadRef(environmentId, ENGINE_THREAD);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [terminal, setTerminal] = useState(false);
  const [mergePermissionOpen, setMergePermissionOpen] = useState(false);
  const reachable = !health.error && health.body !== null;
  const summary = parseDeliveryEngineHealth(health.body);
  const stopping = reachable && summary.stopping;
  const versions = summary.versions;
  const awaitingUpdate = deliveryUpdatePending(props.updateId, versions);
  const updateStatus = deliveryEngineUpdateStatus(versions, props.updateId);

  const releaseAction = async (
    action: "update" | "later" | "channel",
    channel?: DeliveryReleaseChannel,
  ) => {
    if (inFlight.current || awaitingUpdate || !versions) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    setNotice(null);
    // A promise chain instead of try/finally keeps this component compiled.
    const problem = await keyed({
      action,
      ...(versions.available?.commit === undefined ? {} : { commit: versions.available.commit }),
      ...(channel === undefined ? {} : { channel }),
    })
      .then((result) => {
        if (!result.ok) return result.why;
        if (action === "update") {
          const receipt = requireDeliveryUpdateReceipt(result.body);
          props.onUpdateAccepted(receipt.id);
          setNotice(
            `Update ${receipt.id} accepted for ${receipt.channel} ${shortCommit(receipt.commit)}. The supervisor drains work, snapshots state, then verifies the replacement. Acceptance is not completion.`,
          );
        } else
          setNotice(
            action === "later"
              ? "Update deferred. This engine keeps working. You can still update here later."
              : "Release channel saved. No work was stopped and nothing was installed.",
          );
        health.refresh();
        return null;
      })
      .catch((error: unknown) =>
        error instanceof Error
          ? error.message
          : "Update request failed. Inspect the engine terminal; do not retry automatically.",
      );
    if (problem !== null) setProblem(problem);
    setApproval("");
    setBusy(false);
    inFlight.current = false;
  };

  // Asks the engine's launcher to look for a newer main now. The engine bounds how often.
  const checkMain = async () => {
    if (inFlight.current || awaitingUpdate) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    setNotice(null);
    const result = await act("/api/engine/check");
    if (result.ok) {
      setNotice("The engine is checking main now. The result appears under Main check.");
      health.refresh();
    } else setProblem(result.why);
    setBusy(false);
    inFlight.current = false;
  };

  const [requests, setRequests] = useState<DeliveryEngineControlResult["requests"]>();
  const reviewStops = async (requestId?: string) => {
    if (!savedKey.usable || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    setNotice(null);
    const result = await savedKey.run(
      requestId ? { action: "dismiss-stop", requestId } : { action: "list-stop-requests" },
    );
    if (!result.ok) setProblem(result.why);
    else if (requestId) setRequests(requests?.filter((item) => item.id !== requestId));
    else setRequests(result.requests);
    setBusy(false);
    inFlight.current = false;
  };

  const control = async (action: "start" | "stop" | "restart", requestId?: string) => {
    if (inFlight.current || awaitingUpdate) return;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    setNotice(null);
    const problem = await controlDeliveryEngine(action, {
      launcherOwned: summary.launcherOwned,
      lifecycle: async (action) => {
        const result = requestId
          ? await savedKey.run({ action: "approve-stop", requestId })
          : await keyed({ action });
        if (requestId) setRequests(undefined);
        if (!result.ok) throw new Error(result.why);
        return result.body;
      },
      start: async () => {
        if (!command || !configuration)
          throw new Error(
            "Set delivery.engineCommand in this environment's server settings before starting it.",
          );
        const opened = await terminalOpen({
          environmentId,
          input: { threadId: ENGINE_THREAD, terminalId: ENGINE_TERMINAL, cwd: configuration.cwd },
        });
        if (opened._tag === "Failure") throw new Error(String(squashAtomCommandFailure(opened)));
        setTerminal(true);
        const written = await terminalWrite({
          environmentId,
          input: { threadId: ENGINE_THREAD, terminalId: ENGINE_TERMINAL, data: `${command}\r` },
        });
        if (written._tag === "Failure")
          throw new Error(
            "The start command was not confirmed. Check the engine terminal before trying again.",
          );
      },
    })
      .then(() => {
        setNotice(
          action === "stop"
            ? "Launcher accepted the stop request. Check health for completion."
            : action === "restart"
              ? "Launcher accepted the restart request. Check health for completion."
              : "Start command sent. Check health to confirm it started.",
        );
        health.refresh();
        return null;
      })
      .catch((error: unknown) =>
        error instanceof Error
          ? error.message
          : "Engine control failed. Check its terminal before trying again.",
      );
    if (problem !== null) setProblem(problem);
    setApproval("");
    setBusy(false);
    inFlight.current = false;
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy && !fixBusy) props.onClose();
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>PaperClip engine</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-7 text-sm">
            <p className={reachable ? "text-muted-foreground" : "text-warning"}>
              {health.isPending
                ? "Checking engine health..."
                : reachable
                  ? `${stopping ? "Stopping" : "Running"} on ${environment?.label ?? "the selected environment"}.`
                  : `PaperClip is not reachable on ${environment?.label ?? "the selected environment"}. ${health.error ?? "No health reading yet."}`}
            </p>
            {reachable ? (
              <>
                <ApprovalControls environmentId={environmentId} health={health} />
                <TaskDisclosure
                  title="Global automatic merge permission"
                  open={mergePermissionOpen}
                  onOpenChange={setMergePermissionOpen}
                >
                  {mergePermissionOpen ? (
                    <div className="mt-3">
                      <GlobalMergePermission environmentId={environmentId} />
                    </div>
                  ) : null}
                </TaskDisclosure>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                  <dt className="text-muted-foreground">Account profile</dt>
                  <dd>{summary.profile ?? "Not reported"}</dd>
                  <dt className="text-muted-foreground">Process</dt>
                  <dd>{summary.pid ?? "Not reported"}</dd>
                  <dt className="text-muted-foreground">Installed checkout</dt>
                  <dd>{summary.commit ? shortCommit(summary.commit) : "Not reported"}</dd>
                  {versions ? (
                    <>
                      <dt className="text-muted-foreground">Release channel</dt>
                      <dd>{versions.channel}</dd>
                      <dt className="text-muted-foreground">Installation</dt>
                      <dd>
                        {versions.pinned
                          ? "Pinned channel release"
                          : "Workspace checkout, not a pinned release"}
                      </dd>
                      <dt className="text-muted-foreground">Running version</dt>
                      <dd>
                        {versions.running?.commit
                          ? shortCommit(versions.running.commit)
                          : "Unknown"}
                        {versions.running?.changed ? " (modified)" : ""}
                      </dd>
                      <dt className="text-muted-foreground">Available version</dt>
                      <dd>
                        {versions.available
                          ? shortCommit(versions.available.commit)
                          : "No published candidate for this channel"}
                      </dd>
                    </>
                  ) : null}
                </dl>
                <p>{deliveryEngineDiagnostics(health.body).freshness}</p>
                {versions?.mainCheck || summary.canCheckMain ? (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <p>
                      {versions?.mainCheck
                        ? `Main check (${versions.mainCheck.at}): ${versions.mainCheck.reason}`
                        : "Main has not been checked yet."}
                    </p>
                    {summary.canCheckMain ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || awaitingUpdate}
                        onClick={() => void checkMain()}
                      >
                        Check now
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {updateStatus.kind === "idle" || updateStatus.kind === "unknown" ? (
                  <p role="status">{updateStatus.text}</p>
                ) : null}
                {versions?.restartRequired ? (
                  <p role="status" className="text-warning">
                    The checkout changed after this engine started. Restart when convenient; running
                    code is still the previous version.
                  </p>
                ) : null}
                {versions?.installed?.changed ? (
                  <p className="text-warning">
                    The installed checkout has uncommitted changes. Channel updates use a separate
                    clean candidate; they do not overwrite these edits.
                  </p>
                ) : null}
                {versions?.problem ? (
                  <p role="alert" className="text-warning">
                    {versions.problem}
                  </p>
                ) : null}
                {versions?.update ? (
                  <p
                    role="status"
                    className={
                      versions.update.phase === "failed" ? "text-warning" : "text-muted-foreground"
                    }
                  >
                    Last update: {versions.update.phase}.{" "}
                    {versions.update.problem ??
                      (versions.update.phase === "complete"
                        ? "The replacement confirmed its process, profile, home and pinned version."
                        : "Inspect the engine terminal if progress stops.")}
                  </p>
                ) : null}
                <div className="text-xs">
                  <TaskDisclosure title="Technical details" defaultOpen={false}>
                    <pre className="mt-2 max-h-40 overflow-auto rounded border p-2 text-xs">
                      {JSON.stringify(health.body, null, 2)}
                    </pre>
                  </TaskDisclosure>
                </div>
              </>
            ) : null}
            <p className="text-xs text-muted-foreground">
              {summary.launcherOwned
                ? "Stop and restart are handled by the engine launcher."
                : "This engine does not support launcher-owned stop or restart. The running engine is left untouched."}
            </p>
            {reachable ? (
              <>
                <p className="text-xs text-muted-foreground">
                  {summary.approval === "passphrase"
                    ? "Use the approval passphrase you set for this PaperClip engine. It survives restarts."
                    : "Use the approval key printed in this engine's terminal."}{" "}
                  This is not a T3 pairing code.
                  {savedKey.usable
                    ? " Engine controls use the approval key saved in Settings, so they need no passphrase here."
                    : null}
                </p>
                {savedKey.usable && summary.launcherOwned ? (
                  <div className="space-y-2 text-xs">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void reviewStops()}
                    >
                      <T>Check linked stop requests</T>
                    </Button>
                    {requests?.length === 0 ? (
                      <p>
                        <T>No pending stop requests.</T>
                      </p>
                    ) : null}
                    {requests?.map(({ id, label, expires }) => (
                      <div key={id} className="space-y-1">
                        <p>
                          <T>
                            Linked client{" "}
                            <bdi>
                              <Var>{label}</Var>
                            </bdi>{" "}
                            requests one stop of this engine. Running seats may pause. No ongoing
                            access is granted. Expires at{" "}
                            <Var>{new Date(expires).toLocaleTimeString()}</Var>.
                          </T>
                        </p>
                        <Button
                          size="sm"
                          disabled={busy || awaitingUpdate || stopping}
                          onClick={() => void control("stop", id)}
                        >
                          <T>Approve and stop once</T>
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void reviewStops(id)}
                        >
                          <T>Dismiss</T>
                        </Button>
                      </div>
                    ))}
                  </div>
                ) : null}
                <Input
                  type="password"
                  name="delivery-engine-approval"
                  autoComplete="current-password"
                  aria-label={
                    summary.approval === "passphrase"
                      ? "PaperClip approval passphrase"
                      : "Engine terminal approval key"
                  }
                  placeholder={
                    summary.approval === "passphrase"
                      ? "Your PaperClip approval passphrase"
                      : "Engine terminal approval key"
                  }
                  value={approval}
                  onChange={(event) => setApproval(event.target.value)}
                  disabled={busy || stopping}
                />
              </>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {!reachable ? (
                <Button
                  size="sm"
                  disabled={
                    busy ||
                    awaitingUpdate ||
                    health.isPending ||
                    reachable ||
                    !command ||
                    !configuration
                  }
                  onClick={() => void control("start")}
                >
                  Start engine
                </Button>
              ) : null}
              {reachable ? (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      busy || awaitingUpdate || stopping || !keyReady || !summary.launcherOwned
                    }
                    onClick={() => void control("stop")}
                  >
                    Stop engine
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      busy || awaitingUpdate || stopping || !keyReady || !summary.launcherOwned
                    }
                    onClick={() => void control("restart")}
                  >
                    Restart installed version
                  </Button>
                </>
              ) : null}
            </div>
            {awaitingUpdate ? (
              <p role="status" className="text-warning">
                Update accepted. A temporary disconnect is expected. Wait for the matching
                completion receipt; inspect the original engine terminal if it does not return. No
                second engine is started here.
              </p>
            ) : null}
            {reachable && versions ? (
              <div className="space-y-2 rounded border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-muted-foreground">Release channel</span>
                  <Select
                    value={versions.channel}
                    onValueChange={(value: DeliveryReleaseChannel | null) => {
                      if (value) void releaseAction("channel", value);
                    }}
                    disabled={busy || awaitingUpdate || stopping || !keyReady}
                  >
                    <SelectTrigger size="sm" aria-label="Engine release channel">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {(["dev", "qa", "main"] as const).map((channel) => (
                        <SelectItem key={channel} value={channel}>
                          {channel === "dev"
                            ? "Dev: development candidate"
                            : channel === "qa"
                              ? "QA: checks passed"
                              : "Main: explicitly promoted"}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <p className="text-xs text-muted-foreground">
                  Channels select engine releases, not account profiles. Main accepts only
                  candidates promoted through Dev and QA. No merge or channel selection restarts an
                  engine.
                </p>
                {versions.updateAvailable ? (
                  <>
                    <p role="status">
                      {versions.deferred ? "Update deferred" : "Update available"}:{" "}
                      {versions.available ? shortCommit(versions.available.commit) : "Unknown"}.
                      Your engine home stays the same.{" "}
                      {summary.approval === "passphrase"
                        ? "Your approval passphrase is retained."
                        : "A new approval key is printed in the engine terminal after restart."}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        disabled={
                          busy || awaitingUpdate || stopping || !keyReady || !versions.managed
                        }
                        onClick={() => void releaseAction("update")}
                      >
                        Update now
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          busy || awaitingUpdate || stopping || !keyReady || versions.deferred
                        }
                        onClick={() => void releaseAction("later")}
                      >
                        Later, keep working
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Update now stops new work and safely interrupts active seats, preserving
                      resumable records. It snapshots the database and configuration after shutdown,
                      then starts the pinned release. It does not wait for every task to finish.
                    </p>
                  </>
                ) : null}
                {!versions.managed ? (
                  <p className="text-xs text-muted-foreground">
                    Start this engine with the named workspace launcher to enable snapshot-backed
                    updates.
                  </p>
                ) : null}
              </div>
            ) : null}
            <div className="space-y-2 rounded border p-3">
              <p>Fix in a thread</p>
              <p className="text-xs text-muted-foreground">
                Choose the engine project on this environment. Opens a diagnostic draft for you to
                review and send, without starting an agent or changing the engine.
              </p>
              <Select value={projectId} onValueChange={setProjectId} disabled={fixBusy}>
                <SelectTrigger aria-label="Engine diagnostic project">
                  <SelectValue placeholder="Choose project" />
                </SelectTrigger>
                <SelectPopup>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title} ({project.workspaceRoot})
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {projects.length === 0 ? (
                <p>No projects on this environment. Add one from the command palette.</p>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={!projectId || fixBusy || busy}
                onClick={() => void fixInThread()}
              >
                {fixBusy ? "Opening thread..." : "Fix in a thread"}
              </Button>
            </div>
            {!command ? (
              <p className="text-xs text-muted-foreground">
                Set <code>delivery.engineCommand</code> in this environment's server settings, for
                example <code>pm</code>. Keep passphrases out of that command.
              </p>
            ) : null}
            {notice ? <p role="status">{notice}</p> : null}
            {problem ? (
              <p role="alert" className="text-warning">
                {problem}
              </p>
            ) : null}
            {terminal && configuration ? (
              <div className="h-80 overflow-hidden rounded border">
                <TerminalViewport
                  advancedTypography={false}
                  threadRef={threadRef}
                  threadId={ENGINE_THREAD}
                  terminalId={ENGINE_TERMINAL}
                  terminalLabel="Delivery engine"
                  cwd={configuration.cwd}
                  onSessionExited={() => setTerminal(false)}
                  autoFocus
                  visible
                  keybindings={keybindings}
                />
              </div>
            ) : null}
            <p className="text-xs text-muted-foreground">
              Closing this window does not stop the engine.
            </p>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
