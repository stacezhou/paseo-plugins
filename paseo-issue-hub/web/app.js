// Paseo Issue Hub — Standalone Web UI (zero-build ES module)

const BASE_PATH = typeof window.__PASEO_BASE_PATH__ === "string"
  ? window.__PASEO_BASE_PATH__.replace(/\/+$/, "")
  : "";
const STORAGE_PASSWORD_KEY = "paseo_issue_hub_password_v1";
const STORAGE_THEME_KEY = "paseo_issue_hub_theme_v1";
const STATUS_ORDER = ["in_review", "in_progress", "todo", "done"];
const STATUS_CYCLE = ["todo", "in_progress", "in_review", "done"];

const STATUS_META = {
  todo: { label: "待启动", color: "var(--fg-muted)" },
  in_progress: { label: "推进中", color: "var(--accent)" },
  in_review: { label: "待人审", color: "var(--warning)" },
  done: { label: "已完成", color: "var(--success)" },
};

const PRIORITY_META = {
  0: { label: "无优先级", short: "—", cls: "priority-0" },
  1: { label: "紧急", short: "!!!", cls: "priority-1" },
  2: { label: "高", short: "!!", cls: "priority-2" },
  3: { label: "中", short: "!", cls: "priority-3" },
  4: { label: "低", short: "↓", cls: "priority-4" },
};

const RECOVERY_META = {
  retry_errors: "报错自动重试",
  auto_continue: "停住自动轻推",
  notify_only: "仅提醒人类",
};

// ============================================================================
// State
// ============================================================================

const state = {
  password: "",
  remember: true,
  authed: false,
  authError: "",
  authLoading: false,
  theme: "dark",

  wsStatus: "disconnected", // disconnected | connecting | connected
  hubId: "issue-hub",
  snapshot: null,
  revision: 0,

  view: "issues", // issues | inbox
  scope: "active", // active | all | archived
  inboxFilter: "all", // all | human | runtime
  search: "",
  filterHost: "",
  filterLabel: "",
  filterPriority: "",
  onlyAttention: false,

  collapsedGroups: new Set(["done"]),
  collapsedParents: new Set(),

  selectedGoalId: null,
  editingDescription: false,
  timelineGoalId: null,
  timelineEntries: [],
  timelineLoading: false,
  timelineFilter: "all", // all | comment | activity

  showCreateModal: false,
  showHostsModal: false,
  busyAction: false,
};

let ws = null;
let wsPingTimer = null;
let wsReconnectTimer = null;
let wsReconnectAttempt = 0;
let hiddenCloseTimer = null;

// ============================================================================
// Utilities
// ============================================================================

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function showToast(message, type = "info") {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s";
    setTimeout(() => el.remove(), 220);
  }, 3000);
}

function initTheme() {
  try {
    const saved = localStorage.getItem(STORAGE_THEME_KEY);
    if (saved === "light" || saved === "dark") {
      state.theme = saved;
    } else if (window.matchMedia?.("(prefers-color-scheme: light)").matches) {
      state.theme = "light";
    }
  } catch {
    // ignore
  }
  document.documentElement.setAttribute("data-theme", state.theme);
}

function toggleTheme() {
  state.theme = state.theme === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", state.theme);
  try {
    localStorage.setItem(STORAGE_THEME_KEY, state.theme);
  } catch {
    // ignore
  }
  render();
}

function loadSavedPassword() {
  try {
    const fromLocal = localStorage.getItem(STORAGE_PASSWORD_KEY);
    if (fromLocal) {
      state.password = fromLocal;
      state.remember = true;
      return fromLocal;
    }
    const fromSession = sessionStorage.getItem(STORAGE_PASSWORD_KEY);
    if (fromSession) {
      state.password = fromSession;
      state.remember = false;
      return fromSession;
    }
  } catch {
    // ignore
  }
  return "";
}

function savePassword(password, remember) {
  try {
    localStorage.removeItem(STORAGE_PASSWORD_KEY);
    sessionStorage.removeItem(STORAGE_PASSWORD_KEY);
    if (password) {
      if (remember) localStorage.setItem(STORAGE_PASSWORD_KEY, password);
      else sessionStorage.setItem(STORAGE_PASSWORD_KEY, password);
    }
  } catch {
    // ignore
  }
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diff = Date.now() - ms;
  const abs = Math.abs(diff);
  if (abs < 45_000) return "刚刚";
  if (abs < 3600_000) return `${Math.round(abs / 60_000)}分钟${diff >= 0 ? "前" : "后"}`;
  if (abs < 86400_000) return `${Math.round(abs / 3600_000)}小时${diff >= 0 ? "前" : "后"}`;
  if (abs < 86400_000 * 30) return `${Math.round(abs / 86400_000)}天${diff >= 0 ? "前" : "后"}`;
  return new Date(ms).toLocaleDateString("zh-CN");
}

function formatDueBadge(dueAt) {
  if (!dueAt) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(dueAt);
  const targetMs = dateOnly ? Date.parse(`${dueAt}T23:59:59`) : Date.parse(dueAt);
  if (!Number.isFinite(targetMs)) return null;
  const diff = targetMs - Date.now();
  if (diff < 0) {
    const hours = Math.max(1, Math.round(Math.abs(diff) / 3600_000));
    return {
      text: hours >= 48 ? `逾期 ${Math.round(hours / 24)}天` : `逾期 ${hours}h`,
      tone: "danger",
    };
  }
  const hours = Math.round(diff / 3600_000);
  if (hours <= 24) return { text: hours <= 1 ? "<1h" : `${hours}h`, tone: "warning" };
  const days = Math.ceil(diff / 86400_000);
  if (days <= 3) return { text: `${days}天后`, tone: "warning" };
  return { text: dateOnly ? dueAt.slice(5) : new Date(targetMs).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" }), tone: "" };
}

function addDaysDate(days) {
  const d = new Date(Date.now() + days * 86400_000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function renderMarkdown(text) {
  if (!text || !text.trim()) return '<span style="color:var(--fg-dim)">暂无描述</span>';
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let html = "";
  let inCode = false;
  let codeLines = [];
  let inList = false;

  const formatInline = (s) => {
    let out = esc(s);
    out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return out;
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (inList) { html += "</ul>"; inList = false; }
      if (!inCode) {
        inCode = true;
        codeLines = [];
      } else {
        html += `<pre><code>${esc(codeLines.join("\n"))}</code></pre>`;
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      if (inList) { html += "</ul>"; inList = false; }
      continue;
    }
    const hMatch = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      if (inList) { html += "</ul>"; inList = false; }
      const lvl = hMatch[1].length;
      html += `<h${lvl}>${formatInline(hMatch[2])}</h${lvl}>`;
      continue;
    }
    const liMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (liMatch) {
      if (!inList) { html += "<ul>"; inList = true; }
      html += `<li>${formatInline(liMatch[1])}</li>`;
      continue;
    }
    if (inList) { html += "</ul>"; inList = false; }
    html += `<p>${formatInline(line)}</p>`;
  }
  if (inList) html += "</ul>";
  if (inCode) html += `<pre><code>${esc(codeLines.join("\n"))}</code></pre>`;
  return html;
}

function statusRingSvg(status, size = 15) {
  const color = STATUS_META[status]?.color ?? "var(--fg-muted)";
  if (status === "done") {
    return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" fill="${color}"/><path d="M5 8.2l2 2 4-4.2" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  if (status === "in_progress") {
    return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="${color}" stroke-width="1.6"/><path d="M8 2a6 6 0 0 1 6 6H8V2z" fill="${color}"/></svg>`;
  }
  if (status === "in_review") {
    return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="${color}" stroke-width="1.6"/><circle cx="8" cy="8" r="3" fill="${color}"/></svg>`;
  }
  return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6" stroke="${color}" stroke-width="1.6" stroke-dasharray="2.6 2"/></svg>`;
}

// ============================================================================
// API & WebSocket Client
// ============================================================================

async function apiPing(password) {
  const res = await fetch(`${BASE_PATH}/api/ping`, {
    headers: { Authorization: `Bearer ${password}` },
  });
  if (res.status === 401) throw new Error("密码错误");
  if (!res.ok) throw new Error(`连接失败 (${res.status})`);
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || "认证失败");
  return json;
}

async function rpcCall(method, input = {}) {
  const res = await fetch(`${BASE_PATH}/api/rpc/${encodeURIComponent(method)}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.password}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  });
  if (res.status === 401) {
    handleLogout("认证已失效，请重新输入密码");
    throw new Error("Unauthorized");
  }
  const json = await res.json();
  if (!res.ok || !json.ok) {
    throw new Error(json.error || `RPC ${method} failed (${res.status})`);
  }
  return json.data;
}

function applyTrackerDelta(prev, delta) {
  let goals = prev.goals;
  if (delta.upsertedGoals || delta.removedGoalIds || delta.goalOrder) {
    const map = new Map(prev.goals.map((g) => [g.id, g]));
    if (delta.removedGoalIds) {
      for (const id of delta.removedGoalIds) map.delete(id);
    }
    if (delta.upsertedGoals) {
      for (const g of delta.upsertedGoals) map.set(g.id, g);
    }
    if (delta.goalOrder) {
      const ordered = [];
      for (const id of delta.goalOrder) {
        const item = map.get(id);
        if (item) {
          ordered.push(item);
          map.delete(id);
        }
      }
      for (const rest of map.values()) ordered.push(rest);
      goals = ordered;
    } else {
      goals = Array.from(map.values());
    }
  }

  let liveSessions = prev.liveSessions;
  if (delta.upsertedSessions || delta.removedSessionKeys) {
    const nextSessions = { ...prev.liveSessions };
    if (delta.removedSessionKeys) {
      for (const key of delta.removedSessionKeys) delete nextSessions[key];
    }
    if (delta.upsertedSessions) {
      Object.assign(nextSessions, delta.upsertedSessions);
    }
    liveSessions = nextSessions;
  }

  return {
    selfHostId: delta.selfHostId ?? prev.selfHostId,
    selfHostLabel: delta.selfHostLabel ?? prev.selfHostLabel,
    hosts: delta.hosts ?? prev.hosts,
    goals,
    liveSessions,
    error: delta.error !== undefined ? delta.error : prev.error,
  };
}

function clearWsTimers() {
  if (wsPingTimer) { clearInterval(wsPingTimer); wsPingTimer = null; }
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
}

function disconnectWs() {
  clearWsTimers();
  if (ws) {
    const old = ws;
    ws = null;
    try { old.close(1000, "client close"); } catch { /* ignore */ }
  }
  state.wsStatus = "disconnected";
}

function connectWs() {
  if (!state.authed || !state.password) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  clearWsTimers();
  state.wsStatus = "connecting";
  render();

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${location.host}${BASE_PATH}/ws/client`);
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    socket.send(JSON.stringify({ type: "client.auth", password: state.password }));
    wsPingTimer = setInterval(() => {
      if (ws === socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      }
    }, 45_000);
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }

    if (msg.type === "client.auth_error") {
      disconnectWs();
      handleLogout(msg.error || "密码无效");
      return;
    }
    if (msg.type === "client.auth_ok") {
      state.hubId = msg.hubId || state.hubId;
      state.wsStatus = "connected";
      wsReconnectAttempt = 0;
      render();
      return;
    }
    if (msg.type === "client.snapshot") {
      state.snapshot = msg.snapshot;
      state.revision = msg.revision ?? 0;
      state.wsStatus = "connected";
      render();
      return;
    }
    if (msg.type === "client.delta" && state.snapshot) {
      state.snapshot = applyTrackerDelta(state.snapshot, msg.delta);
      state.revision = msg.delta.revision ?? state.revision + 1;
      render();
    }
  };

  socket.onerror = () => {
    // onclose will handle reconnect
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    clearWsTimers();
    state.wsStatus = "disconnected";
    render();
    if (state.authed && !document.hidden) {
      const delay = Math.min(30_000, 1000 * Math.pow(2, wsReconnectAttempt));
      wsReconnectAttempt += 1;
      wsReconnectTimer = setTimeout(connectWs, delay);
    }
  };
}

