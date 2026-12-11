import { useEffect, useState } from "react";
import { Text, TextInput, View } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { validateHubUrl } from "../shared/hub-protocol";
import {
  issueHubDeviceSettings,
  issueHubHostModeSchema,
  issueHubHostSettings,
  resolveIssueHubHostMode,
  type IssueHubHostMode,
} from "../shared/settings";
import { fleetStore } from "./fleet-store";
import { setTrackerSnapshot } from "./goal-store";
import { pingIssueHub, syncDirectIssueHubConnection } from "./hub-connection";

const MODE_DESCRIPTIONS: Record<IssueHubHostMode, string> = {
  local: "仅管理本机：目标保存在本机 SQLite（~/.paseo/paseo-issue/issues.sqlite），不连接公网 Hub，也不拉取 Paseo 联邦中的其他主机。",
  hub: "独立 Hub：连接独立的公网/自建 paseo-issue-hub（HTTPS / WSS），目标保存在独立 Hub；本机 Agent 的 issue_* MCP 工具直接读写中心。",
  federated_hub: "联邦 Hub（Paseo 联邦，不连公网）：目标保存在本机（Paseo 联邦中心节点）的 SQLite，直接通过 Paseo 原生联邦（如 A → B、A → C）监控和管理所有已连接的子主机。",
};

