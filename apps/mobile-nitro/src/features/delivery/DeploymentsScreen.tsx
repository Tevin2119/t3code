import { isStaleReading } from "@t3tools/client-runtime/delivery/delivery";
import { parseDeployments } from "@t3tools/client-runtime/delivery/deployments";
import { msg } from "gt-i18n";
import { useMemo } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { useDeliveryRead } from "../../state/deliveryBoard.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { Card } from "../workflows/WorkflowStepCard.tsx";
import { cardAge } from "./board.logic.ts";
import {
  deploymentProjects,
  deploymentStatusWarns,
  deploymentStatusWords,
  shortCommit,
} from "./deployments.logic.ts";

/** web's poll while its deployments page shows. */
const DEPLOYMENTS_POLL_MS = 10_000;

/**
 * web's Deployments page on a phone, read-only: each instance the engine deploys, what its
 * running revision says, and its newest candidates. Setting deployments up and running them is
 * done from web or desktop.
 */
export function DeploymentsScreen() {
  const theme = useTheme();
  const m = useMessages();
  const now = useNowMinuteMs();
  const { environmentId } = useRoute().params as DetailRoutes["Deployments"];
  const focused = useIsFocused();
  const read = useDeliveryRead(environmentId, "/api/deployments", {
    pollMs: DEPLOYMENTS_POLL_MS,
    polling: focused,
    m,
  });
  const snapshot = useMemo(() => parseDeployments(read.body), [read.body]);
  // As web: a failed, stale or problem-reporting reading says runtime status is unavailable. The
  // minute clock makes a stale reading show within a minute rather than web's five seconds.
  const unavailable =
    read.error !== null || isStaleReading(read.readAt, now) || !!snapshot?.problem;
  const projects = useMemo(
    () => (snapshot === null ? [] : deploymentProjects(snapshot, unavailable)),
    [snapshot, unavailable],
  );

  const body = (() => {
    if (snapshot === null && read.error !== null) {
      return (
        <>
          <ListMessage
            icon="exclamationmark.triangle"
            title={
              read.unreachable
                ? m(msg("Delivery engine not reachable"))
                : m(msg("Deployments could not be read"))
            }
            detail={read.error}
          />
          <TextButton label={m(msg("Try again"))} onPress={read.refresh} />
        </>
      );
    }
    if (snapshot === null) {
      return read.isPending ? (
        <View layout={{ alignItems: "center", paddingTop: 96 }}>
          <ActivityIndicator layout={{ width: 24, height: 24 }} />
        </View>
      ) : (
        <ListMessage
          icon="exclamationmark.triangle"
          title={m(msg("Deployments could not be read"))}
          detail={m(msg("The engine's answer is not a deployments list."))}
        />
      );
    }
    if (projects.length === 0) {
      return (
        <ListMessage
          icon="shippingbox"
          title={m(msg("No deployments set up"))}
          detail={m(msg("Set deployments up from T3 Code on the web or desktop."))}
        />
      );
    }
    return null;
  })();

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: m(msg({ context: "screen title, delivery deployments" })`Deployments`) }}
      />
      <ScrollPage
        paddingTop={8}
        paddingBottom={28}
        paddingHorizontal={16}
        gap={12}
        refreshControl={{ refreshing: false, onRefresh: read.refresh }}
      >
        {body ?? (
          <>
            {snapshot?.problem ? (
              <Text key="problem" fontSize={13} color={theme.warningForeground} numberOfLines={0}>
                {snapshot.problem}
              </Text>
            ) : null}
            {read.error === null ? null : (
              <Text key="stale" fontSize={13} color={theme.danger} numberOfLines={0}>
                {read.error}
              </Text>
            )}
            {projects.map(({ project, status, recent, more }) => {
              const observed = project.liveObservedAt
                ? cardAge(project.liveObservedAt, now, m)
                : null;
              return (
                <Card key={project.id}>
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Text
                      fontSize={15}
                      fontWeight="semibold"
                      color={theme.foreground}
                      numberOfLines={1}
                      layout={{ flex: 1, minWidth: 0 }}
                    >
                      {project.title || project.repository}
                    </Text>
                    <Text fontSize={12} fontWeight="semibold" color={theme.secondary}>
                      {project.environment}
                    </Text>
                  </View>
                  <Text
                    fontSize={13}
                    color={
                      deploymentStatusWarns(status) ? theme.warningForeground : theme.foreground
                    }
                    numberOfLines={0}
                  >
                    {deploymentStatusWords(status, m)}
                  </Text>
                  <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
                    {m(
                      msg`Running ${{ live: shortCommit(project.liveCommit) ?? "?" }} · latest merge ${{ latest: shortCommit(project.latestCommit) ?? "?" }} · watches ${{ branch: project.branch }}`,
                    )}
                  </Text>
                  {observed === null ? null : (
                    <Text fontSize={12} color={theme.muted}>
                      {m(msg`Observed ${{ age: observed }}`)}
                    </Text>
                  )}
                  {recent.map((candidate) => (
                    <Text
                      key={candidate.id}
                      fontSize={12}
                      color={theme.secondary}
                      numberOfLines={1}
                    >
                      {[
                        candidate.seq === undefined ? null : `#${candidate.seq}`,
                        candidate.state,
                        shortCommit(candidate.commit),
                        candidate.subject ?? null,
                      ]
                        .filter((item): item is string => item !== null && item !== "")
                        .join(" · ")}
                    </Text>
                  ))}
                  {more === 0 ? null : (
                    <Text fontSize={12} color={theme.muted}>
                      {m(msg`${{ count: more }} earlier`)}
                    </Text>
                  )}
                </Card>
              );
            })}
            <Text key="note" fontSize={12} color={theme.muted} numberOfLines={0}>
              {m(
                msg(
                  "A matching revision is not a current health check. Set up and run deployments from T3 Code on the web or desktop.",
                ),
              )}
            </Text>
          </>
        )}
      </ScrollPage>
    </View>
  );
}