document.addEventListener("visibilitychange", () => {
  if (!state.authed) return;
  if (document.hidden) {
    if (hiddenCloseTimer) clearTimeout(hiddenCloseTimer);
    hiddenCloseTimer = setTimeout(() => {
      if (document.hidden) disconnectWs();
    }, 60_000);
  } else {
    if (hiddenCloseTimer) { clearTimeout(hiddenCloseTimer); hiddenCloseTimer = null; }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      wsReconnectAttempt = 0;
      connectWs();
    }
  }
});

async function handleLogin(password, remember) {
  state.authLoading = true;
  state.authError = "";
  render();
  try {
    const ping = await apiPing(password);
    state.password = password;
    state.remember = remember;
    state.hubId = ping.hubId || "issue-hub";
    state.authed = true;
    savePassword(password, remember);
    const snap = await rpcCall("getSnapshot", {});
    state.snapshot = snap;
    connectWs();
  } catch (err) {
    state.authed = false;
    state.authError = err instanceof Error ? err.message : String(err);
  } finally {
    state.authLoading = false;
    render();
  }
}

function handleLogout(errorMsg = "") {
  disconnectWs();
  state.authed = false;
  state.snapshot = null;
  state.selectedGoalId = null;
  state.authError = errorMsg;
  savePassword("", false);
  render();
}

// ============================================================================
// Domain Helpers (mirroring paseo-issue client logic)
// ============================================================================

function getGoals() {
  return state.snapshot?.goals ?? [];
}

function getLiveSessions() {
  return state.snapshot?.liveSessions ?? {};
}

function getHosts() {
  return state.snapshot?.hosts ?? [];
}

function sessionKey(serverId, agentId) {
  return `${serverId}:${agentId}`;
}

function hasActiveBgWork(live) {
  return Boolean(live?.backgroundWork && live.backgroundWork.length > 0);
}

function hasHealthyHeartbeat(live) {
  return Boolean(live?.nativeHeartbeats && live.nativeHeartbeats.some((h) => h.lastOutcome !== "failed" && h.lastOutcome !== "canceled"));
}

function sessionVisual(live) {
  if (!live || !live.hostOnline) {
    return { label: live && !live.hostOnline ? "主机离线" : "离线", tone: "", active: false };
  }
  if (live.attentionReason === "permission") {
    return { label: "待审批", tone: "warning", active: false };
  }
  if (live.status === "running" || live.status === "initializing") {
    return { label: "推进中", tone: "success", active: true };
  }
  if (live.computationActive || hasActiveBgWork(live)) {
    return { label: "后台任务中", tone: "success", active: true };
  }
  if (live.status === "error" || live.attentionReason === "error") {
    return { label: "异常", tone: "danger", active: false };
  }
  if (live.status === "closed") {
    return { label: "已关闭", tone: "", active: false };
  }
  if (hasHealthyHeartbeat(live)) {
    return { label: "心跳等待中", tone: "success", active: true };
  }
  return { label: "空闲", tone: "", active: false };
}

function computeProgress(goal, childrenByParent) {
  const children = (childrenByParent.get(goal.id) ?? []).filter((c) => !c.archivedAt);
  if (children.length > 0) {
    const sum = children.reduce((acc, child) => acc + computeProgress(child, childrenByParent), 0);
    return Math.round(sum / children.length);
  }
  if (goal.status === "done") return 100;
  if (typeof goal.progress === "number") return Math.round(goal.progress);
  if (goal.keyResults?.length > 0) {
    const doneCount = goal.keyResults.filter((kr) => kr.completed).length;
    return Math.round((doneCount / goal.keyResults.length) * 100);
  }
  return 0;
}

function buildInboxItems() {
  const goals = getGoals().filter((g) => !g.archivedAt);
  const liveSessions = getLiveSessions();
  const items = [];

  for (const goal of goals) {
    for (const att of goal.openAttentions ?? []) {
      items.push({
        key: `comment:${goal.id}:${att.commentId}`,
        source: "comment",
        commentId: att.commentId,
        goal,
        kind: att.kind,
        category: att.kind === "question" || att.kind === "review" ? "human" : "runtime",
        author: att.author?.label || "Agent",
        snippet: att.snippet || "",
        createdAt: att.createdAt,
      });
    }

    for (const s of goal.sessions ?? []) {
      const live = liveSessions[sessionKey(s.serverId, s.agentId)];
      if (!live) continue;
      if (live.hostOnline && live.attentionReason === "permission") {
        items.push({
          key: `perm:${goal.id}:${live.key}`,
          source: "live",
          goal,
          kind: "permission",
          category: "runtime",
          author: live.hostLabel || s.hostLabel || s.serverId,
          snippet: live.pendingPermissionTitle || `会话「${live.title || s.title || s.agentId}」等待审批权限`,
          createdAt: live.attentionTimestamp || live.lastActivityAt || goal.updatedAt,
          serverId: s.serverId,
          agentId: s.agentId,
          requestId: live.pendingPermissionId,
        });
      } else if (live.hostOnline && (live.status === "error" || live.attentionReason === "error")) {
        const dismissedAt = goal.recovery?.dismissedErrors?.[live.key];
        const errAt = live.attentionTimestamp || live.lastActivityAt || "";
        if (!dismissedAt || (errAt && errAt > dismissedAt)) {
          items.push({
            key: `err:${goal.id}:${live.key}`,
            source: "live",
            goal,
            kind: "session_error",
            category: "runtime",
            author: live.hostLabel || s.hostLabel || s.serverId,
            snippet: live.lastError || `会话「${live.title || s.title || s.agentId}」异常报错`,
            createdAt: errAt || goal.updatedAt,
            serverId: s.serverId,
            agentId: s.agentId,
          });
        }
      }
    }

    if (goal.recovery?.pendingCheck && goal.status !== "done") {
      const pc = goal.recovery.pendingCheck;
      items.push({
        key: `pc:${goal.id}:${pc.at}`,
        source: "live",
        goal,
        kind: pc.reason === "awaiting_review" ? "review" : "session_stopped",
        category: pc.reason === "awaiting_review" ? "human" : "runtime",
        author: pc.sessionTitle || "Tracker",
        snippet: pc.summary || pc.reason,
        createdAt: pc.at,
        isPendingCheck: true,
      });
    }

    for (const task of goal.tasks ?? []) {
      if ((task.status === "stalled" || task.status === "failed") && !task.acknowledgedAt) {
        items.push({
          key: `task:${goal.id}:${task.id}`,
          source: "live",
          goal,
          kind: "session_error",
          category: "runtime",
          author: task.title,
          snippet: task.message || `后台任务状态：${task.status}`,
          createdAt: task.attentionAt || task.updatedAt,
          taskId: task.id,
        });
      }
    }
  }

  const weight = { permission: 0, session_error: 1, review: 2, question: 3, session_stopped: 4 };
  items.sort((a, b) => {
    const wa = weight[a.kind] ?? 9;
    const wb = weight[b.kind] ?? 9;
    if (wa !== wb) return wa - wb;
    return (b.createdAt || "").localeCompare(a.createdAt || "");
  });
  return items;
}

