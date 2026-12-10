import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
} from "@getpaseo/plugin/client/ui";
import { defaultIssueViewSchema, goalSettings } from "../shared/settings";

export function GoalSettingsScreen(_props: PluginSurfaceProps) {
  const settings = useSettings(goalSettings);

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Issue 视图">
        <SettingsCard>
          <SettingsRow
            label={settings.status === "loading" ? "正在载入视图设置…" : "无法载入视图设置"}
            error={settings.status === "loading" ? undefined : settings.error}
          />
          {settings.status !== "loading" && (
            <SettingsAction label="重新读取设置" actionLabel="重试" onPress={() => void settings.reload()} />
          )}
          {settings.status === "invalid" && (
            <SettingsAction
              label="恢复默认视图设置"
              hint="仅重置此设备的视图偏好，不影响 Issue 数据。"
              actionLabel="恢复默认"
              disabled={settings.saving}
              onPress={() => void settings.reset()}
            />
          )}
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection title="Issue 视图" info="视图偏好保存在当前设备。">
      <SettingsCard>
        <SettingsSelect
          label="默认展示视图"
          hint="打开 Issue 页面时使用；直接打开某个 Issue 时仍显示详情。"
          value={settings.values.defaultIssueView}
          options={[
            { label: "Inbox", value: "inbox" },
            { label: "列表", value: "issues" },
            { label: "优先 Inbox，为空时展示列表", value: "inbox_if_nonempty" },
          ]}
          disabled={settings.saving}
          error={settings.saveError}
          onValueChange={(value) => {
            const selected = defaultIssueViewSchema.safeParse(value);
            if (!selected.success || settings.saving) return;
            void settings.save({ ...settings.values, defaultIssueView: selected.data }, settings.revision);
          }}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
