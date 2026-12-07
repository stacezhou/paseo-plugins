import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { inputExperienceSettings } from "./settings.ts";

const copyValues = (values) => ({
  templateAction: values.templateAction,
  templates: values.templates.map((template) => ({ ...template })),
});

function TemplateEditor({ settings, theme }) {
  const colors = theme.colors;
  const [draft, setDraft] = useState(() => copyValues(settings.values));
  const [revision, setRevision] = useState(settings.revision);
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!dirty) {
      setDraft(copyValues(settings.values));
      setRevision(settings.revision);
    }
  }, [settings.revision, dirty]);

  const conflict = dirty && revision !== settings.revision;
  const invalid = draft.templates.some(
    (template) => !template.name.trim() || !template.prompt.trim(),
  );
  const update = (change) => {
    setDraft((previous) => change(previous));
    setDirty(true);
    setSaved(false);
  };
  const updateTemplate = (id, patch) => update((previous) => ({
    ...previous,
    templates: previous.templates.map((template) =>
      template.id === id ? { ...template, ...patch } : template,
    ),
  }));
  const moveTemplate = (index, direction) => update((previous) => {
    const templates = [...previous.templates];
    [templates[index], templates[index + direction]] =
      [templates[index + direction], templates[index]];
    return { ...previous, templates };
  });
  const inputStyle = {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    backgroundColor: colors.surface0,
    color: colors.foreground,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  };
  const smallButton = (label, onPress, disabled, danger = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 6,
        backgroundColor: colors.surface2,
        opacity: disabled ? 0.4 : 1,
      }}
    >
      <Text style={{
        fontSize: 12,
        color: danger ? colors.statusDanger : colors.foreground,
      }}>{label}</Text>
    </Pressable>
  );

  return (
    <View style={{ gap: 24 }}>
      <SettingsSection title="快捷模板" info="保存常用 Prompt，输入框上方会按此顺序显示快捷按钮。模板保存在当前设备。">
        <SettingsCard>
          <SettingsSelect
            label="点击模板按钮时"
            hint={draft.templateAction === "send"
              ? "直接发送模板内容；不会发送输入框中的草稿或附件。"
              : "将模板插入输入框，编辑后再发送。"}
            value={draft.templateAction}
            options={[
              { label: "填入输入框", value: "fill" },
              { label: "直接发送", value: "send" },
            ]}
            onValueChange={(templateAction) => update((previous) => ({ ...previous, templateAction }))}
            disabled={settings.saving}
          />
        </SettingsCard>
        {draft.templates.length === 0 && (
          <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
            还没有模板。添加一条常用 Prompt，保存后即可在输入框上方使用。
          </Text>
        )}
        {draft.templates.map((template, index) => (
          <SettingsCard key={template.id}>
            <View style={{ padding: 16, gap: 12 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
                  模板 {index + 1}
                </Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  {smallButton(`上移模板 ${index + 1}`, () => moveTemplate(index, -1), settings.saving || index === 0)}
                  {smallButton(`下移模板 ${index + 1}`, () => moveTemplate(index, 1), settings.saving || index === draft.templates.length - 1)}
                  {smallButton(`删除模板 ${index + 1}`, () => update((previous) => ({
                    ...previous,
                    templates: previous.templates.filter((item) => item.id !== template.id),
                  })), settings.saving, true)}
                </View>
              </View>
              <TextInput
                accessibilityLabel={`模板 ${index + 1} 名称`}
                placeholder="按钮名称，例如：继续执行"
                placeholderTextColor={colors.foregroundMuted}
                value={template.name}
                onChangeText={(name) => updateTemplate(template.id, { name })}
                editable={!settings.saving}
                style={inputStyle}
              />
              {!template.name.trim() && (
                <Text style={{ color: colors.statusDanger, fontSize: 12 }}>请填写模板名称。</Text>
              )}
              <TextInput
                accessibilityLabel={`模板 ${index + 1} Prompt 内容`}
                placeholder="输入常用 Prompt，支持多行内容"
                placeholderTextColor={colors.foregroundMuted}
                value={template.prompt}
                onChangeText={(prompt) => updateTemplate(template.id, { prompt })}
                multiline
                textAlignVertical="top"
                editable={!settings.saving}
                style={{ ...inputStyle, minHeight: 120, maxHeight: 320 }}
              />
              {!template.prompt.trim() && (
                <Text style={{ color: colors.statusDanger, fontSize: 12 }}>请填写 Prompt 内容。</Text>
              )}
            </View>
          </SettingsCard>
        ))}
        <SettingsCard>
          <SettingsAction
            label="添加快捷模板"
            actionLabel="添加模板"
            disabled={settings.saving}
            onPress={() => update((previous) => ({
              ...previous,
              templates: [...previous.templates, {
                id: globalThis.crypto?.randomUUID?.() ?? `template-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                name: "",
                prompt: "",
              }],
            }))}
          />
          <SettingsAction
            label={saved ? "设置已保存" : "保存模板设置"}
            hint="修改将在保存后生效。"
            actionLabel={settings.saving ? "保存中…" : "保存"}
            disabled={settings.saving || !dirty || invalid || conflict}
            onPress={async () => {
              if (await settings.save(draft, revision)) {
                setDirty(false);
                setSaved(true);
              }
            }}
          />
          {(settings.saveError || conflict) && (
            <SettingsRow
              label="设置未保存"
              error={conflict
                ? "设置已在其他页面更新。请重新载入后再编辑，避免覆盖其他修改。"
                : settings.saveError}
            />
          )}
          {(dirty || settings.saveError) && (
            <SettingsAction
              label="放弃当前未保存的修改"
              actionLabel="重新载入"
              disabled={settings.saving}
              onPress={async () => {
                await settings.reload();
                setDirty(false);
                setSaved(false);
              }}
            />
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Cmd / Ctrl + Enter">
        <SettingsCard>
          <SettingsRow
            label="空输入框一键引导排队消息"
            hint="Paseo 设为 Cmd/Ctrl+Enter 发送、运行时排队时，空输入框再按一次即可合并并引导发送所有排队消息。"
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

export function InputExperienceSettingsScreen({ theme }) {
  const settings = useSettings(inputExperienceSettings);
  if (settings.status === "ready") {
    return <TemplateEditor settings={settings} theme={theme} />;
  }
  return (
    <SettingsSection title="快捷模板">
      <SettingsCard>
        <SettingsRow
          label={settings.status === "loading" ? "正在载入模板设置…" : "无法载入模板设置"}
          error={settings.status === "loading" ? null : settings.error}
        />
        {settings.status !== "loading" && (
          <SettingsAction label="重新读取设置" actionLabel="重试" onPress={() => void settings.reload()} />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
