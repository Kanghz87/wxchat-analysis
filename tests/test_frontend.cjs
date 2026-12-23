"use strict";

// 仅用 Node 内置模块检查网页状态逻辑；无浏览器、npm 或真实聊天数据。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const script = fs.readFileSync(path.join(__dirname, "../web/static/app.js"), "utf8");
const historyScript = fs.readFileSync(path.join(__dirname, "../web/static/history.js"), "utf8");
const scopes = ["global", "daily", "cumulative", "hourly", "heatmap"];
const plain = value => JSON.parse(JSON.stringify(value));
const dates = end => Object.fromEntries(scopes.map(name => [name, {start: "2026-09-01", end}]));
const available = last => ({empty: false, available: {first: "2026-09-01", last}});

function setup() {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      textContent: id === "initial-preferences" ? "{}" : "", hidden: false,
      dataset: {}, handlers: {}, value: "", style: {}, checked: false,
      children: [],
      showModal() { this.open = true; },
      close() { this.open = false; },
      on(name, handler) { this.handlers[name] = handler; },
      setAttribute(name, value) { this[name] = value; },
      removeAttribute(name) { delete this[name]; },
      replaceChildren(...children) { this.children = children; },
    });
    return elements.get(id);
  }
  const context = vm.createContext({
    document: {getElementById: element, querySelectorAll: () => [],
      documentElement: {dataset: {theme: "light"}}},
    structuredClone, setTimeout: () => 1, clearTimeout: () => {},
    Plotly: {react: async (gd, traces, figure) => {
      gd.layout = plain(figure); gd.traces = plain(traces);
    }},
  });
  vm.runInContext(historyScript, context);
  vm.runInContext(script.slice(0, script.lastIndexOf("installEvents();")), context);
  vm.runInContext("renderSummary = () => {}; renderCharts = async () => {}; scheduleSave = () => {};", context);
  const functions = vm.runInContext("({state, extendDateRanges, resolveFollowing, loadAnalysis, selectAllDates, setFollowLatest, applyDateRange, applyQuickRange, renderUpdateSummary, listedContacts, loadContacts, chooseContact, changeIgnoredWord, renderTrend, pollStatus})", context);
  Object.assign(functions.state, {
    account: "synthetic_account", username: "synthetic_user", dataUsername: "synthetic_user",
    status: {today: "2026-10-07", active: {valid: true}},
    dates: dates("2026-10-02"), data: available("2026-10-02"),
    preferences: {remember: {theme: false, contact: false, dates: false, viewports: false}, accounts: {}},
  });
  const requests = [], replies = [];
  context.fetch = async (url, options) => {
    requests.push({url, body: options.body ? JSON.parse(options.body) : null});
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    assert.ok(reply, "Unexpected extra API request");
    return {ok: true, json: async () => reply};
  };
  return {...functions, context, element, requests, replies};
}

test("更新只延长停在旧末尾的日期与视图，不改历史范围", () => {
  const h = setup();
  h.state.dates.heatmap.end = "2026-09-20";
  const viewports = {
    daily: ["2026-09-01", "2026-10-02T23:59:59.999Z"],
    cumulative: ["2026-09-01", "2026-10-02T23:59:59.999Z"],
    hourly: ["2026-09-03", "2026-10-02T23:59:59.999Z"],
  };
  const before = plain(h.state.dates);
  const following = {global: true, daily: true, cumulative: true, hourly: true, heatmap: false};
  const result = h.extendDateRanges(h.state.dates, viewports, following, "2026-10-07");
  assert.equal(result.changed, true);
  for (const name of ["global", "daily", "cumulative", "hourly"]) assert.equal(result.dates[name].end, "2026-10-07");
  assert.equal(result.dates.heatmap.end, "2026-09-20");
  assert.deepEqual(plain(result.viewports.daily), ["2026-09-01T00:00:00.000Z", "2026-10-07T23:59:59.999Z"]);
  assert.deepEqual(plain(result.viewports.cumulative), plain(result.viewports.daily));
  assert.deepEqual(plain(result.viewports.hourly), ["2026-09-08T00:00:00.000Z", "2026-10-07T23:59:59.999Z"]);
  assert.deepEqual(plain(h.state.dates), before);
  assert.equal(viewports.daily[0], "2026-09-01");
  const historical = {daily: ["2026-09-02", "2026-09-15"]};
  assert.deepEqual(plain(h.extendDateRanges(h.state.dates, historical, following, "2026-10-07").viewports), historical);
  assert.equal(h.extendDateRanges(h.state.dates, {}, following, "2026-10-02").changed, false);
});

