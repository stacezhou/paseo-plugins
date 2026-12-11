import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
} from "@getpaseo/plugin/client/ui";
import {
  issueHubHostModeSchema,
  issueHubHostSettings,
  resolveIssueHubHostMode,
  type IssueHubHostMode,
} from "../shared/settings";

const HOST_MODE_HINT: Record<IssueHubHostMode, string> = {
  local: "仅本地：只追踪本机目标与会话，忽略其他已连接的联邦主机。",
  federated_hub:
    "联邦 Hub（Paseo 原生联邦）：目标与资源保存在本机 SQLite，直接通过 Paseo 联邦监控和管理已连接的子主机。",
};

export function IssueHubSettingsScreen(_props: PluginSurfaceProps) {
  const hostSettings = useSettings(issueHubHostSettings);

  if (hostSettings.status !== "ready") {
    return (
      <SettingsSection title="主机模式">
        <SettingsCard>
          <SettingsRow
            label={hostSettings.status === "loading" ? "正在载入主机模式设置…" : "无法载入主机模式设置"}
            error={hostSettings.status === "loading" ? undefined : hostSettings.error}
          />
          {hostSettings.status !== "loading" && (
            <SettingsAction label="重新读取设置" actionLabel="重试" onPress={() => void hostSettings.reload()} />
          )}
          {hostSettings.status === "invalid" && (
            <SettingsAction
              label="恢复默认主机模式"
              hint="恢复为默认的联邦 Hub 模式，不影响已保存的 Issue 数据。"
              actionLabel="恢复默认"
              disabled={hostSettings.saving}
              onPress={() => void hostSettings.reset()}
            />
          )}
        </SettingsCard>
      </SettingsSection>
    );
  }

  const currentMode = resolveIssueHubHostMode(hostSettings.values);

  return (
    <SettingsSection
      title="主机模式"
      info="支持两种模式：仅本地（local）与联邦 Hub（federated_hub，Paseo 原生联邦）。环境变量可用 PASEO_ISSUE_HUB_MODE=local|federated_hub。"
    >
      <SettingsCard>
        <SettingsSelect
          label="当前主机模式"
          hint={HOST_MODE_HINT[currentMode]}
          value={currentMode}
          options={[
            { label: "仅本地（不连接其他主机）", value: "local" },
            { label: "联邦 Hub（Paseo 原生联邦）", value: "federated_hub" },
          ]}
          disabled={hostSettings.saving}
          error={hostSettings.saveError}
          onValueChange={(value) => {
            const parsed = issueHubHostModeSchema.safeParse(value);
            if (!parsed.success || hostSettings.saving) return;
            void hostSettings.save({ mode: parsed.data }, hostSettings.revision);
          }}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
