const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DEADLINE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const LOCAL_DEADLINE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2})(?::(\d{2}))?$/;
const LEGACY_LOCAL_DEADLINE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?$/;

function validDate(year: number, month: number, day: number): boolean {
  if (year < 100 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Date-only deadlines remain readable for existing goals. New timestamps carry a timezone. */
export function isValidDeadline(raw: string): boolean {
  const date = DATE_ONLY.exec(raw);
  if (date) return validDate(Number(date[1]), Number(date[2]), Number(date[3]));
  const iso = ISO_DEADLINE.exec(raw);
  if (!iso || !validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))) return false;
  if (Number(iso[4]) > 23 || Number(iso[5]) > 59 || Number(iso[6] ?? 0) > 59) return false;
  if (iso[7] !== "Z") {
    const [hour, minute] = iso[7].slice(1).split(":").map(Number);
    if (hour > 23 || minute > 59) return false;
  }
  return Number.isFinite(Date.parse(raw));
}

export function deadlineEndMs(raw: string | null | undefined): number | null {
  const value = raw?.trim();
  if (!value) return null;
  if (!isValidDeadline(value)) {
    // Older releases accepted local timestamps without a timezone. Keep them readable;
    // the owning server upgrades them to zoned timestamps when loading its goals.
    const local = LEGACY_LOCAL_DEADLINE.exec(value);
    if (!local || !validDate(Number(local[1]), Number(local[2]), Number(local[3])) || Number(local[4]) > 23 || Number(local[5]) > 59 || Number(local[6] ?? 0) > 59) return null;
    const ms = Date.parse(value.replace(" ", "T"));
    return Number.isFinite(ms) ? ms : null;
  }
  const date = DATE_ONLY.exec(value);
  return date
    ? new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]), 23, 59, 59, 999).getTime()
    : Date.parse(value);
}

const pad = (value: number) => String(value).padStart(2, "0");

/** Render in the viewer's local timezone; never expose UTC as an unlabelled local input. */
export function formatDeadlineInput(raw: string | null | undefined): string {
  const ms = deadlineEndMs(raw);
  if (ms === null) return "";
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatDeadlineAt(raw: string | null | undefined): string {
  const formatted = formatDeadlineInput(raw);
  if (!formatted) return "未设置";
  return DATE_ONLY.test(raw?.trim() ?? "") ? `${raw?.trim()} 当日结束` : formatted;
}

/** Local date + hour (minutes optional) -> a portable UTC instant for storage and RPC. */
export function parseDeadlineInput(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  const parts = LOCAL_DEADLINE.exec(value);
  if (!parts) throw new Error("请输入截止日期和小时，例如 2026-12-07 18:00。");
  const [year, month, day, hour, minute] = parts.slice(1).map((part) => Number(part ?? 0));
  if (!validDate(year, month, day) || hour > 23 || minute > 59) {
    throw new Error("截止日期或时间无效。");
  }
  const date = new Date(year, month - 1, day, hour, minute);
  // Reject nonexistent local times (for example a skipped hour when daylight saving starts).
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) {
    throw new Error("该时间在当前时区不存在，请选择其他时间。");
  }
  return date.toISOString();
}

export function deadlineTimezoneLabel(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "本地时区";
}

/** Quick presets use 23:00 local time, or keep an existing deadline's local hour/minute. */
export function addDaysDeadline(offsetDays: number, nowMs = Date.now(), existing?: string | null): string {
  const now = new Date(nowMs);
  const previousMs = deadlineEndMs(existing);
  const previous = previousMs === null ? null : new Date(previousMs);
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offsetDays, previous?.getHours() ?? 23, previous?.getMinutes() ?? 0).toISOString();
}