test("更新后重新请求新范围统计，并限制截止日期不超过今天", async () => {
  const h = setup();
  h.state.dates.hourly.end = "2026-09-20";
  h.replies.push(available("2026-10-08"), available("2026-10-08"));
  await h.loadAnalysis();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[0].body.global.end, "2026-10-02");
  assert.equal(h.requests[1].body.global.end, "2026-10-07");
  assert.equal(h.requests[1].body.charts.hourly.end, "2026-09-20");
  assert.equal(h.state.dates.daily.end, "2026-10-07");
  assert.equal(h.element("global-end").value, "2026-10-07");
  assert.equal(h.state.loadingAnalysis, false);

  const different = setup();
  different.state.username = "synthetic_other_user";
  different.replies.push(available("2026-10-07"));
  await different.loadAnalysis();
  assert.equal(different.requests.length, 1);
  assert.equal(different.state.dates.global.end, "2026-10-02");
});

test("全选统一日期同步各图，本图全选只更新本图并展开完整视图", async () => {
  const h = setup();
  h.state.data = available("2026-10-08");
  h.replies.push(available("2026-10-08"));
  await h.selectAllDates("global");
  assert.deepEqual(plain(h.state.dates), dates("2026-10-07"));
  assert.deepEqual(plain(h.state.viewports.daily), ["2026-09-01", "2026-10-07T23:59:59.999"]);
  assert.deepEqual(plain(h.state.viewports.hourly), plain(h.state.viewports.daily));
  assert.deepEqual(plain(h.state.viewports.cumulative), plain(h.state.viewports.daily));

  const specific = setup();
  specific.state.dates = dates("2026-09-20");
  specific.replies.push(available("2026-10-02"));
  await specific.selectAllDates("daily");
  assert.equal(specific.requests[0].body.charts.daily.end, "2026-10-02");
  for (const name of ["global", "cumulative", "hourly", "heatmap"]) assert.equal(specific.state.dates[name].end, "2026-09-20");
  assert.deepEqual(plain(specific.state.viewports.daily), ["2026-09-01", "2026-10-02T23:59:59.999"]);
});

test("快捷日期同步统一范围和图表", async () => {
  const h = setup();
  h.replies.push(available("2026-10-02"));
  await h.applyQuickRange(7);
  assert.equal(h.state.dates.global.start, "2026-09-26");
  assert.equal(h.state.dates.daily.start, "2026-09-26");
  assert.equal(h.state.dates.hourly.end, "2026-10-02");
  assert.equal(h.state.followLatest.global, false);
  assert.deepEqual(plain(h.state.viewports.daily), ["2026-09-26", "2026-10-02T23:59:59.999"]);

  const clamped = setup();
  clamped.replies.push(available("2026-10-02"));
  await clamped.applyQuickRange(90);
  assert.equal(clamped.state.dates.global.start, "2026-09-01");
});

test("更新摘要说明新增数量、记录截止和复制时间", () => {
  const h = setup();
  h.state.status.active.copied_at = "2026-10-02T12:30:00";
  h.state.updateBaseline = {username: "synthetic_user", count: 2, last: "2026-09-01"};
  const data = available("2026-10-07");
  data.available.count = 5;
  h.renderUpdateSummary(data);
  const text = h.element("update-summary").textContent;
  assert.match(text, /当前联系人新增 3 条/);
  assert.match(text, /记录截止 2026-10-07/);
  assert.match(text, /副本复制于 2026-10-02 12:30/);
});

