"use strict";

const $ = id => document.getElementById(id);
const options = ["theme", "contact", "dates", "viewports"];
const initialPreferences = JSON.parse($("initial-preferences").textContent);
const state = {
  preferences: initialPreferences,
  status: null, contacts: [], contactsLoaded: false, account: "", username: "", dates: {}, viewports: {},
  groupMode: false, contactSerial: 0, loadingContacts: false, membersExpanded: false,
  data: null, dataUsername: "", hourly: null, rendering: false, analysisSerial: 0,
  busy: false, loadingAnalysis: false, initializing: false, inspected: false,
  typeExpanded: false, activityVisible: true,
  followLatest: {}, wordBusy: false, textLoading: false, textSerial: 0, textVersion: "", textRequest: null,
  contactList: {...(initialPreferences.contact_list || {only_with_messages: true, sort: "recent"})},
  panelTouched: false, finishedTask: "", saveTimer: null, savePromise: null, saving: false, saveAgain: false,
  updatePending: false, updateBaseline: null,
};
const number = value => Number(value || 0).toLocaleString("zh-CN");
function otherLabel() { return state.groupMode ? "其他成员" : "对方"; }
function say(message, error = false) {
  $("message").hidden = !message;
  $("message").textContent = message;
  $("message").className = error ? "error" : "";
}
async function api(path, method = "GET", body = null) {
  const response = await fetch(path, {
    method, headers: body ? {"Content-Type": "application/json"} : {},
    body: body ? JSON.stringify(body) : undefined, cache: "no-store",
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "本机服务请求失败，请重试。");
  return result;
}
function metric(target, items) {
  $(target).replaceChildren();
  for (const [label, value, detail] of items) {
    const card = document.createElement("div");
    card.className = "metric";
    for (const [className, text] of [["metric-label", label], ["metric-value", value], ["metric-detail", detail]]) {
      if (text == null) continue;
      const element = document.createElement("div");
      element.className = className;
      element.textContent = text;
      card.append(element);
    }
    $(target).append(card);
  }
}
function table(target, columns, rows, message) {
  $(target).replaceChildren();
  if (!rows.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.style.padding = "0 16px";
    empty.textContent = message;
    $(target).append(empty);
    return;
  }
  const element = document.createElement("table");
  const head = element.createTHead().insertRow();
  columns.forEach(name => {
    const th = document.createElement("th");
    th.textContent = name === "对方发送" ? otherLabel() + "发送" : name;
    head.append(th);
  });
  const body = element.createTBody();
  for (const row of rows) {
    const tr = body.insertRow();
    for (const name of columns) {
      const cell = tr.insertCell();
      const value = row[name];
      if (name === "内容") {
        cell.className = "content";
        const details = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = value.slice(0, 160) + (value.length > 160 ? "…" : "");
        const full = document.createElement("pre");
        full.textContent = value;
        details.append(summary, full);
        cell.append(details);
      } else if (name === "操作") {
        const button = document.createElement("button");
        button.type = "button"; button.className = "word-action"; button.textContent = "忽略";
        button.dataset.wordAction = "ignore"; button.disabled = state.busy || state.wordBusy;
        button.setAttribute("aria-label", "忽略词语：" + row["词语"]);
        button.addEventListener("click", () => changeIgnoredWord(row["词语"], true));
        cell.append(button);
      } else {
        cell.textContent = name === "占比" ? Number(value).toFixed(1) + "%" :
          name === "时间" ? String(value).replace("T", " ").slice(0, 19) : String(value);
        if (typeof value === "number") cell.className = "numeric";
        if (target === "member-table" && name === "占比") cell.style.setProperty("--share", value + "%");
      }
    }
  }
  $(target).append(element);
}
function renderMembers(group) {
  $("group-members").hidden = $("member-link").hidden = !group;
  if (!group) {
    state.membersExpanded = false;
    $("member-table").replaceChildren();
    return;
  }
  const {speakers, ranking} = group;
  $("member-count").textContent = "发言人数 " + number(speakers) + " 人";
  if (speakers <= 10) state.membersExpanded = false;
  table("member-table", ["排名", "成员", "消息数量", "占比", "活跃天数"],
    state.membersExpanded ? ranking : ranking.slice(0, 10), "所选日期内没有可识别的发言成员。");
  const toggle = $("member-toggle");
  toggle.hidden = speakers <= 10;
  toggle.setAttribute("aria-expanded", String(state.membersExpanded));
  toggle.textContent = state.membersExpanded ? "收起，只显示前十名" : "查看全部 " + number(speakers) + " 人";
}
function renderMessageTypes(types) {
  const hiddenCount = Math.max(0, types.length - 3);
  if (!hiddenCount) state.typeExpanded = false;
  table("type-table", ["消息类型", "消息数量", "占比", "我发送", "对方发送"],
    state.typeExpanded ? types : types.slice(0, 3), "所选日期范围内没有可统计的消息类型。");
  $("type-toggle").hidden = !hiddenCount;
  $("type-toggle").setAttribute("aria-expanded", String(state.typeExpanded));
  $("type-toggle-label").textContent = state.typeExpanded ? "收起，只显示前三类" : "展开其余 " + hiddenCount + " 类";
}
function renderTextStatistics(stats, wordsOnly = false) {
  if (!wordsOnly) {
    $("text-metrics").hidden = false;
    metric("text-metrics", [["总计", "total"], ["我发送", "me"], [otherLabel() + "发送", "other"]].map(([label, scope]) =>
      [label + " · 汉字数", number(stats[scope].chinese_chars), "所有字符数：" + number(stats[scope].all_chars)]));
  }
  const warning = stats.warning;
  $("text-warning").hidden = !warning;
  $("text-warning").textContent = warning;
  table("word-table", ["词语", "总次数", "我发送", "对方发送", "操作"], stats.words,
    warning ? "高频词暂不可用。" : "当前会话的全部记录中没有通过过滤的词语。");
  renderIgnoredWords();
}
async function loadTextStatistics(wordsOnly = false) {
  if (!state.data || state.username !== state.dataUsername) return;
  const serial = ++state.textSerial;
  const version = state.data.data_version;
  state.textVersion = version;
  state.textLoading = true;
  if (!wordsOnly) {
    $("text-metrics").hidden = true;
    $("text-warning").hidden = true;
    $("word-table").textContent = "正在统计全部历史文字…";
    renderIgnoredWords();
  }
  updateDisabled();
  let request;
  try {
    // 每个页面最多发一个分词请求。等待期间切换过的中间联系人无需排进服务端。
    if (state.textRequest) {
      await state.textRequest.catch(() => {});
      if (serial !== state.textSerial) return;
    }
    request = api("/api/analysis", "POST", {part: "text", username: state.username, data_version: version});
    state.textRequest = request;
    const result = await request;
    if (serial !== state.textSerial) return;
    state.preferences.ignored_words = result.ignored_words;
    renderTextStatistics(result.text_stats, wordsOnly);
  } catch (error) {
    if (serial !== state.textSerial) return;
    state.textVersion = "";
    $("word-table").replaceChildren();
    $("text-warning").hidden = false;
    $("text-warning").textContent = "文字统计加载失败，" + error.message;
  } finally {
    if (request === state.textRequest) state.textRequest = null;
    if (serial === state.textSerial) { state.textLoading = false; updateDisabled(); }
  }
}
function renderIgnoredWords() {
  const words = state.preferences.ignored_words || [];
  $("ignored-word-count").textContent = words.length + " 个";
  $("ignored-word-list").replaceChildren();
  if (!words.length) $("ignored-word-list").textContent = "暂无忽略词。";
  for (const word of words) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "word-action";
    button.dataset.wordAction = "restore"; button.textContent = word + " · 恢复";
    button.disabled = state.busy || state.wordBusy;
    button.addEventListener("click", () => changeIgnoredWord(word, false));
    $("ignored-word-list").append(button);
  }
}
async function changeIgnoredWord(word, ignored) {
  if (state.busy || state.wordBusy || state.textLoading) return;
  state.wordBusy = true; updateDisabled();
  try {
    const response = await api("/api/words/ignored", "PUT", {word, ignored});
    state.preferences.ignored_words = response.ignored_words;
    renderIgnoredWords();
    await loadTextStatistics(!$("text-metrics").hidden);
  } catch (error) { say("词语设置保存失败：" + error.message, true); }
  finally { state.wordBusy = false; updateDisabled(); }
}
async function loadLongest() {
  const panel = $("longest-panel"), target = $("longest-table"), data = state.data;
  target.replaceChildren();
  if (!panel.open || !data || state.username !== state.dataUsername) return;
  const current = () => panel.open && state.data === data;
  try {
    let rows = data.longest;
    if (!rows && data.longest_count) {
      target.textContent = "正在加载最长文字…";
      const result = await api("/api/analysis", "POST", {
        part: "longest", username: state.username, global: state.dates.global, data_version: data.data_version,
      });
      if (!current()) return;
      rows = result.longest;
    }
    table("longest-table", ["排名", "字符数", "发送者", "时间", "内容"], rows || [], "所选日期范围内没有可解析的文字消息。");
  } catch (error) {
    if (current()) target.textContent = "最长文字加载失败，" + error.message;
  }
}
function renderSummary(data, historyChanged = true) {
  if (historyChanged) renderHistory(data.history);
  renderMembers(data.group);
  const s = data.metrics;
  metric("metrics", [["总消息", number(s.total)], ["我发送", number(s.mine)],
    [otherLabel() + "发送", number(s.other)], ["活跃天数", number(s.active_days)], ["文字消息", number(s.text_count)]]);
  metric("peak-metrics", [["消息最多的一天", s.busiest_day || "—", number(s.busiest_day_count) + " 条"],
    ["最活跃小时段", s.busiest_hour == null ? "—" :
      String(s.busiest_hour).padStart(2, "0") + ":00–" + String(s.busiest_hour + 1).padStart(2, "0") + ":00"]]);
  $("sender-note").textContent = data.system_count || data.unknown_count ?
    "含 " + number(data.system_count) + " 条系统消息、" + number(data.unknown_count) + " 条未识别消息，未计入个人发送量。" : "";
  metric("reference-metrics", [["引用次数", number(data.references.total)], ["我引用", number(data.references.mine)], [otherLabel() + "引用", number(data.references.other)]]);
  renderMessageTypes(data.types);
  if (data.text_stats) renderTextStatistics(data.text_stats);
  else if (state.textVersion !== data.data_version) loadTextStatistics();
  $("longest-count").textContent = (data.longest_count ?? data.longest.length) + " 条";
  loadLongest();
  const available = data.available;
  $("available-range").textContent = data.empty ? "当前会话暂无聊天记录。" :
    "聊天记录：" + available.first + " 至 " + available.last + " · 共 " + number(available.count) + " 条";
  $("analysis-warnings").replaceChildren();
  const warnings = [...data.warnings];
  if (!data.empty && (state.dates.global.start < available.first || state.dates.global.end > available.last)) {
    warnings.push("所选日期超出记录范围，超出部分没有数据。");
  }
  for (const warning of warnings) {
    const div = document.createElement("div");
    div.className = "warning-box";
    div.textContent = warning;
    $("analysis-warnings").append(div);
  }
  chartNames.forEach(renderChartNote);
}
function renderUpdateSummary(data) {
  const target = $("update-summary");
  const copied = state.status?.active?.copied_at ?
    state.status.active.copied_at.replace("T", " ").slice(0, 16) : "";
  const parts = [];
  const subject = state.groupMode ? "当前群聊" : "当前联系人";
  if (data.empty) {
    parts.push(subject + "暂无聊天记录");
  } else {
    const available = data.available;
    const baseline = state.updateBaseline;
    if (baseline && baseline.username === state.username && Number.isFinite(baseline.count)) {
      const added = available.count - baseline.count;
      if (added > 0) parts.push(subject + "新增 " + number(added) + " 条");
      else if (added === 0) parts.push(subject + "没有新增消息");
      else parts.push(subject + "现有 " + number(available.count) + " 条");
    } else {
      parts.push(subject + "共 " + number(available.count) + " 条");
    }
    parts.push("记录截止 " + available.last);
  }
  if (copied) parts.push("副本复制于 " + copied);
  target.textContent = "本次更新：" + parts.join(" · ");
  target.hidden = false;
}
function updateDisabled() {
  const status = state.status;
  document.querySelectorAll("[data-operation]").forEach(button => { button.disabled = state.busy; });
  $("refresh").disabled = state.busy || !status?.active.valid || !!status?.active.reference_test;
  $("verify").disabled = state.busy || !(status?.active.valid || status?.active.error);
  $("reinitialize").disabled = state.busy || !status?.active.valid;
  $("copy").disabled = state.busy || !state.inspected;
  const pending = status?.pending;
  $("extract").disabled = state.busy || !pending || !["copied", "ready"].includes(pending.stage);
  $("decrypt").disabled = state.busy || !pending || !Object.keys(pending.keys).length || !Object.values(pending.keys).every(Boolean);
  $("version").disabled = state.busy;
  $("data-path").disabled = state.busy;
  $("select-friends").disabled = $("select-groups").disabled = state.busy;
  $("contact-toggle").disabled = $("contact-search").disabled = state.busy || !state.contacts.length;
  if (state.busy) closeContactPicker();
  const loading = state.busy || state.loadingAnalysis;
  document.querySelectorAll("input[type=date]").forEach(input => { input.disabled = loading; });
  document.querySelectorAll("[data-select-dates], [data-quick-days], [data-follow-latest]").forEach(control => {
    control.disabled = loading || !state.data || state.data.empty;
  });
  $("contacts-with-messages").disabled = state.busy;
  $("contact-sort").disabled = state.busy;
  document.querySelectorAll("[data-word-action]").forEach(button => { button.disabled = state.busy || state.wordBusy || state.textLoading; });
}
function clearAnalysis() {
  state.analysisSerial++;
  state.textSerial++; state.textVersion = ""; state.textLoading = false;
  state.data = null; state.dataUsername = ""; state.hourly = null;
  state.loadingAnalysis = false; state.rendering = false;
  if ($("day-dialog").open) $("day-dialog").close();
  $("analysis-content").hidden = true;
  renderMembers(null);
  $("available-range").textContent = "";
  $("analysis-warnings").replaceChildren();
  $("update-summary").hidden = true;
  $("longest-panel").open = false;
  $("longest-table").replaceChildren();
  $("word-table").replaceChildren();
  chartNames.forEach(name => clearChart(name + "-chart"));
}
async function loadAnalysis({dates: requested = state.dates, viewports = state.viewports,
    followLatest = state.followLatest, scope = "global"} = {}) {
  if (!state.username || state.busy) return;
  if (state.dataUsername !== state.username) clearAnalysis();
  if ($("day-dialog").open) $("day-dialog").close();
  const serial = ++state.analysisSerial;
  state.loadingAnalysis = true;
  updateDisabled();
  $("loading").hidden = false;
  $("loading").textContent = "正在加载聊天记录…";
  try {
    const username = state.username, previous = state.data;
    const single = scope !== "global" && Boolean(previous?.charts);
    const oldEnd = previous && !previous.empty ? previous.available.last : null;
    const dates = structuredClone(requested);
    if (dates.global) {
      for (const name of chartNames) dates[name] ||= {...dates.global};
    }
    const follow = oldEnd ? resolveFollowing(dates, followLatest, oldEnd) : followLatest;
    const request = single ? {
      part: "chart", username, chart: scope, charts: {[scope]: dates[scope]},
      follow_latest: {[scope]: follow[scope]}, data_version: previous.data_version,
    } : {
      part: "overview", account: state.account, username, global: dates.global, charts: dates, follow_latest: follow,
      history_version: previous?.history ? previous.data_version : undefined,
    };
    const response = await api("/api/analysis", "POST", request);
    if (serial !== state.analysisSerial) return;
    const data = single ? previous : response;
    const nextEnd = data.available.last > state.status.today ? state.status.today : data.available.last;
    const fallback = {start: data.available.first, end: nextEnd};
    for (const name of ["global", ...chartNames]) dates[name] ||= {...(dates.global || fallback)};
    const following = resolveFollowing(dates, follow, oldEnd || nextEnd);
    const extended = extendDateRanges(dates, viewports, single ? {[scope]: following[scope]} : following, nextEnd);
    if (single) data.charts[scope] = response.charts[scope];
    state.dates = extended.dates;
    state.viewports = extended.viewports;
    state.followLatest = following;
    state.data = data;
    state.dataUsername = username;
    if (data.ignored_words) state.preferences.ignored_words = data.ignored_words;
    updateDateInputs();
    $("analysis").hidden = false;
    $("analysis-content").hidden = false;
    if (single) {
      renderChartNote(scope);
    } else {
      const reuseHistory = previous?.history && previous.data_version && previous.data_version === data.data_version;
      if (reuseHistory) data.history = previous.history;
      renderSummary(data, !reuseHistory);
    }
    if (!single && state.updatePending) {
      renderUpdateSummary(data);
      state.updatePending = false;
      state.updateBaseline = null;
    }
    await renderCharts(single ? [scope] : chartNames);
    if (serial === state.analysisSerial) {
      state.loadingAnalysis = false;
      scheduleSave();
    }
  } catch (error) {
    if (serial === state.analysisSerial) {
      updateDateInputs();
      say(error.message, true);
    }
  } finally {
    if (serial === state.analysisSerial) {
      state.loadingAnalysis = false;
      $("loading").hidden = true;
      updateDisabled();
    }
  }
}
function renderStatusList(id, labels) {
  $(id).replaceChildren(...labels.map(label => {
    const item = document.createElement("li");
    item.textContent = label;
    return item;
  }));
}
function renderPending(pending, previous) {
  $("pending-status").hidden = !pending;
  if (!pending || pending.source !== previous?.source || pending.path !== previous?.path) {
    $("pending-details").open = false;
  }
  if (!pending) {
    $("pending-info").textContent = "";
    $("pending-list").replaceChildren();
    return;
  }
  const stage = {copying: "复制未完成", copied: "已复制", ready: "已解密"}[pending.stage] || pending.stage;
  $("pending-info").textContent = "待解析副本：" + pending.path + " · 阶段：" + stage;
  const keys = Object.entries(pending.keys).map(([name, valid]) =>
    (valid ? "✓ " : "❌ ") + name + (valid ? " key 已验证" : " 未找到有效 key"));
  renderStatusList("pending-list", [...pending.files, ...keys]);
}
function renderStatus(status) {
  const previous = state.status;
  const busy = status.task?.state === "running";
  if (state.busy === busy && JSON.stringify(previous) === JSON.stringify(status)) return;
  state.status = status;
  const active = status.active;
  state.busy = busy;
  if (!$("version").value) $("version").value = status.version || active.version || "4.1.13.65";
  $("auto-version").textContent = "自动检测：" + (status.version || "未能识别，请手动输入");
  $("version-warning").hidden = $("version").value === status.verified_version;
  $("database-badge").textContent = state.busy ? "处理中…" : active.valid ? "已就绪" : active.error ? "校验失败" : "未初始化";
  $("workspace-status").textContent = active.valid ? "数据已就绪" : active.error || "尚未初始化";
  $("workspace-status").className = active.valid ? "panel-status success" : "panel-status notice";
  $("source-path").textContent = active.source ? "原始路径：" + active.source : "";
  $("workspace-path").textContent = active.path ? "副本路径：" + active.path : "";
  $("copied-at").textContent = active.copied_at ? "副本复制时间：" + active.copied_at.replace("T", " ") + " · 版本 " + active.version : "";
  $("copy-note").textContent = active.copied_at ? "副本复制时间：" + active.copied_at.replace("T", " ") + "；不随微信实时更新，最新消息可能尚未写入。" : "";
  if (!previous || JSON.stringify(previous.active.databases) !== JSON.stringify(active.databases)) {
    const databases = active.databases || [];
    $("database-count").textContent = "数据库状态 · " + databases.length + " 个库已通过";
    renderStatusList("database-list", databases.map(name => "✓ " + name));
  }
  if (!$("data-path").value && active.source && !active.reference_test) $("data-path").value = active.source;
  $("initialization").hidden = active.valid && !state.initializing;
  if (!state.panelTouched) $("database-panel").open = !active.valid || state.initializing;
  if (JSON.stringify(previous?.pending) !== JSON.stringify(status.pending)) {
    renderPending(status.pending, previous?.pending);
  }
  if (previous?.today !== status.today) {
    document.querySelectorAll("input[type=date]").forEach(input => { input.max = status.today; });
  }
  updateDisabled();
  const task = status.task;
  if (task && (task.state === "running" || task.action !== "validate")) {
    $("task-panel").hidden = false;
    const labels = {validate: "验证分析副本", copy: "创建分析副本", extract: "提取数据库密钥", decrypt: "解密数据库", refresh: "更新聊天记录", verify: "完整校验"};
    $("task-title").textContent = (labels[task.action] || "数据库任务") + " · " + ({running: "进行中", complete: "已完成", failed: "失败"}[task.state]);
    $("task-progress").textContent = [...task.messages, task.error].filter(Boolean).join("\n");
  } else $("task-panel").hidden = true;
}
async function pollStatus() {
  try {
    const status = await api("/api/status");
    const accountChanged = state.account !== status.active.account;
    if (state.status?.today && status.today && state.status.today !== status.today) state.contactsLoaded = false;
    renderStatus(status);
    if (accountChanged || (!status.active.valid && (state.data || state.contactsLoaded))) {
      clearTimeout(state.saveTimer); state.saveTimer = null; state.saveAgain = false;
      $("save-status").textContent = "";
      state.account = status.active.account || "";
      const remembered = state.preferences.accounts?.[state.account]?.selected_contact;
      state.groupMode = !!state.preferences.remember.contact && typeof remembered === "string" && remembered.endsWith("@chatroom");
      state.dates = {}; state.viewports = {}; state.followLatest = {};
      state.username = ""; state.contacts = []; state.contactsLoaded = false;
      state.updatePending = false; state.updateBaseline = null;
      clearAnalysis(); closeContactPicker();
      $("analysis").hidden = true;
    }
    const task = status.task;
    const completedUpdate = task?.state === "complete" && state.finishedTask !== task.id && ["decrypt", "refresh"].includes(task.action);
    const completedVerify = task?.state === "complete" && state.finishedTask !== task.id && task.action === "verify";
    if (task && task.state !== "running" && state.finishedTask !== task.id) {
      state.finishedTask = task.id;
      if (task.state === "failed") {
        if (["decrypt", "refresh"].includes(task.action)) {
          state.updatePending = false;
          state.updateBaseline = null;
        }
        say(task.error, true);
      }
      if (completedUpdate) {
        state.updatePending = true;
        state.initializing = false; $("initialization").hidden = true;
        say("更新完成。");
      }
      if (completedVerify) say("完整校验通过，数据库完整性检查正常。");
    }
    const versionChanged = state.data?.data_version && state.data.data_version !== status.active.data_version;
    const needsContacts = (!state.contactsLoaded && !state.loadingContacts) || accountChanged || completedUpdate || versionChanged;
    if (status.active.valid && !state.busy && needsContacts) {
      await loadContacts(!accountChanged && !!state.username);
    }
    if (!state.busy && !state.loadingAnalysis) $("loading").hidden = true;
  } catch (error) { say("无法连接本机服务：" + error.message, true); }
  finally { setTimeout(pollStatus, state.busy ? 1000 : 4000); }
}
function snapshotPreferences() {
  return {remember: Object.fromEntries(options.map(key => [key, $("remember-" + key).checked])),
    theme: document.documentElement.dataset.theme, account: state.account, username: state.username,
    dates: state.dates, viewports: state.viewports, follow_latest: state.followLatest,
    contact_list: state.contactList};
}
function scheduleSave() {
  if (state.loadingAnalysis) return;
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(savePreferences, 500);
}
function savePreferences() {
  clearTimeout(state.saveTimer); state.saveTimer = null;
  if (state.saving) { state.saveAgain = true; return state.savePromise; }
  state.saving = true;
  $("save-status").textContent = "正在保存…";
  const snapshot = snapshotPreferences();
  state.savePromise = api("/api/preferences", "PUT", snapshot).then(preferences => {
    if (snapshot.account !== state.account) return;
    state.preferences = preferences;
    $("save-status").textContent = "已保存到本机";
  }).catch(error => {
    if (snapshot.account !== state.account) return;
    $("save-status").textContent = "保存失败：" + error.message;
    say("界面设置保存失败：" + error.message, true);
  }).finally(() => {
    state.saving = false;
    if (state.saveAgain) { state.saveAgain = false; return savePreferences(); }
  });
  return state.savePromise;
}
async function startTask(action) {
  try {
    if (state.busy) return;
    if (action === "refresh") {
      state.updateBaseline = state.data && state.dataUsername === state.username
        ? {username: state.username, count: state.data.available.count, last: state.data.available.last}
        : null;
      state.updatePending = false;
      $("update-summary").hidden = true;
    } else if (action === "decrypt") {
      state.updateBaseline = null;
      state.updatePending = false;
      $("update-summary").hidden = true;
    }
    state.busy = true; updateDisabled(); say("");
    const task = await api("/api/tasks", "POST", {action, version: $("version").value.trim(), source: $("data-path").value.trim()});
    renderStatus({...state.status, task});
  } catch (error) { state.busy = false; updateDisabled(); say(error.message, true); }
}
function installEvents() {
  $("longest-panel").addEventListener("toggle", loadLongest);
  $("calendar-year").addEventListener("change", () => renderCalendar(state.data.history.days));
  $("calendar-grid").addEventListener("keydown", moveCalendarFocus);
  for (const key of options) {
    $("remember-" + key).checked = state.preferences.remember[key];
    $("remember-" + key).addEventListener("change", () => {
      state.preferences.remember[key] = $("remember-" + key).checked;
      clearTimeout(state.saveTimer); savePreferences();
    });
  }
  $("dark-mode").addEventListener("change", async () => {
    document.documentElement.dataset.theme = $("dark-mode").checked ? "dark" : "light";
    try { await renderCharts(); scheduleSave(); } catch (error) { say(error.message, true); }
  });
  $("database-panel").querySelector("summary").addEventListener("click", () => { state.panelTouched = true; });
  $("version").addEventListener("input", () => { $("version-warning").hidden = $("version").value === "4.1.13.65"; });
  $("data-path").addEventListener("input", () => { state.inspected = false; $("inspection").textContent = ""; updateDisabled(); });
  $("inspect").addEventListener("click", async () => {
    try {
      const result = await api("/api/workspace/inspect", "POST", {source: $("data-path").value.trim()});
      state.inspected = true; $("inspection").textContent = "检测到：" + result.databases.join("、");
      updateDisabled(); say("");
    } catch (error) { state.inspected = false; updateDisabled(); say(error.message, true); }
  });
  ["copy", "extract", "decrypt"].forEach(action => { $(action).addEventListener("click", () => startTask(action)); });
  $("refresh").addEventListener("click", () => startTask("refresh"));
  $("verify").addEventListener("click", () => startTask("verify"));
  $("reinitialize").addEventListener("click", () => {
    state.initializing = true; $("initialization").hidden = false; $("database-panel").open = true; state.panelTouched = true;
  });
  installContactEvents();
  installDateEvents();
  $("member-toggle").addEventListener("click", () => {
    state.membersExpanded = !state.membersExpanded;
    renderMembers(state.data?.group);
  });
  $("type-toggle").addEventListener("click", () => {
    state.typeExpanded = !state.typeExpanded;
    renderMessageTypes(state.data?.types || []);
  });
  document.querySelectorAll("[data-nav-target]").forEach(link => {
    link.addEventListener("click", () => {
      const target = $(link.dataset.navTarget);
      if (target?.tagName === "DETAILS") target.open = true;
    });
  });
  // 正常操作时实时保存；关闭页面前再尽力写入最后一次缩放。
  window.addEventListener("pagehide", () => {
    if (state.saveTimer) {
      fetch("/api/preferences", {method: "PUT", headers: {"Content-Type": "application/json"},
        body: JSON.stringify(snapshotPreferences()), keepalive: true}).catch(() => {});
    }
  });
}
installEvents();
if (state.preferences.warning) say(state.preferences.warning, true);
pollStatus();
