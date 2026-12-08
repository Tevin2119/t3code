import { taskDeploymentStatus } from "@t3tools/client-runtime/delivery/board-delivery";
import { taskDeploymentRows } from "@t3tools/client-runtime/delivery/deployments";
import type { TaskView } from "@t3tools/client-runtime/delivery/delivery";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { useTheme } from "../../ui/theme.ts";
import { TextButton } from "../forge/ForgeUI.tsx";
import { Card } from "../workflows/WorkflowStepCard.tsx";
import { shortCommit } from "./deployments.logic.ts";
import { evidenceFacts, instanceWords } from "./taskEvidence.logic.ts";

function Title(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={13} fontWeight="semibold" color={theme.secondary}>
      {props.children}
    </Text>
  );
}

function Fact(props: { readonly label: string; readonly value: string }) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
      <Text fontSize={13} color={theme.muted} layout={{ width: 96 }}>
        {props.label}
      </Text>
      <Text fontSize={13} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
        {props.value}
      </Text>
    </View>
  );
}

/**
 * web's TaskDeploymentsPanel on a phone: the task's publication on each environment, newest
 * first. A merge is not a deployment, and an earlier run's publication is said to be one.
 */
export function TaskDeploymentCard(props: { readonly task: TaskView; readonly stale: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  const { card } = props.task;
  const deployment = card.deployment ?? null;
  const staleNotice = props.stale ? (
    <Text fontSize={13} color={theme.warningForeground} numberOfLines={0}>
      {m(msg("Stale snapshot. This is not current deployment evidence."))}
    </Text>
  ) : null;
  if (deployment === null) {
    return (
      <Card>
        <Title>{m(msg({ context: "a board task's section" })`Deployment`)}</Title>
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          {m(
            msg("No attributed deployment is available. A merge does not mean this task is live."),
          )}
        </Text>
        {staleNotice}
      </Card>
    );
  }
  const { earlier, rows } = taskDeploymentRows(deployment, card.run?.id ?? null, props.stale);
  const instances = deployment.current.instances ?? [];
  return (
    <Card>
      <Title>{m(msg({ context: "a board task's section" })`Deployment`)}</Title>
      {staleNotice}
      {earlier ? (
        <Text fontSize={13} color={theme.warningForeground} numberOfLines={0}>
          {m(
            msg(
              "This publication belongs to an earlier run. The current run has no attributed deployment here.",
            ),
          )}
        </Text>
      ) : null}
      {instances.length === 0 ? null : (
        <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
          {instances
            .map((entry) => `${entry.environment} · ${instanceWords(entry.state, m)}`)
            .join("   ")}
        </Text>
      )}
      {rows.map((row) => {
        const status = taskDeploymentStatus(row.latest);
        const { latest } = row;
        return (
          <View key={row.environment ?? ""} layout={{ gap: 2 }}>
            <View layout={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <Text fontSize={14} fontWeight="semibold" color={theme.foreground}>
                {row.environment ?? m(msg("Unknown environment"))}
              </Text>
              <Text
                fontSize={12}
                fontWeight="semibold"
                color={status.state === "blocked" ? theme.warningForeground : theme.secondary}
              >
                {row.historical ? m(msg`${{ state: status.state }}, last known`) : status.state}
              </Text>
            </View>
            <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
              {`${latest.project?.title ?? latest.projectId} · ${latest.targetBranch ?? m(msg("unknown target"))}`}
            </Text>
            {status.problem === null ? null : (
              <Text fontSize={13} color={theme.warningForeground} numberOfLines={0}>
                {status.problem}
              </Text>
            )}
            {latest.candidate === null ? null : (
              <Text fontSize={12} color={theme.muted} numberOfLines={0}>
                {m(
                  msg`Candidate ${{ state: latest.candidate.state }} · ${{ commit: shortCommit(latest.candidate.commit) ?? "" }}`,
                )}
              </Text>
            )}
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
              <TextButton
                label={m(msg`Pull request #${{ number: latest.pullRequest.number }}`)}
                onPress={() => openUrl(latest.pullRequest.url)}
              />
              {latest.previewUrl ? (
                <TextButton
                  label={m(msg({ context: "a deployment's preview link" })`Preview`)}
                  onPress={() => openUrl(latest.previewUrl ?? "")}
                />
              ) : null}
              {latest.logsUrl ? (
                <TextButton
                  label={m(msg({ context: "a deployment's logs link" })`Logs`)}
                  onPress={() => openUrl(latest.logsUrl ?? "")}
                />
              ) : null}
            </View>
          </View>
        );
      })}
      <Text fontSize={12} color={theme.muted} numberOfLines={0}>
        {m(msg("Merge and qualification are not deployment."))}
      </Text>
    </Card>
  );
}

/** web's Evidence tab on a phone: what the run proved and what was decided on it. */
export function TaskEvidenceCard(props: { readonly task: TaskView }) {
  const m = useMessages();
  const facts = evidenceFacts(props.task, m);
  if (facts.length === 0) return null;
  return (
    <Card>
      <Title>{m(msg({ context: "a board task's section" })`Run and evidence`)}</Title>
      {facts.map((fact) => (
        <Fact key={fact.key} label={fact.label} value={fact.value} />
      ))}
    </Card>
  );
}