test("新范围请求失败或被更新请求替代时不提交旧响应", async () => {
  const h = setup();
  const before = plain(h.state.dates);
  h.replies.push(available("2026-10-07"), new Error("synthetic request failure"));
  await h.loadAnalysis();
  assert.deepEqual(plain(h.state.dates), before);
  assert.equal(h.state.data.available.last, "2026-10-02");
  assert.equal(h.element("message").textContent, "synthetic request failure");

  const stale = setup();
  let finish;
  stale.context.fetch = () => new Promise(resolve => { finish = resolve; });
  const pending = stale.loadAnalysis();
  stale.state.analysisSerial++;
  finish({ok: true, json: async () => available("2026-10-07")});
  await pending;
  assert.equal(stale.state.data.available.last, "2026-10-02");
  assert.equal(stale.state.dates.global.end, "2026-10-02");
});

test("高活跃使用独立形状图例，隐藏状态与说明随重绘保留", async () => {
  const h = setup();
  const data = {bounds: ["2026-09-01", "2026-10-02T23:59:59.999"],
    dates: ["2026-09-01", "2026-10-02"], counts: {"我": [1, 2], "对方": [2, 3], "总计": [3, 5]},
    period: {start: "2026-09-01", end: "2026-10-02", days: 32, message_count: 8}};
  h.state.data.charts = {daily: data};
  await h.renderTrend("daily", data);
  const gd = h.element("daily-chart");
  assert.equal(gd.traces.length, 3);
  assert.equal(gd.layout.shapes[0].name, "高活跃");
  assert.equal(gd.layout.shapes[0].showlegend, true);
  gd.handlers.plotly_relayout({"shapes[0].visible": "legendonly"});
  assert.equal(h.state.activityVisible, false);
  assert.equal(h.element("activity-note").hidden, true);
  await h.renderTrend("daily", data);
  assert.equal(gd.layout.shapes[0].visible, "legendonly");
  gd.handlers.plotly_relayout({"shapes[0].visible": true});
  assert.equal(h.state.activityVisible, true);
  assert.equal(h.element("activity-note").hidden, false);
  assert.match(h.element("activity-note").textContent, /32 天/);
});

test("日历按周一对齐，补齐空白日，保留闰日且不越过最后一条记录", () => {
  const {calendarCells} = setup().context;
  const grid = calendarCells(2024, {"2024-02-29": 30}, "2023-12-31", "2024-03-01");
  assert.equal(grid.cells.length, 61);
  assert.deepEqual(plain(grid.cells[0]), {day: "2024-01-01", count: 0, row: 2, column: 2});
  assert.deepEqual(plain(grid.cells[59]), {day: "2024-02-29", count: 30, row: 5, column: 10});
  assert.equal(grid.cells.at(-1).day, "2024-03-01");
  const leap = calendarCells(2012, {}, "2012-01-01", "2012-12-31");
  assert.equal(leap.weeks, 54);
  assert.equal(leap.cells.at(-1).column, 55);
});

test("两张折线点击当前点只取当天，切换日期后不沿用旧点或覆盖筛选", async () => {
  const h = setup();
  const datesBefore = plain(h.state.dates);
  h.state.data.charts = {};
  for (const name of ["daily", "cumulative"]) {
    const series = {bounds: ["2026-09-01", "2026-09-02T23:59:59.999"],
      dates: ["2026-09-01", "2026-09-02"], counts: {"我": [1, 2], "对方": [1, 1], "总计": [2, 3]}};
    h.state.data.charts[name] = series;
    await h.renderTrend(name, series);
    const gd = h.element(name + "-chart");
    h.state.data.charts[name] = {...series, dates: ["2026-09-02"]};
    await h.renderTrend(name, h.state.data.charts[name]);
    h.replies.push({metrics: {total: 0}});
    await gd.handlers.plotly_click({points: [{pointNumber: 0}]});
    assert.deepEqual(h.requests.at(-1).body, {username: "synthetic_user", day: "2026-09-02"});
    assert.match(h.element("day-status").textContent, /没有可读取/);
    assert.equal(h.element("day-content").hidden, true);
    h.element("day-dialog").close();
  }
  assert.deepEqual(plain(h.state.dates), datesBefore);
  assert.equal(h.requests.length, 2);
});

