import { useAtomValue } from "@effect/atom-react";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitBalances,
  collectLimitPools,
  type LimitBalance,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  formatDuration,
  formatResetsIn,
} from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";
import { AlertTriangleIcon, ExternalLinkIcon } from "lucide-react";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { ensureLocalApi } from "../../localApi";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { UsageAccessQuestion, type UsageAccessPrompt } from "./UsageAccessDialog";
import { UsageLimitLedger } from "./UsageLimitLedger";

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex
      CLI subscription login to see limits here.
    </T>
  ) : (
    (link.message ?? null)
  );
}

function ManageUsageButton({ link }: { readonly link: ExternalUsageLink }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
    >
      {gt`Manage usage`}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

export function UsageLimitsSection({
  now: refreshedAt,
  accessPrompts,
}: {
  readonly now: number;
  readonly accessPrompts: readonly UsageAccessPrompt[];
}) {
  const now = Math.max(refreshedAt, Date.parse(`${useNowMinute()}:00Z`));
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();

  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const quotaSources = collectHttpQuotaSources(presentations);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const prepaidBalances = collectLimitBalances(presentations);
  const hasBalances =
    pools.length > 0 ||
    prepaidBalances.length > 0 ||
    quotaSources.some((source) =>
      source.quotaAccounts?.some((account) => account.windows.length > 0),
    );
  const prompts = hasBalances ? [] : accessPrompts;
  const notices = collectLimitNotices(presentations, m, false, prompts);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {pools.map((pool) => (
        <UsageLimitLedger
          key={pool.driver}
          pool={pool}
          now={now}
          showMachine={presentations.size > 1}
        />
      ))}
      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-2">
          <h2 className="text-base font-semibold">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1 border-t border-border/70 py-3">
              <h3 className="text-sm font-medium">{account.label}</h3>
              {account.windows.map((window) => {
                const remaining = remainingPercent(window);
                const reset = formatResetsIn(window, now, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {showUsed
                        ? gt`${{ used: usageLimitDisplayPercent(remaining, true) }}% used`
                        : gt`${{ remaining }}% left`}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}
      {externalLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-base font-semibold">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      {prepaidBalances.map((entry) => (
        <BalanceSection
          key={entry.key}
          entry={entry}
          now={now}
          showEnvironment={presentations.size > 1}
        />
      ))}
      {prompts.length > 0 ? (
        <UsageAccessQuestion prompts={prompts} />
      ) : !hasBalances && externalLinks.length === 0 && notices.length === 0 ? (
        <p className="text-sm text-muted-foreground">{gt`No limits reported.`}</p>
      ) : null}
      <LimitNotices notices={notices} />
    </div>
  );
}

/** Older than this, a balance is marked stale rather than shown as current. */
const BALANCE_STALE_MS = 30 * 60 * 1000;

/**
 * A prepaid balance: money left on the account, not a share of an allowance. It is the
 * provider's own figure for all use of the account, which the tokens recorded on the
 * Usage page need not all explain.
 */
function BalanceSection({
  entry,
  now,
  showEnvironment,
}: {
  readonly entry: LimitBalance;
  readonly now: number;
  readonly showEnvironment: boolean;
}) {
  const { balance } = entry;
  const age = now - Date.parse(entry.checkedAt);
  const stale = Number.isFinite(age) && age > BALANCE_STALE_MS;
  return (
    <section className="flex flex-col gap-3" data-usage-balance={balance.status}>
      <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
        <ProviderInstanceIcon
          driverKind={entry.driver}
          displayName={entry.name}
          indicatorBackground="var(--background)"
          className="size-5"
          iconClassName="size-4 text-foreground/80"
        />
        {entry.name} balance{showEnvironment ? ` · ${entry.environmentLabel}` : ""}
      </h2>
      <p className="text-xs text-muted-foreground">
        Prepaid credit on the account, not an allowance. It covers all use of the account; the
        tokens recorded under Usage need not explain all of it.
      </p>
      <div className="flex flex-col gap-2 rounded-lg border border-border/60 p-4">
        {balance.status === "read" && balance.amounts.length > 0 ? (
          balance.amounts.map((amount) => (
            <div key={amount.currency} className="flex flex-col gap-1">
              <span className="flex items-baseline gap-2">
                <span className="text-3xl font-semibold text-foreground tabular-nums">
                  {amount.total}
                </span>
                <span className="text-sm text-muted-foreground">{amount.currency}</span>
              </span>
              {amount.granted !== undefined || amount.toppedUp !== undefined ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {[
                    amount.toppedUp !== undefined ? `topped up ${amount.toppedUp}` : null,
                    amount.granted !== undefined ? `granted ${amount.granted}` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              ) : null}
            </div>
          ))
        ) : (
          <p className="text-sm text-muted-foreground" data-usage-balance-message>
            {balance.message ?? "No balance was reported."}
          </p>
        )}
        {balance.status === "read" && balance.sufficient === false ? (
          <p className="text-xs text-warning">
            DeepSeek reports the balance is not enough for further calls.
          </p>
        ) : null}
        <p
          className={cn("text-xs", stale ? "text-warning" : "text-muted-foreground")}
          data-usage-balance-checked
        >
          {balance.status === "failed" ? "Last attempt" : "Checked"}{" "}
          {Number.isFinite(age) ? `${formatDuration(Math.max(0, age))} ago` : "at an unknown time"}
          {stale ? ": stale, refresh to read it again" : ""}
        </p>
      </div>
    </section>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