export function IssueHubSettingsScreen({ theme }: PluginSurfaceProps) {
  const deviceSettings = useSettings(issueHubDeviceSettings);
  const hostSettings = useSettings(issueHubHostSettings);

  const [deviceUrl, setDeviceUrl] = useState("");
  const [devicePassword, setDevicePassword] = useState("");
  const [hostMode, setHostMode] = useState<IssueHubHostMode>("federated_hub");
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
  }, [
    deviceSettings.status,
    deviceSettings.status === "ready" ? deviceSettings.values.hubUrl : "",
    deviceSettings.status === "ready" ? deviceSettings.values.password : "",
  ]);

  useEffect(() => {
    if (hostSettings.status === "ready") {
      setHostMode(resolveIssueHubHostMode(hostSettings.values));
      setHostUrl(hostSettings.values.hubUrl);
      setHostPassword(hostSettings.values.password);
    }
  }, [
    hostSettings.status,
    hostSettings.status === "ready" ? hostSettings.values.mode ?? "" : "",
    hostSettings.status === "ready" ? hostSettings.values.hubUrl : "",
    hostSettings.status === "ready" ? hostSettings.values.password : "",
  ]);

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
      message: trimmedUrl ? "已保存设备直连配置，前端将直接通过 HTTPS / WSS 连接独立 Hub。" : "已清空设备直连配置，前端将通过已连接主机读取。",
    });
  };

  const handleTestConnection = async (urlToTest: string, passwordToTest: string) => {
    setTestState({ kind: "testing", message: "正在测试连接…" });
    try {
      const res = await pingIssueHub({ hubUrl: urlToTest, password: passwordToTest });
      const online = res.hosts.filter((h) => h.status === "online").length;
      setTestState({
        kind: "ok",
        message: `连接成功 (${res.hubId})：${res.issueCount} 个 Issue，${online}/${res.hosts.length} 台主机在线。`,
      });
    } catch (err) {
      setTestState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaveHost = async (
    nextMode: IssueHubHostMode,
    urlValue: string,
    passwordValue: string,
    overrides?: { allowRemoteControl?: boolean; relayConnectedHosts?: boolean },
  ) => {
    if (hostSettings.status !== "ready") return;
    const trimmedUrl = urlValue.trim();
    if (nextMode === "hub") {
      if (!trimmedUrl || !passwordValue) {
        setTestState({ kind: "error", message: "请填写独立 Hub 地址（HTTPS）和访问密码。" });
        return;
      }
      try {
        validateHubUrl(trimmedUrl);
      } catch (err) {
        setTestState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    await hostSettings.save(
      {
        mode: nextMode,
        hubUrl: trimmedUrl,
        password: passwordValue,
        allowRemoteControl: overrides?.allowRemoteControl ?? hostSettings.values.allowRemoteControl,
        relayConnectedHosts: overrides?.relayConnectedHosts ?? hostSettings.values.relayConnectedHosts,
      },
      hostSettings.revision,
    );
    const modeLabel =
      nextMode === "local"
        ? "仅本地"
        : nextMode === "federated_hub"
          ? "联邦 Hub（Paseo 联邦）"
          : "独立 Hub";
    setTestState({
      kind: "ok",
      message:
        nextMode === "hub"
          ? "已保存当前主机为「独立 Hub」模式，daemon 将通过 WSS 自动连接独立 Hub。"
          : `已切换当前主机为「${modeLabel}」模式（不连公网，目标保存在本机 issues.sqlite）。`,
    });
  };

  const hasSavedDeviceHub = Boolean(
    deviceSettings.status === "ready" && (deviceSettings.values.hubUrl.trim() || deviceSettings.values.password),
  );
  const showDeviceHubSection = hostMode === "hub" || hasSavedDeviceHub;

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection
        title="运行模式"
        info="支持三种模式：仅本地、联邦 Hub（Paseo 联邦，不连公网）、独立 Hub（公网/自建服务）。环境变量可用 PASEO_ISSUE_HUB_MODE=local|federated_hub|hub。"
      >
        <SettingsCard>
          <SettingsSelect
            label="当前主机运行模式"
            hint={MODE_DESCRIPTIONS[hostMode]}
            value={hostMode}
            options={[
              { label: "仅本地（仅本机 SQLite）", value: "local" },
              { label: "联邦 Hub（Paseo 联邦，不连公网）", value: "federated_hub" },
              { label: "独立 Hub（连接公网/自建 Hub）", value: "hub" },
            ]}
            disabled={hostSettings.status !== "ready" || hostSettings.saving}
            onValueChange={(value) => {
              const parsed = issueHubHostModeSchema.safeParse(value);
              if (!parsed.success) return;
              const nextMode = parsed.data;
              setHostMode(nextMode);
              if (nextMode !== "hub") {
                void handleSaveHost(nextMode, hostUrl, hostPassword);
              } else if (hostUrl.trim() && hostPassword) {
                void handleSaveHost("hub", hostUrl, hostPassword);
              }
            }}
          />

          {hostMode === "federated_hub" ? (
            <SettingsRow
              label="子主机配置说明（如 A → B）"
              hint="在中心节点 A 上选择「联邦 Hub」；在被连接的子主机 B 上选择「仅本地」即可（B 无需配置任何 Hub 地址）。目标统一保存在中心节点 A 的本机 issues.sqlite。"
            />
          ) : null}

          {hostMode === "hub" ? (
            <>
              <View style={{ padding: 12, gap: 10 }}>
                <View>
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>独立 Hub 地址（HTTPS）</Text>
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
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>访问密码</Text>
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
                onPress={() => void handleSaveHost("hub", hostUrl, hostPassword)}
              />
              <SettingsAction
                label="复用下方设备直连地址到当前主机"
                actionLabel="同步到主机"
                disabled={hostSettings.status !== "ready" || hostSettings.saving || !deviceUrl.trim() || !devicePassword}
                onPress={() => {
                  setHostUrl(deviceUrl);
                  setHostPassword(devicePassword);
                  void handleSaveHost("hub", deviceUrl, devicePassword);
                }}
              />
              {hostSettings.status === "ready" ? (
                <>
                  <SettingsSwitch
                    label="代理上报无法直连 Hub 的子主机（可选）"
                    hint="当此主机连着无法访问公网 Hub 的内网子主机时开启，自动跳过已直连 Hub 的主机。"
                    value={hostSettings.values.relayConnectedHosts}
                    disabled={hostSettings.saving}
                    onValueChange={(next) => {
                      void handleSaveHost("hub", hostUrl, hostPassword, { relayConnectedHosts: next });
                    }}
                  />
                  <SettingsSwitch
                    label="允许独立 Hub 远程控制本机（高风险）"
                    hint="默认关闭以防公网 Hub 泄露导致远程控机：仅上报状态、同步绑定元数据并允许 MCP 读写。开启后允许 Hub 向本机派发会话、发送 Prompt 和批准权限。"
                    value={hostSettings.values.allowRemoteControl}
                    disabled={hostSettings.saving}
                    onValueChange={(next) => {
                      void handleSaveHost("hub", hostUrl, hostPassword, { allowRemoteControl: next });
                    }}
                  />
                </>
              ) : null}
            </>
          ) : null}

          {!showDeviceHubSection && testState.kind !== "idle" ? (
            <SettingsRow
              label={testState.kind === "error" ? "状态异常" : "状态"}
              hint={testState.kind === "error" ? undefined : testState.message}
              error={testState.kind === "error" ? testState.message : undefined}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {showDeviceHubSection ? (
        <SettingsSection
          title="独立 Hub 前端直连（当前设备 · 可选）"
          info={
            hostMode === "hub"
              ? "配置后手机/桌面端直接通过 HTTPS + WSS 读写独立 Hub，不依赖任何主机开机；留空则通过已连接主机读取。"
              : "检测到当前设备仍残留独立 Hub 直连配置。使用「仅本地」或「联邦 Hub」时建议清空，否则前端会优先展示独立 Hub 的数据。"
          }
        >
          <SettingsCard>
            {hostMode === "hub" ? (
              <>
                <View style={{ padding: 12, gap: 10 }}>
                  <View>
                    <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>独立 Hub 地址（HTTPS）</Text>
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
                  label="测试独立 Hub 连接"
                  actionLabel={testState.kind === "testing" ? "测试中…" : "测试"}
                  disabled={!(deviceUrl.trim() || hostUrl.trim()) || !(devicePassword || hostPassword) || testState.kind === "testing"}
                  onPress={() =>
                    void handleTestConnection(
                      deviceUrl.trim() ? deviceUrl : hostUrl,
                      deviceUrl.trim() ? devicePassword : hostPassword,
                    )
                  }
                />
              </>
            ) : (
              <SettingsAction
                label="清除当前设备的独立 Hub 直连配置"
                hint={`当前残留地址：${deviceUrl || "（已配置密码）"}`}
                actionLabel="清除"
                disabled={deviceSettings.status !== "ready" || deviceSettings.saving}
                onPress={() => {
                  setDeviceUrl("");
                  setDevicePassword("");
                  if (deviceSettings.status === "ready") {
                    const next = { hubUrl: "", password: "" };
                    void deviceSettings.save(next, deviceSettings.revision).then(() => {
                      syncDirectIssueHubConnection(next, fleetStore, setTrackerSnapshot);
                      setTestState({ kind: "ok", message: "已清除设备直连配置，前端将直接读取本地/联邦主机数据。" });
                    });
                  }
                }}
              />
            )}
            {testState.kind !== "idle" ? (
              <SettingsRow
                label={testState.kind === "error" ? "状态异常" : "状态"}
                hint={testState.kind === "error" ? undefined : testState.message}
                error={testState.kind === "error" ? testState.message : undefined}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </View>
  );
}