test("日历切年保留历史选择，点击里程碑展示当天的数量、字数和小时分布", async () => {
  const h = setup();
  let index = 0;
  h.context.document.createElement = () => {
    const node = h.element("node" + index++);
    node.append = (...children) => node.children.push(...children);
    node.addEventListener = node.on;
    return node;
  };
  h.context.Option = class { constructor(text, value) { this.value = value; } };
  for (const id of ["calendar-year", "calendar-grid", "milestones"]) {
    const node = h.element(id);
    node.append = child => node.children.push(child);
  }
  const grid = h.element("calendar-grid");
  grid.querySelector = () => grid.children.find(child => child.tabIndex === 0);
  grid.parentElement = {clientWidth: 900};
  const history = {days: {"2024-12-31": 3, "2025-01-02": 1},
    milestones: [{target: 1, date: "2024-12-31"}, {target: 1000, date: null}]};
  h.context.renderHistory(history);
  const year = h.element("calendar-year");
  assert.equal(year.value, "2025");
  assert.match(h.element("calendar-summary").textContent, /1 条消息/);
  year.value = "2024";
  h.context.renderHistory(history);
  assert.equal(year.value, "2024");
  assert.equal(grid.querySelector().title, "2024-12-31 · 3 条消息");
  const [first, pending] = h.element("milestones").children;
  assert.equal(pending.disabled, true);
  h.context.metric = (id, cards) => { h.element(id).cards = cards; };
  h.context.table = (id, columns, rows) => { h.element(id).rows = rows; };
  const hours = Array(24).fill(0);
  hours[23] = 3;
  const chars = {chinese_chars: 5, all_chars: 6};
  h.replies.push({metrics: {total: 3, mine: 2, other: 0}, hours, types: [{"消息类型": "文字"}],
    characters: {total: chars, me: chars, other: {chinese_chars: 0, all_chars: 0}}});
  await first.handlers.click();
  assert.equal(h.requests[0].body.day, "2024-12-31");
  assert.equal(h.element("day-content").hidden, false);
  assert.match(h.element("day-note").textContent, /1 条系统/);
  assert.match(h.element("day-metrics").cards[0][2], /5 个汉字 · 6 个字符/);
  assert.deepEqual(h.element("day-hours").traces[0].y, hours);
  assert.equal(h.element("day-types").rows[0]["消息类型"], "文字");
});

test("累计图使用直线、默认完整显示，缩放和主题不改变累计值", async () => {
  const h = setup();
  const data = {bounds: ["2026-09-01", "2026-10-02T23:59:59.999"],
    dates: ["2026-09-01", "2026-09-02", "2026-10-02"],
    counts: {"我": [1, 1, 2], "对方": [1, 1, 2], "总计": [2, 2, 4]}};
  await h.renderTrend("cumulative", data);
  const gd = h.element("cumulative-chart");
  assert.deepEqual(gd.traces.map(trace => trace.name), ["我", "对方", "总计"]);
  assert.ok(gd.traces.every(trace => trace.line.shape === "linear"));
  assert.equal(gd.layout.yaxis.title.text, "累计消息数量");
  assert.equal(gd.layout.xaxis.minallowed, data.bounds[0]);
  assert.equal(gd.layout.xaxis.maxallowed, data.bounds[1]);
  assert.deepEqual(gd.layout.xaxis.range, ["2026-09-01T00:00:00.000Z", "2026-10-02T23:59:59.999Z"]);
  assert.equal(gd.layout.shapes, undefined);
  gd.layout.xaxis.range = ["2026-09-15", "2026-10-02T23:59:59.999"];
  gd.handlers.plotly_relayout({"xaxis.range": gd.layout.xaxis.range});
  assert.equal(h.state.viewports.cumulative[0], "2026-09-15T00:00:00.000Z");
  assert.equal(h.state.viewports.daily, undefined);
  h.context.document.documentElement.dataset.theme = "dark";
  await h.renderTrend("cumulative", data);
  assert.equal(gd.layout.paper_bgcolor, "#151a18");
  assert.deepEqual(gd.traces[2].y, [2, 2, 4]);
  assert.equal(gd.layout.xaxis.range[0], "2026-09-15T00:00:00.000Z");
  assert.equal(h.requests.length, 0);
});

