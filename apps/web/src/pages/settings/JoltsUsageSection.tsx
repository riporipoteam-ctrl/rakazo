import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery } from "@tanstack/react-query";
import { SettingsCard } from "../../components/settings/SettingsRows";
import { useSpaceQueries } from "../../lib/query/query";

/**
 * Free Jolts S1/S2 message usage against the day/week/month limits. When a
 * limit is used up the way onward is invites or credit codes, never a card.
 */
export function JoltsUsageSection() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const { data } = useQuery({ ...queries.usage.jolts.queryOptions(), staleTime: 30_000 });
  if (!data?.length) return null;
  const periodLabel = { day: t`Today`, week: t`This week`, month: t`This month` } as const;
  return (
    <SettingsCard className="py-3" data-testid="jolts-usage">
      <h3 className="text-body-sm font-medium text-foreground">
        <Trans>Free jolts messages</Trans>
      </h3>
      <div className="mt-3 space-y-4">
        {data.map((tier) => (
          <div key={tier.tier}>
            <p className="text-body-sm font-medium text-foreground">{tier.label}</p>
            <ul className="mt-1 space-y-1">
              {tier.windows.map((window) => (
                <li
                  key={window.period}
                  className="flex items-center gap-3 text-body-sm text-muted-foreground"
                >
                  <span className="w-24 shrink-0">{periodLabel[window.period]}</span>
                  <span
                    className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
                    role="progressbar"
                    aria-label={t`${tier.label} ${periodLabel[window.period]}`}
                    aria-valuenow={Math.min(window.used, window.limit)}
                    aria-valuemax={window.limit}
                  >
                    <span
                      className="block h-full rounded-full bg-foreground"
                      style={{
                        width: `${Math.min(100, (window.used / window.limit) * 100)}%`,
                      }}
                    />
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {t`${window.used} of ${window.limit}`}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <p className="mt-3 text-caption text-muted-foreground">
        <Trans>
          Used up a limit? Switch the bot to Jolts S1, or earn more by inviting friends or redeeming
          a credit code.
        </Trans>
      </p>
    </SettingsCard>
  );
}
