import { useEffect, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { validateHubUrl } from "../shared/hub-protocol";
import { issueHubDeviceSettings, issueHubHostSettings } from "../shared/settings";
import { fleetStore } from "./fleet-store";
import { setTrackerSnapshot } from "./goal-store";
import { pingIssueHub, syncDirectIssueHubConnection } from "./hub-connection";

export function IssueHubSettingsScreen({ theme }: PluginSurfaceProps) {
  const deviceSettings = useSettings(issueHubDeviceSettings);
  const hostSettings = useSettings(issueHubHostSettings);

  const [deviceUrl, setDeviceUrl] = useState("");
  const [devicePassword, setDevicePassword] = useState("");
  const [hostUrl, setHostUrl] = useState("");
  const [hostPassword, setHostPassword] = useState("");
  const [testState, setTestState] = useState<{ kind: "idle" | "testing" | "ok" | "error"; message: string }>({
    kind: "idle",
    message: "",
  });

  useEffect(() => {
    if (deviceSettings.status === "ready") {
      setDeviceUrl(deviceSettings.values.hubUrl);
      setDevicePassword(deviceSettings.values.password);
      syncDirectIssueHubConnection(deviceSettings.values, fleetStore, setTrackerSnapshot);
    }
  }, [deviceSettings.status, deviceSettings.status === "ready" ? deviceSettings.values.hubUrl : "", deviceSettings.status === "ready" ? deviceSettings.values.password : ""]);

  useEffect(() => {
    if (hostSettings.status === "ready") {
      setHostUrl(hostSettings.values.hubUrl);
      setHostPassword(hostSettings.values.password);
    }
  }, [hostSettings.status, hostSettings.status === "ready" ? hostSettings.values.hubUrl : "", hostSettings.status === "ready" ? hostSettings.values.password : ""]);

  const inputStyle = {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface2,
    fontSize: 13,
    marginTop: 6,
  } as const;

  const handleSaveDevice = async () => {
    if (deviceSettings.status !== "ready") return;
    const trimmedUrl = deviceUrl.trim();
    if (trimmedUrl) {
      try {
        validateHubUrl(trimmedUrl);
      } catch (err) {
        setTestState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    const next = { hubUrl: trimmedUrl, password: devicePassword };
    await deviceSettings.save(next, deviceSettings.revision);
    syncDirectIssueHubConnection(next, fleetStore, setTrackerSnapshot);
    setTestState({
      kind: "ok",
      message: trimmedUrl ? "已保存设备直连配置，前端将直接通过 HTTPS / WSS 连接 Issue Hub。" : "已清空设备直连配置，已切回本地模式。",
    });
  };

  const handleTestConnection = async () => {
    setTestState({ kind: "testing", message: "正在测试连接…" });
    try {
      const res = await pingIssueHub({ hubUrl: deviceUrl, password: devicePassword });
      const online = res.hosts.filter((h) => h.status === "online").length;
      setTestState({
        kind: "ok",
        message: `连接成功 (${res.hubId})：${res.issueCount} 个 Issue，${online}/${res.hosts.length} 台主机在线。`,
      });
    } catch (err) {
      setTestState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaveHost = async (urlValue: string, passwordValue: string, allowRemoteControl?: boolean) => {
    if (hostSettings.status !== "ready") return;
    const trimmedUrl = urlValue.trim();
    if (trimmedUrl) {
      try {
        validateHubUrl(trimmedUrl);
      } catch (err) {
        setTestState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    const nextAllowRemoteControl = allowRemoteControl ?? hostSettings.values.allowRemoteControl;
    await hostSettings.save(
      {
        hubUrl: trimmedUrl,
        password: passwordValue,
        allowRemoteControl: nextAllowRemoteControl,
        relayConnectedHosts: hostSettings.values.relayConnectedHosts,
      },
      hostSettings.revision,
    );
    setTestState({
      kind: "ok",
      message: trimmedUrl ? "已保存当前主机配置，daemon 将通过 WSS 自动连接 Issue Hub。" : "已清空当前主机配置，daemon 已切回本地模式。",
    });
  };

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection
        title="Issue Hub（当前设备 · 前端直连）"
        info="配置后前端直接通过 HTTPS + WSS 读写中心服务，即使部分电脑休眠离线也能查看和编辑所有 Issue。留空则使用本地模式。"
      >
        <SettingsCard>
          <View style={{ padding: 12, gap: 10 }}>
            <View>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>Hub 地址（HTTPS）</Text>
              <TextInput
                style={inputStyle}
                value={deviceUrl}
                onChangeText={setDeviceUrl}
                placeholder="https://issues.yourdomain.com"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
            <View>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>访问密码</Text>
              <TextInput
                style={inputStyle}
                value={devicePassword}
                onChangeText={setDevicePassword}
                placeholder="PASEO_ISSUE_HUB_PASSWORD"
                placeholderTextColor={theme.colors.foregroundMuted}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
          </View>
          <SettingsAction
            label="保存设备直连配置"
            actionLabel="保存"
            disabled={deviceSettings.status !== "ready" || deviceSettings.saving}
            onPress={() => void handleSaveDevice()}
          />
          <SettingsAction
            label="测试中心连接"
            actionLabel={testState.kind === "testing" ? "测试中…" : "测试"}
            disabled={!deviceUrl.trim() || !devicePassword || testState.kind === "testing"}
            onPress={() => void handleTestConnection()}
          />
          {testState.kind !== "idle" ? (
            <SettingsRow
              label={testState.kind === "error" ? "状态异常" : "连接状态"}
              hint={testState.kind === "error" ? undefined : testState.message}
              error={testState.kind === "error" ? testState.message : undefined}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Issue Hub（当前主机 · Daemon 上报与 MCP）"
        info="配置后当前主机的 paseo-daemon 会通过出站 WSS 实时上报会话状态，且本机 Agent 的 issue_* MCP 工具直接读写中心。也可用环境变量 PASEO_ISSUE_HUB_URL / PASEO_ISSUE_HUB_PASSWORD。"
      >
        <SettingsCard>
          <View style={{ padding: 12, gap: 10 }}>
            <View>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>主机 Hub 地址（HTTPS）</Text>
              <TextInput
                style={inputStyle}
                value={hostUrl}
                onChangeText={setHostUrl}
                placeholder="https://issues.yourdomain.com"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
            <View>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>主机访问密码</Text>
              <TextInput
                style={inputStyle}
                value={hostPassword}
                onChangeText={setHostPassword}
                placeholder="PASEO_ISSUE_HUB_PASSWORD"
                placeholderTextColor={theme.colors.foregroundMuted}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>
          </View>
          <SettingsAction
            label="保存当前主机配置"
            actionLabel="保存"
            disabled={hostSettings.status !== "ready" || hostSettings.saving}
            onPress={() => void handleSaveHost(hostUrl, hostPassword)}
          />
          <SettingsAction
            label="一键复用上方设备配置到当前主机"
            actionLabel="同步到主机"
            disabled={hostSettings.status !== "ready" || hostSettings.saving || !deviceUrl.trim() || !devicePassword}
            onPress={() => {
              setHostUrl(deviceUrl);
              setHostPassword(devicePassword);
              void handleSaveHost(deviceUrl, devicePassword);
            }}
          />
          {hostSettings.status === "ready" ? (
            <>
              <SettingsSwitch
                label="代理上报已连接的子主机（联邦中继）"
                hint="适用于 A → B 且 B 无法访问 Hub 的网络环境：开启后，当前主机会将 Paseo 联邦中已连接且未直连 Hub 的远程主机（如 B）的会话与后台任务一并同步到 Hub，并代转指令。"
                value={hostSettings.values.relayConnectedHosts}
                disabled={hostSettings.saving}
                onValueChange={(next) => {
                  void hostSettings.save(
                    { ...hostSettings.values, relayConnectedHosts: next },
                    hostSettings.revision,
                  );
                }}
              />
              <SettingsSwitch
                label="允许 Hub 远程控制本机（高风险）"
                hint="默认关闭以防公网 Hub 泄露导致远程控机：仅上报状态、同步绑定元数据并允许 MCP 读写。开启后允许 Hub 向本机（及代理的子主机）派发会话、发送 Prompt 和批准权限。"
                value={hostSettings.values.allowRemoteControl}
                disabled={hostSettings.saving}
                onValueChange={(next) => {
                  void hostSettings.save(
                    { ...hostSettings.values, allowRemoteControl: next },
                    hostSettings.revision,
                  );
                }}
              />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