test("首次轮询即已完成的更新也加载新分析，同一任务仅加载一次", async () => {
  const h = setup();
  h.state.contacts = [{username: "synthetic_user"}];
  const calls = [];
  h.context.reloadContacts = preserve => { calls.push(preserve); };
  vm.runInContext("renderStatus = status => { state.status = status; state.busy = status.task?.state === 'running'; }; loadContacts = async preserve => reloadContacts(preserve);", h.context);
  const complete = {active: {valid: true, account: "synthetic_account"},
    task: {id: "refresh-fixture", action: "refresh", state: "complete"}};
  h.replies.push(complete, complete, {...complete, task: {...complete.task, id: "failed-fixture", state: "failed", error: "synthetic failure"}});
  await h.pollStatus();
  await h.pollStatus();
  await h.pollStatus();
  assert.deepEqual(calls, [true]);
  assert.equal(h.element("message").textContent, "synthetic failure");

  // 换账号时清除旧联系人的末尾日期，避免对新账号应用旧记录范围。
  const changed = setup();
  changed.context.reloadContacts = () => {};
  vm.runInContext("renderStatus = status => { state.status = status; }; loadContacts = async () => reloadContacts();", changed.context);
  changed.replies.push({...complete, active: {valid: true, account: "synthetic_other_account"}});
  await changed.pollStatus();
  assert.equal(changed.state.data, null);
  assert.equal(changed.state.dataUsername, "");
});

test("记住跟随后重启仍延长，显式关闭的旧末尾保持固定", async () => {
  const h = setup();
  h.state.data = null; h.state.dataUsername = "";
  h.state.followLatest = {global: true, daily: false, hourly: true, heatmap: true};
  h.replies.push(available("2026-10-07"), available("2026-10-07"));
  await h.loadAnalysis();
  assert.equal(h.state.dates.global.end, "2026-10-07");
  assert.equal(h.state.dates.daily.end, "2026-10-02");
  assert.equal(h.element("follow-global").checked, true);
  assert.equal(h.element("follow-daily").checked, false);
  assert.deepEqual(plain(h.resolveFollowing(dates("2026-09-20"), {}, "2026-10-02")),
    {global: false, daily: false, cumulative: false, hourly: false, heatmap: false});
});

test("关闭统一跟随同步各图，手动修改本图截止日期只关闭本图", async () => {
  const h = setup();
  h.setFollowLatest("global", false);
  assert.ok(Object.values(h.state.followLatest).every(value => value === false));
  h.replies.push(available("2026-10-07"));
  await h.loadAnalysis();
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.dates.global.end, "2026-10-02");
  h.state.followLatest.global = true;
  h.replies.push(available("2026-10-07"), available("2026-10-07"));
  await h.applyDateRange("daily", "2026-09-01", "2026-09-20");
  assert.equal(h.state.followLatest.daily, false);
  assert.equal(h.state.followLatest.global, true);
  assert.equal(h.state.dates.daily.end, "2026-09-20");
});

