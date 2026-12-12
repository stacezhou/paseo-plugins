import { useRpc, type PluginClientContext, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { startRpc, statusRpc, type Snapshot } from "./shared/contracts";

const labels: Record<string, string> = {
  "update available": "可升级", updated: "已升级", current: "已是最新",
  "skipped (not installed)": "未安装", "skipped (local directory)": "本地目录",
  "skipped (installed version is newer)": "已安装更高版本",
  failed: "失败", skipped: "已跳过",
};

function SettingsScreen({ theme: { colors: c } }: PluginSurfaceProps) {
  const start = useRpc(startRpc);
  const status = useRpc(statusRpc);
  const [id, setId] = useState("");
  const [job, setJob] = useState<Snapshot>();
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState("");
  const busy = waiting || !!job?.running;
  const valid = /^[a-zA-Z0-9@_][a-zA-Z0-9._/@-]{0,179}$/.test(id.trim());

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const next = await status({});
        if (!active) return;
        setJob(next);
        setError("");
        setId(old => old || next.id);
        if (!next.running) return;
      } catch (e) {
        if (!active) return;
        setError(String(e));
      }
      timer = setTimeout(refresh, 1500);
    }
    if (!job || job.running) void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [status, job?.running]);

  async function run(check: boolean) {
    setWaiting(true);
    setError("");
    try {
      setJob(await start({ id: id.trim(), check }));
    } catch (e) {
      setError(String(e));
      setJob(undefined);
    } finally {
      setWaiting(false);
    }
  }

  function action(check: boolean) {
    const disabled = !valid || busy || !job;
    return <Pressable accessibilityRole="button" disabled={disabled} onPress={() => void run(check)}
      style={({ pressed }) => ({ paddingHorizontal: 16, paddingVertical: 10, borderRadius: 8,
        backgroundColor: check ? c.surface2 : c.accent, opacity: disabled ? 0.45 : pressed ? 0.75 : 1 })}>
      <Text style={{ color: check ? c.foreground : c.accentForeground, fontWeight: "600" }}>
        {check ? "检查更新" : "一键升级全部"}
      </Text>
    </Pressable>;
  }

  return <View style={{ gap: 16, paddingBottom: 24 }}>
    <Text style={{ color: c.foregroundMuted, lineHeight: 21 }}>
      仅升级在线主机上已安装的指定插件，支持 SSH 和 Relay。每台主机沿用自己的安装来源，升级后会重新加载插件。
    </Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
      <TextInput accessibilityLabel="插件 ID" placeholder="插件 ID，例如 paseo-issue" placeholderTextColor={c.foregroundMuted}
        autoCapitalize="none" autoCorrect={false} editable={!busy} value={id} onChangeText={setId}
        style={{ flexGrow: 1, flexBasis: 240, padding: 11, borderRadius: 8, color: c.foreground, backgroundColor: c.surface2 }} />
      {action(true)}{action(false)}
    </View>
    {!!id && !valid && <Text style={{ color: c.statusDanger }}>请输入有效的插件 ID</Text>}
    {!!(error || job?.error) && <Text selectable style={{ color: c.statusDanger }}>{error || job?.error}</Text>}
    {job?.id ? <>
      <Text style={{ color: c.foreground, fontWeight: "600", marginTop: 12 }}>
        {job.id} · {job.check ? "检查" : "升级"}{job.running ? "中" : job.error ? "失败" : "结束"} · {job.rows.length} / {job.total}
      </Text>
      {job.rows.map(({ label, status, detail }, i) =>
        <View key={i} style={{ borderTopWidth: 1, borderColor: c.surface2, paddingTop: 12, gap: 6 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
            <Text selectable style={{ color: c.foreground, flex: 1, fontWeight: "600" }}>{label}</Text>
            <Text style={{ color: status === "failed" ? c.statusDanger :
              ["updated", "current"].includes(status) ? c.statusSuccess : c.foreground }}>{labels[status] ?? status}</Text>
          </View>
          {!!detail && <Text selectable style={{ color: c.foregroundMuted, fontSize: 13 }}>{detail.replace(/\b[a-f0-9]{40}\b/g, s => s.slice(0, 9))}</Text>}
        </View>)}
    </> : null}
  </View>;
}

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "fleet",
    title: "插件升级",
    icon: "RefreshCw",
    Component: SettingsScreen,
  });
}
