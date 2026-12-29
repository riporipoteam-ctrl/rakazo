import { useLingui } from "@lingui/react/macro";
import { rpcQuery } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { SettingsGroup, SettingsRow } from "./settings-group";

/**
 * Free Jolts S1/S2 message usage against the day/week/month limits. When a
 * limit is used up the way onward is invites or credit codes, never a card.
 */
export function JoltsUsageGroup() {
  const { t } = useLingui();
  const usage = useScreenQuery(rpcQuery("usage/jolts"));
  if (!usage.data?.length) return null;
  const periodLabel = { day: t`Today`, week: t`This week`, month: t`This month` } as const;
  return (
    <SettingsGroup
      label={t`Free jolts messages`}
      footer={t`Used up a limit? Switch the bot to Jolts S1, or earn more by inviting friends or redeeming a credit code.`}
    >
      {usage.data.flatMap((tier) =>
        tier.windows.map((window) => (
          <SettingsRow
            key={`${tier.tier}-${window.period}`}
            title={`${tier.label} · ${periodLabel[window.period]}`}
            value={t`${window.used} of ${window.limit}`}
          />
        )),
      )}
    </SettingsGroup>
  );
}