test("联系人按记录筛选与最近时间排序，搜索仍匹配昵称和微信号", () => {
  const h = setup();
  h.state.contacts = [
    {username: "older", display_name: "A", nick_name: "小明", wechat_id: "old-id", has_messages: true, last_message_time: "2026-09-01T12:00:00"},
    {username: "recent", display_name: "B", has_messages: true, last_message_time: "2026-10-07T12:00:00"},
    {username: "empty", display_name: "C", has_messages: false, last_message_time: ""},
  ];
  assert.deepEqual(plain(h.listedContacts()).map(item => item.username), ["recent", "older"]);
  assert.equal(h.listedContacts("小明")[0].username, "older");
  assert.equal(h.listedContacts("old-id")[0].username, "older");
  h.state.contactList = {only_with_messages: false, sort: "name"};
  assert.deepEqual(plain(h.listedContacts()).map(item => item.username), ["older", "recent", "empty"]);
});

test("切换联系人分析失败时清空旧联系人图表", async () => {
  const h = setup();
  h.state.username = "synthetic_other_user";
  h.state.dataUsername = "synthetic_user";
  h.state.data = available("2026-10-02");
  h.replies.push(new Error("synthetic failure"));
  await h.loadAnalysis();
  assert.equal(h.state.data, null);
  assert.equal(h.state.dataUsername, "");
  assert.equal(h.element("analysis-content").hidden, true);
  assert.equal(h.element("message").textContent, "synthetic failure");
});

test("空通讯录加载完成后不再持续轮询联系人接口", async () => {
  const h = setup();
  const calls = [];
  h.context.reloadContacts = preserve => { calls.push(preserve); };
  vm.runInContext("renderStatus = status => { state.status = status; state.busy = false; }; loadContacts = async preserve => reloadContacts(preserve);", h.context);
  h.state.contacts = [];
  h.state.contactsLoaded = true;
  h.replies.push({active: {valid: true, account: "synthetic_account"}, task: null});
  await h.pollStatus();
  assert.deepEqual(calls, []);
});

test("全部好友都无记录时仍显示筛选控件，可以切回全部通讯录", async () => {
  const h = setup();
  const contacts = [{username: "synthetic_empty", display_name: "测试", has_messages: false, last_message_time: ""}];
  h.replies.push({contacts});
  await h.loadContacts();
  assert.equal(h.element("analysis").hidden, false);
  assert.equal(h.element("analysis-content").hidden, true);
  h.state.contactList.only_with_messages = false;
  h.replies.push({contacts}, {...available("2026-10-07"), empty: true});
  await h.loadContacts(true);
  assert.equal(h.state.username, "synthetic_empty");
  assert.equal(h.element("analysis-content").hidden, false);
});

test("忽略词写入本机后刷新排行，请求失败时保留原忽略词", async () => {
  const h = setup();
  vm.runInContext("renderIgnoredWords = () => {};", h.context);
  h.replies.push({ignored_words: ["晚安"]}, {...available("2026-10-02"), ignored_words: ["晚安"]});
  await h.changeIgnoredWord("晚安", true);
  assert.equal(h.requests[0].url, "/api/words/ignored");
  assert.deepEqual(h.requests[0].body, {word: "晚安", ignored: true});
  assert.deepEqual(plain(h.state.preferences.ignored_words), ["晚安"]);
  h.replies.push(new Error("synthetic save failure"));
  await h.changeIgnoredWord("晚安", false);
  assert.deepEqual(plain(h.state.preferences.ignored_words), ["晚安"]);
  assert.equal(h.state.wordBusy, false);
});

test("刚修改跟随开关便切换好友时，先保存上一位好友的设置", async () => {
  const h = setup();
  h.state.followLatest = {global: false, daily: false, hourly: true, heatmap: true};
  h.state.saveTimer = 1;
  h.replies.push(h.state.preferences, available("2026-10-02"));
  await h.chooseContact("synthetic_other_user");
  assert.equal(h.requests[0].url, "/api/preferences");
  assert.equal(h.requests[0].body.username, "synthetic_user");
  assert.equal(h.requests[0].body.follow_latest.global, false);
  assert.equal(h.requests[1].body.username, "synthetic_other_user");
  assert.equal(h.state.saveTimer, null);
});
