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
  local: "数据仅保存在本机 SQLite（~/.paseo/paseo-issue/issues.sqlite），不连接公网 Hub。隔离网子主机（如无法直连 Hub 的 Host B）请选择此模式。",
  hub: "本机直连公网 Issue Hub（HTTPS / WSS），仅上报本机状态，本机 Agent 的 issue_* MCP 工具直接读写中心。",
  federated_hub: "本机直连公网 Issue Hub，并作为联邦中继网关：把 Paseo 联邦中已连接且未直连 Hub 的子主机（如 A → B、A → C）一并代理上报给 Hub 并代转指令。",
};

export function IssueHubSettingsScreen({ theme }: PluginSurfaceProps) {
  const deviceSettings = useSettings(issueHubDeviceSettings);
  const hostSettings = useSettings(issueHubHostSettings);

  const [deviceUrl, setDeviceUrl] = useState("");
  const [devicePassword, setDevicePassword] = useState("");
  const [hostMode, setHostMode] = useState<IssueHubHostMode>("local");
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
    hostSettings.status === "ready" ? String(hostSettings.values.relayConnectedHosts) : "",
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
      message: trimmedUrl ? "已保存设备直连配置，前端将直接通过 HTTPS / WSS 连接 Issue Hub。" : "已清空设备直连配置，前端将通过已连接主机读取。",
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
    allowRemoteControl?: boolean,
  ) => {
    if (hostSettings.status !== "ready") return;
    const trimmedUrl = urlValue.trim();
    if (nextMode !== "local") {
      if (!trimmedUrl || !passwordValue) {
        setTestState({ kind: "error", message: "请填写 Hub 地址（HTTPS）和访问密码。" });
        return;
      }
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
        mode: nextMode,
        hubUrl: trimmedUrl,
        password: passwordValue,
        allowRemoteControl: nextAllowRemoteControl,
        relayConnectedHosts: nextMode === "federated_hub",
      },
      hostSettings.revision,
    );
    const modeLabel = nextMode === "local" ? "仅本地" : nextMode === "hub" ? "独立 Hub" : "联邦 Hub";
    setTestState({
      kind: "ok",
      message:
        nextMode === "local"
          ? "已切换当前主机为「仅本地」模式（数据保存在本机 issues.sqlite）。"
          : `已保存当前主机为「${modeLabel}」模式，daemon 将通过 WSS 自动连接 Issue Hub。`,
    });
  };

  const isHubHostMode = hostMode === "hub" || hostMode === "federated_hub";

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection
        title="当前主机运行模式（Daemon）"
        info="支持三种模式：仅本地、独立 Hub、联邦 Hub。环境变量可用 PASEO_ISSUE_HUB_MODE=local|hub|federated_hub。"
      >
        <SettingsCard>
          <SettingsSelect
            label="运行模式"
            hint={MODE_DESCRIPTIONS[hostMode]}
            value={hostMode}
            options={[
              { label: "仅本地（Local SQLite）", value: "local" },
              { label: "独立 Hub（直连中心）", value: "hub" },
              { label: "联邦 Hub（直连中心 + 代理子主机）", value: "federated_hub" },
            ]}
            disabled={hostSettings.status !== "ready" || hostSettings.saving}
            onValueChange={(value) => {
              const parsed = issueHubHostModeSchema.safeParse(value);
              if (!parsed.success) return;
              const nextMode = parsed.data;
              setHostMode(nextMode);
              if (nextMode === "local") {
                void handleSaveHost("local", hostUrl, hostPassword);
              } else if (hostUrl.trim() && hostPassword) {
                void handleSaveHost(nextMode, hostUrl, hostPassword);
              }
            }}
          />

          {isHubHostMode ? (
            <>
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
                onPress={() => void handleSaveHost(hostMode, hostUrl, hostPassword)}
              />
              <SettingsAction
                label="复用下方设备直连地址到当前主机"
                actionLabel="同步到主机"
                disabled={hostSettings.status !== "ready" || hostSettings.saving || !deviceUrl.trim() || !devicePassword}
                onPress={() => {
                  setHostUrl(deviceUrl);
                  setHostPassword(devicePassword);
                  void handleSaveHost(hostMode, deviceUrl, devicePassword);
                }}
              />
              {hostSettings.status === "ready" ? (
                <SettingsSwitch
                  label="允许 Hub 远程控制本机（高风险）"
                  hint={
                    hostMode === "federated_hub"
                      ? "默认关闭以防公网 Hub 泄露导致远程控机。开启后允许 Hub 向本机及代理的子主机派发会话、发送 Prompt 和批准权限。"
                      : "默认关闭以防公网 Hub 泄露导致远程控机：仅上报状态、同步绑定元数据并允许 MCP 读写。开启后允许 Hub 向本机派发会话、发送 Prompt 和批准权限。"
                  }
                  value={hostSettings.values.allowRemoteControl}
                  disabled={hostSettings.saving}
                  onValueChange={(next) => {
                    void handleSaveHost(hostMode, hostUrl, hostPassword, next);
                  }}
                />
              ) : null}
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="当前设备前端直连（可选）"
        info="填写后当前手机/桌面端直接通过 HTTPS + WSS 读写中心，不依赖任何主机开机；留空则通过已连接的主机读取。"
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
            disabled={!(deviceUrl.trim() || hostUrl.trim()) || !(devicePassword || hostPassword) || testState.kind === "testing"}
            onPress={() =>
              void handleTestConnection(
                deviceUrl.trim() ? deviceUrl : hostUrl,
                deviceUrl.trim() ? devicePassword : hostPassword,
              )
            }
          />
          {testState.kind !== "idle" ? (
            <SettingsRow
              label={testState.kind === "error" ? "状态异常" : "状态"}
              hint={testState.kind === "error" ? undefined : testState.message}
              error={testState.kind === "error" ? testState.message : undefined}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