function attentionLabel(kind) {
  switch (kind) {
    case "permission": return { text: "待审批", tone: "warning" };
    case "session_error": return { text: "异常", tone: "danger" };
    case "review": return { text: "待验收", tone: "success" };
    case "question": return { text: "@我 待回复", tone: "accent" };
    case "session_stopped": return { text: "会话已停", tone: "warning" };
    default: return { text: kind, tone: "" };
  }
}

function getGoalPrimarySession(goal) {
  const liveSessions = getLiveSessions();
  let best = null;
  let bestScore = -1;
  for (const s of goal.sessions ?? []) {
    const live = liveSessions[sessionKey(s.serverId, s.agentId)];
    const vis = sessionVisual(live);
    const score =
      live?.attentionReason === "permission" ? 5 :
      vis.tone === "danger" ? 4 :
      vis.active ? 3 :
      live?.hostOnline ? 2 : 1;
    if (score > bestScore) {
      bestScore = score;
      best = { bound: s, live, visual: vis };
    }
  }
  return best;
}

function parseQuickInput(raw) {
  const labels = [];
  let priority = 0;
  const parts = raw.trim().split(/\s+/);
  const titleParts = [];
  for (const token of parts) {
    if (token.startsWith("#") && token.length > 1) {
      labels.push(token.slice(1));
    } else if (token === "!紧急" || token === "!p1") {
      priority = 1;
    } else if (token === "!高" || token === "!p2") {
      priority = 2;
    } else if (token === "!中" || token === "!p3") {
      priority = 3;
    } else if (token === "!低" || token === "!p4") {
      priority = 4;
    } else {
      titleParts.push(token);
    }
  }
  return { title: titleParts.join(" ").trim(), labels, priority };
}

// ============================================================================
// Actions
// ============================================================================

async function runAction(fn, successMsg) {
  state.busyAction = true;
  try {
    const result = await fn();
    if (result && typeof result === "object" && Array.isArray(result.goals)) {
      state.snapshot = result;
    } else if (result && typeof result === "object" && result.snapshot && Array.isArray(result.snapshot.goals)) {
      state.snapshot = result.snapshot;
    }
    if (successMsg) showToast(successMsg, "success");
    render();
    return result;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), "error");
    return null;
  } finally {
    state.busyAction = false;
  }
}

async function selectGoal(goalId) {
  state.selectedGoalId = goalId;
  state.editingDescription = false;
  render();
  if (goalId) {
    await loadTimeline(goalId);
  }
}

async function loadTimeline(goalId) {
  state.timelineGoalId = goalId;
  state.timelineLoading = true;
  render();
  try {
    const out = await rpcCall("listGoalTimeline", { goalId, limit: 200, kind: "all" });
    if (state.timelineGoalId === goalId) {
      state.timelineEntries = out.entries ?? [];
    }
  } catch (err) {
    showToast(`加载时间线失败：${err instanceof Error ? err.message : String(err)}`, "error");
  } finally {
    if (state.timelineGoalId === goalId) {
      state.timelineLoading = false;
      render();
    }
  }
}

async function cycleGoalStatus(goal) {
  const idx = STATUS_CYCLE.indexOf(goal.status);
  const next = STATUS_CYCLE[(idx + 1) % STATUS_CYCLE.length];
  await runAction(() => rpcCall("patchGoal", { id: goal.id, status: next }));
  if (state.selectedGoalId === goal.id) void loadTimeline(goal.id);
}

async function quickCreateGoal(raw) {
  const { title, labels, priority } = parseQuickInput(raw);
  if (!title) return;
  const snap = await runAction(
    () => rpcCall("saveGoal", { title, labels, priority, status: "todo" }),
    `已创建「${title}」`,
  );
  if (snap?.goals?.length) {
    const created = snap.goals[snap.goals.length - 1];
    if (created) void selectGoal(created.id);
  }
}

// ============================================================================
// Rendering
// ============================================================================

function renderLogin() {
  return `
    <div class="login-page">
      <form class="login-card" id="login-form">
        <div class="login-brand">
          <span class="brand-mark">P</span>
          <h1 class="login-title">Paseo Issue Hub</h1>
        </div>
        <p class="login-subtitle">输入中心服务访问密码，实时查看与管理跨主机 Issue 和执行状态。</p>
        ${state.authError ? `<div class="error-banner">${esc(state.authError)}</div>` : ""}
        <div class="field">
          <label for="login-password">访问密码</label>
          <input
            id="login-password"
            class="input"
            type="password"
            autocomplete="current-password"
            placeholder="PASEO_ISSUE_HUB_PASSWORD"
            value="${esc(state.password)}"
            required
          />
        </div>
        <label class="checkbox-row">
          <input type="checkbox" id="login-remember" ${state.remember ? "checked" : ""} />
          <span>在本浏览器记住密码</span>
        </label>
        <button class="btn btn-primary btn-lg" type="submit" ${state.authLoading ? "disabled" : ""}>
          ${state.authLoading ? "正在连接..." : "登录"}
        </button>
      </form>
    </div>
  `;
}

function renderTopbar(inboxCount) {
  const hosts = getHosts();
  const onlineHosts = hosts.filter((h) => h.status === "online").length;
  const connDot = state.wsStatus === "connected" ? "online" : state.wsStatus === "connecting" ? "connecting" : "offline";
  const connText = state.wsStatus === "connected" ? "实时已连" : state.wsStatus === "connecting" ? "连接中..." : "已断开";

  return `
    <header class="topbar">
      <div class="topbar-left">
        <div class="topbar-title">
          <span class="brand-mark" style="width:24px;height:24px;font-size:12px;border-radius:6px">P</span>
          <span>Issues</span>
        </div>
        <div class="segmented" role="tablist">
          <button type="button" class="${state.view === "issues" ? "active" : ""}" data-action="set-view" data-value="issues">
            Issue 列表
          </button>
          <button type="button" class="${state.view === "inbox" ? "active" : ""}" data-action="set-view" data-value="inbox">
            Inbox
            ${inboxCount > 0 ? `<span class="badge-count">${inboxCount}</span>` : ""}
          </button>
        </div>
      </div>

      <div class="topbar-right">
        <button type="button" class="conn-pill" data-action="open-hosts" title="查看已连接的 Paseo 主机">
          <span class="dot ${connDot}"></span>
          <span>${connText}</span>
          <span style="color:var(--fg-dim)">·</span>
          <span>${onlineHosts}/${hosts.length} 主机</span>
        </button>
        <button type="button" class="btn btn-primary" data-action="open-create">+ 新建 Issue</button>
        <button type="button" class="btn btn-ghost" data-action="toggle-theme" title="切换明暗主题">
          ${state.theme === "dark" ? "浅色" : "深色"}
        </button>
        <button type="button" class="btn btn-ghost" data-action="logout" title="退出登录">退出</button>
      </div>
    </header>
  `;
}

