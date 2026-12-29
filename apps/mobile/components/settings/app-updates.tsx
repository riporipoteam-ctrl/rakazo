import { ph } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { useEffect, useState } from "react";
import { Alert } from "react-native";
import type { ServerUpdateInfo } from "../../lib/api/client-update";
import {
  checkForUpdatesManually,
  currentUpdateInfo,
  fetchServerUpdateInfo,
  restartForDownloadedUpdate,
} from "../../lib/api/client-update";
import { formatUpdateLabel, getAppVersionInfo } from "../../lib/platform/app-version";
import { SettingsGroup, SettingsRow } from "./settings-group";

type CheckState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "up-to-date" }
  | { kind: "downloaded" }
  | { kind: "failed" };

/**
 * App version and self-hosted OTA updates: the running version, a manual
 * check that downloads any newer JavaScript/asset update, restart-to-apply,
 * and an honest note when the server says only a new native build can move
 * this install forward. Automatic checks already run on launch/foreground.
 */
export function AppUpdatesSettings() {
  const { t } = useLingui();
  const [state, setState] = useState<CheckState>({ kind: "idle" });
  const [server, setServer] = useState<ServerUpdateInfo | null>(null);
  const versionInfo = getAppVersionInfo();
  const current = currentUpdateInfo();

  useEffect(() => {
    let cancelled = false;
    void fetchServerUpdateInfo().then((info) => {
      if (!cancelled) setServer(info);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const check = async () => {
    setState({ kind: "checking" });
    const [result, info] = await Promise.all([checkForUpdatesManually(), fetchServerUpdateInfo()]);
    setServer(info);
    if (result.kind === "downloaded" || result.kind === "rollback-downloaded") {
      setState({ kind: "downloaded" });
    } else if (result.kind === "up-to-date") {
      setState({ kind: "up-to-date" });
    } else if (result.kind === "disabled") {
      Alert.alert(
        t`Updates`,
        t`Over-the-air updates are not enabled in this build, so it can only change with a new download.`,
      );
      setState({ kind: "idle" });
    } else {
      Alert.alert(t`Could not check for updates`, result.message);
      setState({ kind: "failed" });
    }
  };

  const restart = async () => {
    if (!(await restartForDownloadedUpdate())) {
      Alert.alert(t`Update downloaded`, t`Close and reopen the app to finish updating.`);
    }
  };

  const availableVersion = server?.update?.version ?? undefined;
  const detail =
    state.kind === "checking"
      ? t`Checking…`
      : state.kind === "downloaded"
        ? t`Update downloaded. Restart to apply it, or it applies on the next launch.`
        : state.kind === "up-to-date"
          ? t`You are on the latest version.`
          : server?.requiresNativeUpdate && server.nativeRelease
            ? t`Version ${ph({ version: server.nativeRelease.version })} needs a new app download; it cannot arrive over the air.`
            : availableVersion
              ? t`Latest update: ${ph({ version: availableVersion })}`
              : undefined;

  return (
    <SettingsGroup label={t`App updates`}>
      <SettingsRow
        title={t`Version`}
        value={versionInfo.nativeLabel ?? undefined}
        detail={formatUpdateLabel(versionInfo.update)}
      />
      {current.runtimeVersion ? (
        <SettingsRow title={t`Update channel`} value={current.runtimeVersion} />
      ) : null}
      <SettingsRow
        accessibilityRole="button"
        title={t`Check for updates`}
        detail={detail}
        disabled={state.kind === "checking"}
        onPress={() => void check()}
      />
      {state.kind === "downloaded" ? (
        <SettingsRow
          accessibilityRole="button"
          title={t`Restart to update`}
          onPress={() => void restart()}
        />
      ) : null}
    </SettingsGroup>
  );
}
