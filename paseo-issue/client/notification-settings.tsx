import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { notificationSettings } from "../shared/settings";

export function NotificationSettingsScreen() {
  const settings = useSettings(notificationSettings);
  return (
    <SettingsSection title="Inbox 消息通知">
      <SettingsCard>
        {settings.status === "ready" ? (
          <SettingsSwitch
            label="系统提醒（Mac 弹窗 / 手机推送）"
            hint="默认关闭，消息仅显示在插件 Inbox。开启后由 Paseo 按通知权限和通知设置投递提醒。"
            value={settings.values.systemNotifications}
            onValueChange={(systemNotifications) => {
              void settings.save({ ...settings.values, systemNotifications }, settings.revision);
            }}
            disabled={settings.saving}
          />
        ) : (
          <SettingsRow
            label={settings.status === "loading" ? "正在载入通知设置…" : "无法载入通知设置"}
            error={settings.status === "loading" ? null : settings.error}
          />
        )}
        {settings.saveError ? <SettingsRow label="设置未保存" error={settings.saveError} /> : null}
        {settings.status === "error" || settings.status === "invalid" || settings.saveError ? (
          <SettingsAction label="重新读取通知设置" actionLabel="重试" disabled={settings.saving} onPress={() => void settings.reload()} />
        ) : null}
        <SettingsRow
          label="当前主机的通知策略"
          hint="此开关同时控制当前主机的桌面提醒与手机推送，其他主机可分别设置。自动恢复和已授权的 Agent 催促按原有策略执行。"
        />
      </SettingsCard>
    </SettingsSection>
  );
}