function renderFiltersBar() {
  const goals = getGoals();
  const allLabels = Array.from(new Set(goals.flatMap((g) => g.labels ?? []))).sort();
  const hosts = getHosts();

  if (state.view === "inbox") {
    return `
      <div class="subbar">
        <div class="segmented">
          <button type="button" class="${state.inboxFilter === "all" ? "active" : ""}" data-action="set-inbox-filter" data-value="all">全部</button>
          <button type="button" class="${state.inboxFilter === "human" ? "active" : ""}" data-action="set-inbox-filter" data-value="human">人工决策</button>
          <button type="button" class="${state.inboxFilter === "runtime" ? "active" : ""}" data-action="set-inbox-filter" data-value="runtime">运行异常</button>
        </div>
        <button type="button" class="btn btn-sm" data-action="refresh-sessions" style="margin-left:auto">刷新状态</button>
      </div>
    `;
  }

  return `
    <div class="subbar">
      <div class="segmented">
        <button type="button" class="${state.scope === "active" ? "active" : ""}" data-action="set-scope" data-value="active">活跃</button>
        <button type="button" class="${state.scope === "all" ? "active" : ""}" data-action="set-scope" data-value="all">全部</button>
        <button type="button" class="${state.scope === "archived" ? "active" : ""}" data-action="set-scope" data-value="archived">已归档</button>
      </div>

      <input
        id="search-input"
        class="input search-input"
        type="search"
        placeholder="搜索 G-编号、标题、标签..."
        value="${esc(state.search)}"
      />

      <select id="filter-host" class="select filter-select">
        <option value="">全部主机</option>
        ${hosts.map((h) => `<option value="${esc(h.serverId)}" ${state.filterHost === h.serverId ? "selected" : ""}>${esc(h.label)} (${h.status === "online" ? "在线" : "离线"})</option>`).join("")}
      </select>

      <select id="filter-label" class="select filter-select">
        <option value="">全部标签</option>
        ${allLabels.map((l) => `<option value="${esc(l)}" ${state.filterLabel === l ? "selected" : ""}>#${esc(l)}</option>`).join("")}
      </select>

      <select id="filter-priority" class="select filter-select">
        <option value="">全部优先级</option>
        <option value="1" ${state.filterPriority === "1" ? "selected" : ""}>紧急</option>
        <option value="2" ${state.filterPriority === "2" ? "selected" : ""}>高</option>
        <option value="3" ${state.filterPriority === "3" ? "selected" : ""}>中</option>
        <option value="4" ${state.filterPriority === "4" ? "selected" : ""}>低</option>
      </select>

      <button type="button" class="btn btn-sm ${state.onlyAttention ? "btn-warning" : ""}" data-action="toggle-only-attention">
        仅看需关注
      </button>

      <button type="button" class="btn btn-sm" data-action="refresh-sessions" style="margin-left:auto">刷新</button>
    </div>
    <form class="quick-create-bar" id="quick-create-form">
      <input
        id="quick-create-input"
        class="input"
        type="text"
        placeholder="快速新建 Issue（回车提交，支持 #标签 和 !紧急 / !高 / !中 / !低）..."
      />
      <button type="submit" class="btn btn-sm">快速添加</button>
    </form>
  `;
}

function renderIssuesList(inboxItems) {
  const allGoals = getGoals();
  const attentionGoalIds = new Set(inboxItems.map((i) => i.goal.id));
  const query = state.search.trim().toLowerCase();

  const matchesGoal = (g) => {
    if (state.scope === "active" && g.archivedAt) return false;
    if (state.scope === "archived" && !g.archivedAt) return false;
    if (state.filterHost && !(g.sessions ?? []).some((s) => s.serverId === state.filterHost)) return false;
    if (state.filterLabel && !(g.labels ?? []).includes(state.filterLabel)) return false;
    if (state.filterPriority && String(g.priority ?? 0) !== state.filterPriority) return false;
    if (state.onlyAttention && !attentionGoalIds.has(g.id)) return false;
    if (query) {
      const hay = `${g.identifier} ${g.title} ${g.description} ${(g.labels ?? []).join(" ")}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  };

  const filtered = allGoals.filter(matchesGoal);
  const filteredSet = new Set(filtered.map((g) => g.id));

  const childrenByParent = new Map();
  for (const g of allGoals) {
    if (!g.parentId) continue;
    const arr = childrenByParent.get(g.parentId) ?? [];
    arr.push(g);
    childrenByParent.set(g.parentId, arr);
  }

  if (filtered.length === 0) {
    return `<div class="empty-state">没有匹配的 Issue。可在上方快速新建，或清除筛选条件。</div>`;
  }

  const sortGoals = (arr) =>
    [...arr].sort((a, b) => {
      const pa = a.priority === 0 ? 99 : a.priority;
      const pb = b.priority === 0 ? 99 : b.priority;
      if (pa !== pb) return pa - pb;
      return (b.updatedAt || "").localeCompare(a.updatedAt || "");
    });

  let html = "";
  for (const status of STATUS_ORDER) {
    const groupGoals = filtered.filter((g) => g.status === status);
    if (groupGoals.length === 0) continue;

    // Top-level items within this group: either no parent, or parent is not in this same group
    const groupSet = new Set(groupGoals.map((g) => g.id));
    const roots = sortGoals(groupGoals.filter((g) => !g.parentId || !groupSet.has(g.parentId)));
    const collapsed = state.collapsedGroups.has(status);

    html += `
      <div class="group-header" data-action="toggle-group" data-value="${status}">
        <span>${collapsed ? "▸" : "▾"}</span>
        ${statusRingSvg(status, 14)}
        <span>${STATUS_META[status].label}</span>
        <span class="group-count">${groupGoals.length}</span>
      </div>
    `;

    if (collapsed) continue;

    const renderTree = (goal, depth) => {
      const kids = sortGoals((childrenByParent.get(goal.id) ?? []).filter((c) => groupSet.has(c.id) && filteredSet.has(c.id)));
      const hasKids = kids.length > 0;
      const isCollapsed = state.collapsedParents.has(goal.id);
      const prog = computeProgress(goal, childrenByParent);
      const prio = PRIORITY_META[goal.priority ?? 0] ?? PRIORITY_META[0];
      const primarySession = getGoalPrimarySession(goal);
      const due = formatDueBadge(goal.dueAt);
      const hasAtt = attentionGoalIds.has(goal.id);
      const activeTasks = (goal.tasks ?? []).filter((t) => t.status === "running" || t.status === "stalled");

      html += `
        <div class="issue-row ${state.selectedGoalId === goal.id ? "selected" : ""}" data-action="select-goal" data-id="${esc(goal.id)}">
          <span class="tree-indent" style="width:${depth * 18}px"></span>
          ${
            hasKids
              ? `<button type="button" class="chevron-btn" data-action="toggle-parent" data-id="${esc(goal.id)}">${isCollapsed ? "▸" : "▾"}</button>`
              : `<span class="chevron-spacer"></span>`
          }
          <button type="button" class="status-ring-btn" data-action="cycle-status" data-id="${esc(goal.id)}" title="点击切换状态">
            ${statusRingSvg(goal.status, 15)}
          </button>
          <span class="priority-badge ${prio.cls}" title="优先级：${prio.label}">${prio.short}</span>
          <span class="issue-id mono">${esc(goal.identifier || goal.id.slice(0, 6))}</span>
          <div class="issue-title-wrap">
            <span class="issue-title ${goal.status === "done" ? "done" : ""}">${esc(goal.title)}</span>
          </div>
          <div class="issue-meta">
            ${hasAtt ? `<span class="pill danger">需关注</span>` : ""}
            ${activeTasks.length > 0 ? `<span class="pill ${activeTasks.some((t) => t.status === "stalled") ? "warning" : "success"}">后台任务 ${activeTasks.length}</span>` : ""}
            ${primarySession ? `<span class="pill ${primarySession.visual.tone}">${esc(primarySession.visual.label)}</span>` : ""}
            ${(goal.labels ?? []).slice(0, 2).map((l) => `<span class="pill accent">#${esc(l)}</span>`).join("")}
            ${
              prog > 0
                ? `<span class="progress-mini"><span class="progress-bar"><span class="progress-fill ${prog >= 100 ? "done" : ""}" style="width:${prog}%"></span></span>${prog}%</span>`
                : ""
            }
            ${due ? `<span class="pill ${due.tone}">${esc(due.text)}</span>` : ""}
          </div>
        </div>
      `;

      if (hasKids && !isCollapsed) {
        for (const kid of kids) renderTree(kid, depth + 1);
      }
    };

    for (const root of roots) renderTree(root, 0);
  }

  return html;
}

function renderInboxList(inboxItems) {
  const filtered = inboxItems.filter((item) => state.inboxFilter === "all" || item.category === state.inboxFilter);
  if (filtered.length === 0) {
    return `<div class="empty-state">Inbox 已清空，当前没有需要人工处理的事项。</div>`;
  }

  return filtered
    .map((item) => {
      const badge = attentionLabel(item.kind);
      return `
        <div class="inbox-item ${state.selectedGoalId === item.goal.id ? "selected" : ""}" data-action="select-goal" data-id="${esc(item.goal.id)}">
          <div class="inbox-item-top">
            <span class="pill ${badge.tone}">${esc(badge.text)}</span>
            <span class="mono" style="font-size:11.5px;color:var(--fg-dim)">${esc(item.goal.identifier || item.goal.id.slice(0, 6))}</span>
            <span style="font-size:11.5px;color:var(--fg-dim);margin-left:auto">${esc(formatRelativeTime(item.createdAt))}</span>
          </div>
          <div class="inbox-item-title">${esc(item.goal.title)}</div>
          <div class="inbox-item-snippet">${esc(item.snippet)}</div>
          <div class="inbox-item-actions">
            ${
              item.kind === "permission" && item.serverId && item.agentId
                ? `<button type="button" class="btn btn-sm btn-warning" data-action="approve-permission" data-server-id="${esc(item.serverId)}" data-agent-id="${esc(item.agentId)}" data-request-id="${esc(item.requestId || "")}">批准权限</button>`
                : ""
            }
            ${
              item.source === "comment" && item.commentId
                ? `<button type="button" class="btn btn-sm btn-success" data-action="resolve-attention" data-goal-id="${esc(item.goal.id)}" data-entry-id="${esc(item.commentId)}">标记已处理</button>`
                : ""
            }
            ${
              item.isPendingCheck
                ? `<button type="button" class="btn btn-sm" data-action="clear-pending-check" data-goal-id="${esc(item.goal.id)}">忽略提醒</button>`
                : ""
            }
            ${
              item.taskId
                ? `<button type="button" class="btn btn-sm" data-action="dismiss-task" data-goal-id="${esc(item.goal.id)}" data-task-id="${esc(item.taskId)}">已知晓</button>`
                : ""
            }
          </div>
        </div>
      `;
    })
    .join("");
}

function renderActivityText(entry) {
  const ev = entry.event;
  if (!ev) return "更新了 Issue";
  switch (ev.type) {
    case "created": return `创建了 Issue (${ev.origin})`;
    case "status_changed": return `状态：${STATUS_META[ev.from]?.label ?? ev.from} → ${STATUS_META[ev.to]?.label ?? ev.to}`;
    case "priority_changed": return `优先级：${PRIORITY_META[ev.from]?.label ?? ev.from} → ${PRIORITY_META[ev.to]?.label ?? ev.to}`;
    case "due_changed": return `截止时间：${ev.from || "无"} → ${ev.to || "无"}`;
    case "labels_changed": {
      const parts = [];
      if (ev.added?.length) parts.push(`+${ev.added.map((l) => `#${l}`).join(" ")}`);
      if (ev.removed?.length) parts.push(`-${ev.removed.map((l) => `#${l}`).join(" ")}`);
      return `标签变更：${parts.join(" / ")}`;
    }
    case "parent_changed": return `父 Issue：${ev.fromLabel || "无"} → ${ev.toLabel || "无"}`;
    case "kr_changed": return `KR 变更：${ev.summary}`;
    case "session_bound": return `绑定会话：${ev.sessionTitle || ev.agentId}`;
    case "session_unbound": return `解绑会话：${ev.sessionTitle || ev.agentId}`;
    case "recovery_event": return `自动恢复 (${ev.reason})：${ev.summary}`;
    case "computation_event": return `后台任务「${ev.taskTitle}」→ ${ev.status}${ev.progress != null ? ` (${ev.progress}%)` : ""}`;
    case "archived": return ev.archived ? "已归档" : "取消归档";
    default: return ev.type;
  }
}

function renderDetailPane() {
  const goals = getGoals();
  const goal = goals.find((g) => g.id === state.selectedGoalId);
  if (!goal) {
    return `
      <aside class="detail-pane mobile-hidden">
        <div class="detail-empty">
          <div style="font-size:28px;opacity:0.45">◎</div>
          <div>点击左侧任意 Issue 查看详情、会话状态与时间线</div>
        </div>
      </aside>
    `;
  }

  const liveSessions = getLiveSessions();
  const children = goals.filter((g) => g.parentId === goal.id);
  const parentCandidates = goals.filter((g) => g.id !== goal.id && !g.archivedAt);
  const boundKeys = new Set((goal.sessions ?? []).map((s) => sessionKey(s.serverId, s.agentId)));
  const bindableLive = Object.values(liveSessions).filter((s) => s.hostOnline && s.status !== "closed" && !boundKeys.has(s.key));

  const timelineEntries = state.timelineGoalId === goal.id
    ? state.timelineEntries.filter((e) => state.timelineFilter === "all" || e.kind === state.timelineFilter)
    : [];

  return `
    <aside class="detail-pane">
      <div class="detail-header">
        <button type="button" class="btn btn-sm btn-ghost" data-action="close-detail">← 返回</button>
        <span class="mono" style="color:var(--fg-muted);font-weight:600">${esc(goal.identifier || goal.id)}</span>
        <span class="pill">${STATUS_META[goal.status]?.label ?? goal.status}</span>
        ${goal.archivedAt ? `<span class="pill warning">已归档</span>` : ""}
        <div style="margin-left:auto;display:flex;gap:6px">
          <button type="button" class="btn btn-sm" data-action="toggle-archive" data-id="${esc(goal.id)}" data-archived="${goal.archivedAt ? "false" : "true"}">
            ${goal.archivedAt ? "取消归档" : "归档"}
          </button>
          <button type="button" class="btn btn-sm btn-danger" data-action="delete-goal" data-id="${esc(goal.id)}">删除</button>
        </div>
      </div>

      <div class="detail-body">
        <input
          id="detail-title-input"
          class="detail-title-input"
          type="text"
          value="${esc(goal.title)}"
          data-goal-id="${esc(goal.id)}"
        />

        <!-- Properties Grid -->
        <div class="props-grid">
          <div class="prop-item">
            <span class="prop-label">状态</span>
            <select class="select" data-prop="status" data-goal-id="${esc(goal.id)}">
              ${STATUS_CYCLE.map((st) => `<option value="${st}" ${goal.status === st ? "selected" : ""}>${STATUS_META[st].label}</option>`).join("")}
            </select>
          </div>
          <div class="prop-item">
            <span class="prop-label">优先级</span>
            <select class="select" data-prop="priority" data-goal-id="${esc(goal.id)}">
              ${[0, 1, 2, 3, 4].map((p) => `<option value="${p}" ${(goal.priority ?? 0) === p ? "selected" : ""}>${PRIORITY_META[p].label}</option>`).join("")}
            </select>
          </div>
          <div class="prop-item">
            <span class="prop-label">进度 (${goal.progress ?? 0}%)</span>
            <input
              type="range"
              min="0"
              max="100"
              step="5"
              value="${goal.progress ?? (goal.status === "done" ? 100 : 0)}"
              data-prop="progress"
              data-goal-id="${esc(goal.id)}"
            />
          </div>
          <div class="prop-item">
            <span class="prop-label">截止时间</span>
            <input
              class="input"
              type="date"
              value="${esc(goal.dueAt ? goal.dueAt.slice(0, 10) : "")}"
              data-prop="dueAt"
              data-goal-id="${esc(goal.id)}"
            />
          </div>
          <div class="prop-item">
            <span class="prop-label">父 Issue</span>
            <select class="select" data-prop="parentId" data-goal-id="${esc(goal.id)}">
              <option value="">无（顶层）</option>
              ${parentCandidates.map((p) => `<option value="${esc(p.id)}" ${goal.parentId === p.id ? "selected" : ""}>${esc(p.identifier || p.id.slice(0, 6))} ${esc(p.title)}</option>`).join("")}
            </select>
          </div>
          <div class="prop-item">
            <span class="prop-label">中断恢复策略</span>
            <select class="select" data-prop="recoveryMode" data-goal-id="${esc(goal.id)}">
              ${Object.entries(RECOVERY_META).map(([k, label]) => `<option value="${k}" ${(goal.recovery?.mode ?? "retry_errors") === k ? "selected" : ""}>${label}</option>`).join("")}
            </select>
          </div>
        </div>

        <!-- Due quick presets & Labels -->
        <div class="section">
          <div class="section-header">
            <span class="section-title">标签</span>
            <div style="display:flex;gap:4px">
              <button type="button" class="btn btn-sm btn-ghost" data-action="set-due-preset" data-goal-id="${esc(goal.id)}" data-days="0">今天截止</button>
              <button type="button" class="btn btn-sm btn-ghost" data-action="set-due-preset" data-goal-id="${esc(goal.id)}" data-days="1">明天</button>
              <button type="button" class="btn btn-sm btn-ghost" data-action="set-due-preset" data-goal-id="${esc(goal.id)}" data-days="7">+7天</button>
              ${goal.dueAt ? `<button type="button" class="btn btn-sm btn-ghost" data-action="clear-due" data-goal-id="${esc(goal.id)}">清除截止</button>` : ""}
            </div>
          </div>
          <div class="labels-wrap">
            ${(goal.labels ?? []).map((l) => `<span class="label-tag">#${esc(l)}<button type="button" data-action="remove-label" data-goal-id="${esc(goal.id)}" data-label="${esc(l)}" title="移除">×</button></span>`).join("")}
            <form id="add-label-form" data-goal-id="${esc(goal.id)}" style="display:inline-flex;gap:4px">
              <input id="add-label-input" class="input" style="width:120px;height:24px;font-size:12px;padding:0 8px" placeholder="+ 添加标签" />
            </form>
          </div>
        </div>

        <!-- Description -->
        <div class="section">
          <div class="section-header">
            <span class="section-title">描述</span>
            <button type="button" class="btn btn-sm btn-ghost" data-action="toggle-edit-desc">
              ${state.editingDescription ? "取消" : "编辑"}
            </button>
          </div>
          ${
            state.editingDescription
              ? `
                <form id="edit-desc-form" data-goal-id="${esc(goal.id)}" class="card">
                  <textarea id="edit-desc-textarea" class="textarea" rows="6">${esc(goal.description || "")}</textarea>
                  <div style="display:flex;justify-content:flex-end;gap:6px;margin-top:8px">
                    <button type="button" class="btn btn-sm" data-action="toggle-edit-desc">取消</button>
                    <button type="submit" class="btn btn-sm btn-primary">保存描述</button>
                  </div>
                </form>
              `
              : `<div class="card md-content" data-action="toggle-edit-desc" style="cursor:pointer" title="点击编辑描述">${renderMarkdown(goal.description)}</div>`
          }
        </div>

        <!-- Sub-issues -->
        <div class="section">
          <div class="section-header">
            <span class="section-title">子 Issue (${children.length})</span>
          </div>
          <div class="card" style="padding:0">
            ${
              children.length > 0
                ? children.map((c) => `
                    <div class="issue-row" data-action="select-goal" data-id="${esc(c.id)}">
                      ${statusRingSvg(c.status, 14)}
                      <span class="issue-id mono">${esc(c.identifier || c.id.slice(0, 6))}</span>
                      <span class="issue-title ${c.status === "done" ? "done" : ""}">${esc(c.title)}</span>
                    </div>
                  `).join("")
                : `<div style="padding:10px 12px;color:var(--fg-dim);font-size:12.5px">暂无子 Issue</div>`
            }
            <form id="add-subissue-form" data-parent-id="${esc(goal.id)}" style="display:flex;gap:6px;padding:8px 10px;border-top:1px solid var(--border)">
              <input id="add-subissue-input" class="input" style="height:28px;font-size:12.5px" placeholder="+ 快速添加子 Issue..." />
              <button type="submit" class="btn btn-sm">添加</button>
            </form>
          </div>
        </div>

        <!-- Key Results -->
        <div class="section">
          <div class="section-header">
            <span class="section-title">关键结果 KR (${(goal.keyResults ?? []).length})</span>
          </div>
          <div class="card" style="padding:0">
            ${
              (goal.keyResults ?? []).length > 0
                ? (goal.keyResults ?? []).map((kr) => `
                    <div class="kr-row">
                      <input type="checkbox" ${kr.completed ? "checked" : ""} data-action="toggle-kr" data-goal-id="${esc(goal.id)}" data-kr-id="${esc(kr.id)}" />
                      <span class="kr-title ${kr.completed ? "done" : ""}">${esc(kr.title)}</span>
                      ${
                        kr.kind === "metric"
                          ? `<span class="mono" style="font-size:12px;color:var(--fg-muted)">${kr.currentValue} / ${kr.targetValue} ${esc(kr.unit || "")}</span>`
                          : ""
                      }
                      <button type="button" class="btn btn-sm btn-ghost" data-action="delete-kr" data-goal-id="${esc(goal.id)}" data-kr-id="${esc(kr.id)}" title="删除 KR">×</button>
                    </div>
                  `).join("")
                : `<div style="padding:10px 12px;color:var(--fg-dim);font-size:12.5px">暂无关键结果</div>`
            }
            <form id="add-kr-form" data-goal-id="${esc(goal.id)}" style="display:flex;gap:6px;padding:8px 10px;border-top:1px solid var(--border)">
              <input id="add-kr-input" class="input" style="height:28px;font-size:12.5px" placeholder="+ 添加关键结果..." />
              <button type="submit" class="btn btn-sm">添加</button>
            </form>
          </div>
        </div>

        <!-- Bound Sessions -->
        <div class="section">
          <div class="section-header">
            <span class="section-title">关联会话 (${(goal.sessions ?? []).length})</span>
          </div>
          ${
            (goal.sessions ?? []).length > 0
              ? (goal.sessions ?? []).map((s) => {
                  const live = liveSessions[sessionKey(s.serverId, s.agentId)];
                  const vis = sessionVisual(live);
                  const bgWork = live?.backgroundWork ?? [];
                  const hbs = live?.nativeHeartbeats ?? [];
                  return `
                    <div class="session-card">
                      <div class="session-top">
                        <span class="pill ${vis.tone}">${esc(vis.label)}</span>
                        <span class="session-title">${esc(live?.title || s.title || s.agentId)}</span>
                        <span class="pill">${esc(live?.hostLabel || s.hostLabel || s.serverId)}</span>
                        ${live?.provider || s.provider ? `<span class="pill">${esc(live?.provider || s.provider)}</span>` : ""}
                        ${s.role && s.role !== "primary" ? `<span class="pill">${esc(s.role)}</span>` : ""}
                      </div>
                      ${
                        live?.lastError
                          ? `<div class="session-sub" style="color:var(--danger)">报错：${esc(live.lastError)}</div>`
                          : live?.pendingPermissionTitle
                            ? `<div class="session-sub" style="color:var(--warning)">待审批：${esc(live.pendingPermissionTitle)}</div>`
                            : live?.lastSummary
                              ? `<div class="session-sub">${esc(live.lastSummary)}</div>`
                              : ""
                      }
                      ${
                        bgWork.length > 0 || hbs.length > 0
                          ? `
                            <div class="bg-work-list">
                              ${bgWork.map((w) => `<div class="bg-work-item"><span class="dot online"></span><span>[${esc(w.kind)}] ${esc(w.description || w.command || w.id)}</span></div>`).join("")}
                              ${hbs.map((h) => `<div class="bg-work-item"><span class="dot online"></span><span>[心跳] ${esc(h.name || h.id)} (${esc(h.lastOutcome)})</span></div>`).join("")}
                            </div>
                          `
                          : ""
                      }
                      <div class="session-actions">
                        ${
                          live?.hostOnline && live.attentionReason === "permission"
                            ? `<button type="button" class="btn btn-sm btn-warning" data-action="approve-permission" data-server-id="${esc(s.serverId)}" data-agent-id="${esc(s.agentId)}" data-request-id="${esc(live.pendingPermissionId || "")}">批准权限</button>`
                            : ""
                        }
                        ${
                          live?.hostOnline && live.status !== "closed"
                            ? `<button type="button" class="btn btn-sm" data-action="resume-session" data-goal-id="${esc(goal.id)}" data-server-id="${esc(s.serverId)}" data-agent-id="${esc(s.agentId)}">轻推 / 发送提示</button>`
                            : ""
                        }
                        <button type="button" class="btn btn-sm btn-ghost" data-action="unbind-session" data-goal-id="${esc(goal.id)}" data-server-id="${esc(s.serverId)}" data-agent-id="${esc(s.agentId)}">解绑</button>
                      </div>
                    </div>
                  `;
                }).join("")
              : `<div class="card" style="color:var(--fg-dim);font-size:12.5px">尚未绑定 Paseo 会话</div>`
          }
          ${
            bindableLive.length > 0
              ? `
                <form id="bind-session-form" data-goal-id="${esc(goal.id)}" style="display:flex;gap:6px;margin-top:8px">
                  <select id="bind-session-select" class="select" style="height:28px;font-size:12.5px">
                    <option value="">选择在线会话进行绑定...</option>
                    ${bindableLive.map((s) => `<option value="${esc(s.key)}">[${esc(s.hostLabel || s.serverId)}] ${esc(s.title || s.agentId)} (${esc(s.provider || "agent")})</option>`).join("")}
                  </select>
                  <button type="submit" class="btn btn-sm">绑定</button>
                </form>
              `
              : ""
          }
        </div>

        <!-- Background Jobs (Explicit tasks) -->
        ${
          (goal.tasks ?? []).length > 0
            ? `
              <div class="section">
                <div class="section-header">
                  <span class="section-title">后台任务 (${goal.tasks.length})</span>
                </div>
                ${goal.tasks.map((t) => {
                  const tone = t.status === "running" ? "success" : t.status === "stalled" ? "warning" : t.status === "failed" ? "danger" : "";
                  return `
                    <div class="session-card">
                      <div class="session-top">
                        <span class="pill ${tone}">${esc(t.status)}</span>
                        <span class="session-title">${esc(t.title)}</span>
                        ${t.progress != null ? `<span class="mono" style="font-size:12px;color:var(--fg-muted)">${Math.round(t.progress)}%</span>` : ""}
                        <span style="margin-left:auto;font-size:11.5px;color:var(--fg-dim)">${esc(formatRelativeTime(t.lastHeartbeatAt || t.updatedAt))}</span>
                      </div>
                      ${t.message ? `<div class="session-sub">${esc(t.message)}</div>` : ""}
                      <div class="session-actions">
                        ${(t.status === "stalled" || t.status === "failed") && !t.acknowledgedAt ? `<button type="button" class="btn btn-sm" data-action="dismiss-task" data-goal-id="${esc(goal.id)}" data-task-id="${esc(t.id)}">已知晓</button>` : ""}
                        <button type="button" class="btn btn-sm btn-ghost" data-action="remove-task" data-goal-id="${esc(goal.id)}" data-task-id="${esc(t.id)}">移除</button>
                      </div>
                    </div>
                  `;
                }).join("")}
              </div>
            `
            : ""
        }

        <!-- Timeline & Comments -->
        <div class="section">
          <div class="section-header">
            <span class="section-title">时间线与评论 (${goal.commentCount ?? 0})</span>
            <div class="segmented">
              <button type="button" class="${state.timelineFilter === "all" ? "active" : ""}" data-action="set-timeline-filter" data-value="all">全部</button>
              <button type="button" class="${state.timelineFilter === "comment" ? "active" : ""}" data-action="set-timeline-filter" data-value="comment">评论</button>
              <button type="button" class="${state.timelineFilter === "activity" ? "active" : ""}" data-action="set-timeline-filter" data-value="activity">动态</button>
            </div>
          </div>

          <div class="card" style="padding:0">
            ${
              state.timelineLoading
                ? `<div style="padding:14px;color:var(--fg-muted);font-size:12.5px">正在加载时间线...</div>`
                : timelineEntries.length === 0
                  ? `<div style="padding:14px;color:var(--fg-dim);font-size:12.5px">暂无记录</div>`
                  : timelineEntries.map((entry) => {
                      if (entry.kind === "activity") {
                        return `
                          <div class="timeline-entry timeline-activity">
                            <span><strong>${esc(entry.actor?.label || "System")}</strong> · ${esc(renderActivityText(entry))}</span>
                            <span style="flex-shrink:0">${esc(formatRelativeTime(entry.createdAt))}</span>
                          </div>
                        `;
                      }
                      const att = entry.attention;
                      const attBadge = att ? attentionLabel(att.kind) : null;
                      return `
                        <div class="timeline-entry">
                          <div class="timeline-comment-head">
                            <strong style="color:var(--fg)">${esc(entry.author?.label || "User")}</strong>
                            ${att && attBadge ? `<span class="pill ${att.status === "open" ? attBadge.tone : ""}">${esc(attBadge.text)}${att.status !== "open" ? " · 已处理" : ""}</span>` : ""}
                            <span>${esc(formatRelativeTime(entry.createdAt))}</span>
                            <div style="margin-left:auto;display:flex;gap:4px">
                              ${
                                att && att.status === "open"
                                  ? `<button type="button" class="btn btn-sm btn-success" data-action="resolve-attention" data-goal-id="${esc(goal.id)}" data-entry-id="${esc(entry.id)}">标记已处理</button>`
                                  : ""
                              }
                              <button type="button" class="btn btn-sm btn-ghost" data-action="delete-comment" data-goal-id="${esc(goal.id)}" data-entry-id="${esc(entry.id)}">删除</button>
                            </div>
                          </div>
                          <div class="md-content">${renderMarkdown(entry.body)}</div>
                        </div>
                      `;
                    }).join("")
            }
          </div>

          <form class="comment-composer" id="comment-form" data-goal-id="${esc(goal.id)}">
            <textarea id="comment-body" class="textarea" rows="3" placeholder="写下评论（支持 Markdown）..."></textarea>
            <div class="comment-composer-foot">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <select id="comment-next-status" class="select filter-select">
                  <option value="">不改状态</option>
                  ${STATUS_CYCLE.map((st) => `<option value="${st}">同时转为：${STATUS_META[st].label}</option>`).join("")}
                </select>
                <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--fg-muted)">
                  <input type="checkbox" id="comment-needs-human" />
                  <span>标记 @human</span>
                </label>
              </div>
              <button type="submit" class="btn btn-primary btn-sm">发表评论</button>
            </div>
          </form>
        </div>
      </div>
    </aside>
  `;
}

function renderCreateModal() {
  if (!state.showCreateModal) return "";
  const parents = getGoals().filter((g) => !g.archivedAt);
  return `
    <div class="modal-backdrop" data-action="close-modals">
      <form class="modal-card" id="create-goal-form" onclick="event.stopPropagation()">
        <div class="modal-header">
          <h2 class="modal-title">新建 Issue</h2>
          <button type="button" class="btn btn-sm btn-ghost" data-action="close-modals">×</button>
        </div>
        <div class="field">
          <label for="new-title">标题 *</label>
          <input id="new-title" class="input" type="text" required placeholder="输入 Issue 标题..." />
        </div>
        <div class="field">
          <label for="new-desc">描述（Markdown）</label>
          <textarea id="new-desc" class="textarea" rows="4" placeholder="目标背景、验收标准..."></textarea>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          <div class="field">
            <label for="new-status">状态</label>
            <select id="new-status" class="select">
              ${STATUS_CYCLE.map((st) => `<option value="${st}">${STATUS_META[st].label}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="new-priority">优先级</label>
            <select id="new-priority" class="select">
              ${[0, 1, 2, 3, 4].map((p) => `<option value="${p}">${PRIORITY_META[p].label}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="new-due">截止时间</label>
            <input id="new-due" class="input" type="date" />
          </div>
          <div class="field">
            <label for="new-parent">父 Issue</label>
            <select id="new-parent" class="select">
              <option value="">无（顶层）</option>
              ${parents.map((p) => `<option value="${esc(p.id)}">${esc(p.identifier || p.id.slice(0, 6))} ${esc(p.title)}</option>`).join("")}
            </select>
          </div>
        </div>
        <div class="field">
          <label for="new-labels">标签（逗号或空格分隔）</label>
          <input id="new-labels" class="input" type="text" placeholder="例如：backend, urgent" />
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px">
          <button type="button" class="btn" data-action="close-modals">取消</button>
          <button type="submit" class="btn btn-primary">创建</button>
        </div>
      </form>
    </div>
  `;
}

function renderHostsModal() {
  if (!state.showHostsModal) return "";
  const hosts = getHosts();
  const liveSessions = Object.values(getLiveSessions());
  return `
    <div class="modal-backdrop" data-action="close-modals">
      <div class="modal-card" onclick="event.stopPropagation()">
        <div class="modal-header">
          <h2 class="modal-title">已连接的 Paseo 主机 (${hosts.length})</h2>
          <button type="button" class="btn btn-sm btn-ghost" data-action="close-modals">×</button>
        </div>
        ${
          hosts.length === 0
            ? `<div class="empty-state" style="padding:24px">暂无 Paseo daemon 连接到此中心。</div>`
            : hosts.map((h) => {
                const count = liveSessions.filter((s) => s.serverId === h.serverId && s.status !== "closed").length;
                const dot = h.status === "online" ? "online" : h.status === "connecting" ? "connecting" : "offline";
                return `
                  <div class="card" style="display:flex;align-items:center;gap:10px">
                    <span class="dot ${dot}"></span>
                    <div style="flex:1;min-width:0">
                      <div style="font-weight:600">${esc(h.label)}</div>
                      <div class="mono" style="font-size:11.5px;color:var(--fg-dim)">${esc(h.serverId)}</div>
                    </div>
                    <span class="pill ${h.status === "online" ? "success" : ""}">${h.status === "online" ? "在线" : "离线"}</span>
                    <span class="pill">${count} 会话</span>
                  </div>
                `;
              }).join("")
        }
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
          <button type="button" class="btn btn-sm" data-action="refresh-sessions">立即同步</button>
          <button type="button" class="btn btn-sm btn-primary" data-action="close-modals">关闭</button>
        </div>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  // Preserve search focus & selection if active
  const activeEl = document.activeElement;
  const activeId = activeEl?.id;
  const selStart = activeEl && "selectionStart" in activeEl ? activeEl.selectionStart : null;
  const selEnd = activeEl && "selectionEnd" in activeEl ? activeEl.selectionEnd : null;

  if (!state.authed) {
    root.innerHTML = renderLogin();
    bindEvents();
    return;
  }

  const inboxItems = buildInboxItems();
  const hasDetail = Boolean(state.selectedGoalId && getGoals().some((g) => g.id === state.selectedGoalId));
  const listClass =
    state.view === "inbox"
      ? `list-pane inbox-pane ${hasDetail ? "" : "mobile-visible"}`
      : `list-pane ${hasDetail ? "with-detail" : "mobile-visible"}`;

  root.innerHTML = `
    <div class="shell">
      ${renderTopbar(inboxItems.length)}
      ${renderFiltersBar()}
      <main class="workspace">
        <section class="${listClass}">
          ${state.view === "inbox" ? renderInboxList(inboxItems) : renderIssuesList(inboxItems)}
        </section>
        ${hasDetail || state.view === "inbox" ? renderDetailPane() : ""}
      </main>
      ${renderCreateModal()}
      ${renderHostsModal()}
    </div>
  `;

  bindEvents();

  if (activeId) {
    const nextEl = document.getElementById(activeId);
    if (nextEl && typeof nextEl.focus === "function") {
      nextEl.focus();
      if (selStart != null && selEnd != null && typeof nextEl.setSelectionRange === "function") {
        try { nextEl.setSelectionRange(selStart, selEnd); } catch { /* ignore */ }
      }
    }
  }
}

// ============================================================================
// Event Binding
// ============================================================================

function bindEvents() {
  const loginForm = document.getElementById("login-form");
  if (loginForm) {
    loginForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const pw = document.getElementById("login-password")?.value ?? "";
      const rem = Boolean(document.getElementById("login-remember")?.checked);
      void handleLogin(pw, rem);
    });
    return;
  }

  const searchInput = document.getElementById("search-input");
  searchInput?.addEventListener("input", (e) => {
    state.search = e.target.value;
    render();
  });

  document.getElementById("filter-host")?.addEventListener("change", (e) => {
    state.filterHost = e.target.value;
    render();
  });
  document.getElementById("filter-label")?.addEventListener("change", (e) => {
    state.filterLabel = e.target.value;
    render();
  });
  document.getElementById("filter-priority")?.addEventListener("change", (e) => {
    state.filterPriority = e.target.value;
    render();
  });

  document.getElementById("quick-create-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("quick-create-input");
    const val = input?.value?.trim() ?? "";
    if (!val) return;
    input.value = "";
    await quickCreateGoal(val);
  });

  document.getElementById("create-goal-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("new-title")?.value?.trim() ?? "";
    if (!title) return;
    const description = document.getElementById("new-desc")?.value ?? "";
    const status = document.getElementById("new-status")?.value || "todo";
    const priority = Number(document.getElementById("new-priority")?.value || "0");
    const dueAt = document.getElementById("new-due")?.value || null;
    const parentId = document.getElementById("new-parent")?.value || null;
    const rawLabels = document.getElementById("new-labels")?.value ?? "";
    const labels = rawLabels.split(/[,\s]+/).map((s) => s.replace(/^#/, "").trim()).filter(Boolean);

    state.showCreateModal = false;
    const snap = await runAction(
      () => rpcCall("saveGoal", { title, description, status, priority, dueAt, parentId, labels }),
      `已创建「${title}」`,
    );
    if (snap?.goals?.length) {
      const created = snap.goals[snap.goals.length - 1];
      if (created) void selectGoal(created.id);
    }
  });

  const titleInput = document.getElementById("detail-title-input");
  titleInput?.addEventListener("change", async (e) => {
    const goalId = e.target.dataset.goalId;
    const nextTitle = e.target.value.trim();
    if (!goalId || !nextTitle) return;
    await runAction(() => rpcCall("patchGoal", { id: goalId, title: nextTitle }));
  });

  document.querySelectorAll("[data-prop]").forEach((el) => {
    el.addEventListener("change", async (e) => {
      const prop = e.target.dataset.prop;
      const goalId = e.target.dataset.goalId;
      if (!prop || !goalId) return;
      let val = e.target.value;
      if (prop === "priority" || prop === "progress") val = Number(val);
      if (prop === "dueAt" || prop === "parentId") val = val || null;
      await runAction(() => rpcCall("patchGoal", { id: goalId, [prop]: val }));
      if (state.selectedGoalId === goalId) void loadTimeline(goalId);
    });
  });

  document.getElementById("add-label-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const goalId = e.currentTarget.dataset.goalId;
    const input = document.getElementById("add-label-input");
    const label = (input?.value ?? "").replace(/^#/, "").trim();
    if (!goalId || !label) return;
    const goal = getGoals().find((g) => g.id === goalId);
    if (!goal) return;
    const next = Array.from(new Set([...(goal.labels ?? []), label]));
    input.value = "";
    await runAction(() => rpcCall("patchGoal", { id: goalId, labels: next }));
  });

  document.getElementById("edit-desc-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const goalId = e.currentTarget.dataset.goalId;
    const description = document.getElementById("edit-desc-textarea")?.value ?? "";
    state.editingDescription = false;
    await runAction(() => rpcCall("patchGoal", { id: goalId, description }), "描述已保存");
  });

  document.getElementById("add-subissue-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const parentId = e.currentTarget.dataset.parentId;
    const input = document.getElementById("add-subissue-input");
    const title = input?.value?.trim() ?? "";
    if (!parentId || !title) return;
    input.value = "";
    await runAction(() => rpcCall("saveGoal", { title, parentId, status: "todo" }), `已添加子 Issue「${title}」`);
  });

  document.getElementById("add-kr-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const goalId = e.currentTarget.dataset.goalId;
    const input = document.getElementById("add-kr-input");
    const title = input?.value?.trim() ?? "";
    if (!goalId || !title) return;
    const goal = getGoals().find((g) => g.id === goalId);
    if (!goal) return;
    input.value = "";
    const nextKrs = [...(goal.keyResults ?? []), { title, kind: "boolean", completed: false }];
    await runAction(() => rpcCall("patchGoal", { id: goalId, keyResults: nextKrs }));
  });

  document.getElementById("bind-session-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const goalId = e.currentTarget.dataset.goalId;
    const key = document.getElementById("bind-session-select")?.value;
    if (!goalId || !key) return;
    const live = getLiveSessions()[key];
    if (!live) return;
    await runAction(
      () =>
        rpcCall("bindSession", {
          goalId,
          serverId: live.serverId,
          hostLabel: live.hostLabel,
          agentId: live.agentId,
          workspaceId: live.workspaceId,
          workspaceName: live.workspaceName,
          title: live.title,
          provider: live.provider,
        }),
      "已绑定会话",
    );
  });

  document.getElementById("comment-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const goalId = e.currentTarget.dataset.goalId;
    const bodyEl = document.getElementById("comment-body");
    const body = bodyEl?.value?.trim() ?? "";
    if (!goalId || !body) return;
    const nextStatus = document.getElementById("comment-next-status")?.value || undefined;
    const needsHuman = Boolean(document.getElementById("comment-needs-human")?.checked);
    bodyEl.value = "";
    await runAction(
      () => rpcCall("addGoalComment", { goalId, body, ...(nextStatus ? { nextStatus } : {}), ...(needsHuman ? { needsHuman } : {}) }),
      "评论已发布",
    );
    void loadTimeline(goalId);
  });

  // Delegated click & change actions
  document.querySelectorAll("[data-action]").forEach((el) => {
    const action = el.dataset.action;
    if (action === "toggle-kr") {
      el.addEventListener("change", async (e) => {
        const goalId = e.target.dataset.goalId;
        const krId = e.target.dataset.krId;
        const goal = getGoals().find((g) => g.id === goalId);
        if (!goal) return;
        const nextKrs = (goal.keyResults ?? []).map((kr) =>
          kr.id === krId ? { ...kr, completed: Boolean(e.target.checked) } : kr,
        );
        await runAction(() => rpcCall("patchGoal", { id: goalId, keyResults: nextKrs }));
      });
      return;
    }

    el.addEventListener("click", async (e) => {
      if (action !== "select-goal" && action !== "close-modals") {
        e.stopPropagation();
      }
      switch (action) {
        case "set-view":
          state.view = el.dataset.value;
          render();
          break;
        case "set-scope":
          state.scope = el.dataset.value;
          render();
          break;
        case "set-inbox-filter":
          state.inboxFilter = el.dataset.value;
          render();
          break;
        case "set-timeline-filter":
          state.timelineFilter = el.dataset.value;
          render();
          break;
        case "toggle-only-attention":
          state.onlyAttention = !state.onlyAttention;
          render();
          break;
        case "toggle-theme":
          toggleTheme();
          break;
        case "logout":
          handleLogout();
          break;
        case "open-create":
          state.showCreateModal = true;
          render();
          document.getElementById("new-title")?.focus();
          break;
        case "open-hosts":
          state.showHostsModal = true;
          render();
          break;
        case "close-modals":
          state.showCreateModal = false;
          state.showHostsModal = false;
          render();
          break;
        case "refresh-sessions":
          await runAction(() => rpcCall("refreshSessions", {}), "已刷新会话状态");
          break;
        case "toggle-group": {
          const st = el.dataset.value;
          if (state.collapsedGroups.has(st)) state.collapsedGroups.delete(st);
          else state.collapsedGroups.add(st);
          render();
          break;
        }
        case "toggle-parent": {
          const id = el.dataset.id;
          if (state.collapsedParents.has(id)) state.collapsedParents.delete(id);
          else state.collapsedParents.add(id);
          render();
          break;
        }
        case "select-goal":
          void selectGoal(el.dataset.id);
          break;
        case "close-detail":
          state.selectedGoalId = null;
          render();
          break;
        case "cycle-status": {
          const goal = getGoals().find((g) => g.id === el.dataset.id);
          if (goal) await cycleGoalStatus(goal);
          break;
        }
        case "toggle-edit-desc":
          state.editingDescription = !state.editingDescription;
          render();
          break;
        case "set-due-preset": {
          const days = Number(el.dataset.days ?? "0");
          await runAction(() => rpcCall("patchGoal", { id: el.dataset.goalId, dueAt: addDaysDate(days) }));
          break;
        }
        case "clear-due":
          await runAction(() => rpcCall("patchGoal", { id: el.dataset.goalId, dueAt: null }));
          break;
        case "remove-label": {
          const goal = getGoals().find((g) => g.id === el.dataset.goalId);
          if (!goal) break;
          const next = (goal.labels ?? []).filter((l) => l !== el.dataset.label);
          await runAction(() => rpcCall("patchGoal", { id: goal.id, labels: next }));
          break;
        }
        case "delete-kr": {
          const goal = getGoals().find((g) => g.id === el.dataset.goalId);
          if (!goal) break;
          const nextKrs = (goal.keyResults ?? []).filter((kr) => kr.id !== el.dataset.krId);
          await runAction(() => rpcCall("patchGoal", { id: goal.id, keyResults: nextKrs }));
          break;
        }
        case "toggle-archive":
          await runAction(
            () => rpcCall("archiveGoal", { id: el.dataset.id, archived: el.dataset.archived === "true" }),
            el.dataset.archived === "true" ? "已归档" : "已取消归档",
          );
          break;
        case "delete-goal": {
          const goal = getGoals().find((g) => g.id === el.dataset.id);
          if (!goal) break;
          if (!window.confirm(`确定要删除 Issue「${goal.title}」吗？此操作不可撤销。`)) break;
          await runAction(() => rpcCall("removeGoal", { id: goal.id, cascade: false }), "已删除 Issue");
          state.selectedGoalId = null;
          render();
          break;
        }
        case "approve-permission":
          await runAction(
            () =>
              rpcCall("approveSessionPermission", {
                serverId: el.dataset.serverId,
                agentId: el.dataset.agentId,
                ...(el.dataset.requestId ? { requestId: el.dataset.requestId } : {}),
              }),
            "已发送权限批准指令",
          );
          break;
        case "resume-session": {
          const prompt = window.prompt("输入要发送给 Agent 的提示（留空将使用默认续跑提示）：", "");
          if (prompt === null) break;
          await runAction(
            () =>
              rpcCall("resumeGoalSession", {
                goalId: el.dataset.goalId,
                serverId: el.dataset.serverId,
                agentId: el.dataset.agentId,
                ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
              }),
            "已发送续跑指令",
          );
          break;
        }
        case "unbind-session":
          await runAction(
            () =>
              rpcCall("unbindSession", {
                goalId: el.dataset.goalId,
                serverId: el.dataset.serverId,
                agentId: el.dataset.agentId,
              }),
            "已解绑会话",
          );
          break;
        case "resolve-attention":
          await runAction(
            () =>
              rpcCall("resolveGoalAttention", {
                goalId: el.dataset.goalId,
                entryId: el.dataset.entryId,
                action: "resolve",
              }),
            "已标记为已处理",
          );
          if (state.selectedGoalId === el.dataset.goalId) void loadTimeline(el.dataset.goalId);
          break;
        case "delete-comment":
          if (!window.confirm("确定删除这条评论吗？")) break;
          await runAction(
            () => rpcCall("deleteGoalComment", { goalId: el.dataset.goalId, entryId: el.dataset.entryId }),
            "已删除评论",
          );
          if (state.selectedGoalId === el.dataset.goalId) void loadTimeline(el.dataset.goalId);
          break;
        case "clear-pending-check":
          await runAction(() => rpcCall("patchGoal", { id: el.dataset.goalId, clearPendingCheck: true }), "已忽略提醒");
          break;
        case "dismiss-task":
          await runAction(() => rpcCall("patchGoal", { id: el.dataset.goalId, dismissTaskId: el.dataset.taskId }), "已标记知晓");
          break;
        case "remove-task":
          await runAction(() => rpcCall("patchGoal", { id: el.dataset.goalId, removeTaskId: el.dataset.taskId }), "已移除后台任务");
          break;
      }
    });
  });
}

// Keyboard shortcuts (Escape closes modals / detail)
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.showCreateModal || state.showHostsModal) {
      state.showCreateModal = false;
      state.showHostsModal = false;
      render();
    } else if (state.editingDescription) {
      state.editingDescription = false;
      render();
    }
  }
});

// ============================================================================
// Bootstrap
// ============================================================================

initTheme();
const saved = loadSavedPassword();
if (saved) {
  void handleLogin(saved, state.remember);
} else {
  render();
}
