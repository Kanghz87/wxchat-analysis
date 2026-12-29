"use strict";

// 仅用 Node 内置模块检查网页状态逻辑；无浏览器、npm 或真实聊天数据。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const script = fs.readFileSync(path.join(__dirname, "../web/static/app.js"), "utf8");
const dependencies = ["dates", "charts", "contacts", "history"].map(name =>
  fs.readFileSync(path.join(__dirname, "../web/static", name + ".js"), "utf8"));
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
  for (const dependency of dependencies) vm.runInContext(dependency, context);
  vm.runInContext(script.slice(0, script.lastIndexOf("installEvents();")), context);
  const {renderSummary, renderCharts} = context;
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
  return {...functions, context, element, requests, replies, renderSummary, renderCharts};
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

test("更新后只请求一次概况，传递各自的跟随状态并限制截止日期不超过今天", async () => {
  const h = setup();
  h.state.dates.hourly.end = "2026-09-20";
  h.replies.push(available("2026-10-08"));
  await h.loadAnalysis();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].body.account, h.state.account);
  assert.equal(h.requests[0].body.global.end, "2026-10-02");
  assert.equal(h.requests[0].body.follow_latest.global, true);
  assert.equal(h.requests[0].body.follow_latest.hourly, false);
  assert.equal(h.state.dates.hourly.end, "2026-09-20");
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

test("单图日期只请求和渲染对应图表，不影响日历、最长正文或其他视图", async () => {
  const h = setup();
  const drawn = [];
  const charts = Object.fromEntries(scopes.slice(1).map(name => [name, {count: 4}]));
  const old = {...available("2026-10-02"), charts, data_version: "v1", history: {days: {}}, metrics: {total: 4}};
  h.state.data = old;
  h.state.viewports.hourly = ["2026-09-02", "2026-09-10"];
  h.element("longest-panel").open = true;
  Object.assign(h.context, {
    renderCharts: h.renderCharts, renderTrend: async name => drawn.push(name),
    renderHeatmap: async () => drawn.push("heatmap"), renderHourly: async () => drawn.push("hourly"),
    renderSummary: () => drawn.push("summary"),
  });
  for (const name of scopes.slice(1)) {
    h.replies.push({charts: {[name]: {count: 2}}});
    await h.applyDateRange(name, "2026-09-01", "2026-09-20");
    const body = h.requests.at(-1).body;
    assert.equal(body.part, "chart");
    assert.equal(body.chart, name);
    assert.equal(body.data_version, "v1");
    assert.deepEqual(Object.keys(body.charts), [name]);
    assert.deepEqual(drawn.splice(0), [name]);
    assert.equal(h.state.data, old);
    assert.equal(h.state.data.charts[name].count, 2);
    assert.equal(h.state.dates.global.end, "2026-10-02");
    assert.equal(h.element("longest-panel").open, true);
    if (name === "daily") assert.deepEqual(plain(h.state.viewports.hourly), ["2026-09-02", "2026-09-10"]);
  }
  h.replies.push({charts: {daily: {count: 4}}});
  await h.setFollowLatest("daily", true);
  assert.equal(h.requests.length, 5);
  assert.equal(h.requests.at(-1).body.follow_latest.daily, true);
  assert.equal(h.state.dates.daily.end, "2026-10-02");
  assert.equal(h.state.dates.heatmap.end, "2026-09-20");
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
  h.replies.push(new Error("synthetic request failure"));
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

test("无效的统一和单图日期恢复到各自的有效范围，不请求分析", () => {
  const h = setup();
  h.state.dates.daily = {start: "2026-09-12", end: "2026-09-20"};
  h.state.followLatest.global = true;
  const controls = ["global", "daily"].map(range => ({dataset: {range},
    addEventListener(name, handler) { this[name] = handler; }}));
  h.context.document.querySelectorAll = selector => selector === ".date-controls" ? controls : [];
  h.context.installDateEvents();
  h.context.updateDateInputs();
  const saved = plain(h.state.dates);
  for (const control of controls) {
    const name = control.dataset.range;
    h.element(name + "-start").min = "1970-01-01";
    for (const [field, value] of [["start", "2026-10-03"], ["end", ""], ["end", "2026-10-08"], ["start", "1969-12-31"]]) {
      h.element(name + "-" + field).value = value;
      control.change();
      assert.equal(h.element(name + "-start").value, saved[name].start);
      assert.equal(h.element(name + "-end").value, saved[name].end);
    }
  }
  assert.equal(h.element("follow-global").checked, true);
  assert.deepEqual(plain(h.state.dates), saved);
  assert.equal(h.requests.length, 0);
});

test("统一或独立筛选失败时恢复之前的日期、跟随和缩放", async () => {
  const h = setup();
  h.state.data.charts = {daily: {count: 7}};
  h.state.followLatest = {global: true, daily: true, hourly: false};
  h.state.viewports.daily = ["2026-09-10", "2026-09-12"];
  const original = h.state.data;
  h.element("daily-end").value = "2026-09-05";
  h.replies.push(new Error("mock"), new Error("mock"), new Error("mock"));
  await h.applyDateRange("daily", "2026-09-01", "2026-09-05");
  assert.equal(h.requests[0].body.part, "chart");
  assert.equal(h.state.data.charts.daily.count, 7);
  assert.equal(h.element("daily-end").value, "2026-10-02");
  await h.applyQuickRange(7);
  assert.deepEqual(plain(h.state.dates), dates("2026-10-02"));
  assert.equal(h.element("global-start").value, "2026-09-01");
  assert.equal(h.element("follow-global").checked, true);
  assert.deepEqual(plain(h.state.viewports.daily), ["2026-09-10", "2026-09-12"]);
  await h.setFollowLatest("hourly", true);
  assert.equal(h.element("follow-hourly").checked, false);
  assert.equal(h.state.data, original);
});

test("小时图首次绘制不重复更新柱高，缩放和换主题保留可见统计", async () => {
  const h = setup();
  const gd = h.element("hourly-chart");
  gd.addEventListener = h.context.document.addEventListener = () => {};
  const updates = [];
  h.context.Plotly.restyle = (_, change) => updates.push(change.y[0]);
  const data = {dates: ["2026-09-01", "2026-09-02", "2026-09-03"],
    bounds: ["2026-09-01", "2026-09-03T23:59:59.999"], counts: {"总计": [1, 2, 4]},
    hours: [1, 2, 4].map(count => [count, ...Array(23).fill(0)])};
  h.state.data.charts = {hourly: data};
  await h.context.renderHourly(data);
  assert.equal(gd.traces[0].y[0], 7);
  assert.equal(gd.dataset.count, 7);
  assert.equal(updates.length, 0);
  gd.layout.xaxis2.range = ["2026-09-02", data.bounds[1]];
  gd.handlers.plotly_relayout({"xaxis2.range": gd.layout.xaxis2.range});
  assert.equal(updates[0][0], 6);
  assert.equal(gd.dataset.start, "2026-09-02");
  assert.equal(h.state.viewports.hourly[0], "2026-09-02T00:00:00.000Z");
  h.context.document.documentElement.dataset.theme = "dark";
  await h.context.renderHourly(data);
  assert.equal(gd.traces[0].y[0], 6);
  assert.equal(gd.dataset.count, 6);
  assert.equal(updates.length, 1);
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

test("轮询和任务进度不重建数据库列表，文件状态变化保留展开选择", () => {
  const h = setup();
  h.context.document.createElement = tag => ({tag});
  const status = {today: "2026-10-07", active: {valid: true, databases: ["demo.db"]},
    pending: {path: "pending", source: "synthetic", stage: "copied", files: ["demo.db"], keys: {"demo.db": false}},
    task: null};
  h.context.renderStatus(status);
  const details = h.element("pending-details");
  details.open = true;
  const databases = h.element("database-list").children;
  const pending = h.element("pending-list").children;
  h.context.renderStatus(plain(status));
  const task = {action: "extract", state: "running", messages: ["合成进度"]};
  h.context.renderStatus({...plain(status), task});
  assert.equal(h.element("task-progress").textContent, "合成进度");
  assert.equal(h.element("database-list").children, databases);
  assert.equal(h.element("pending-list").children, pending);
  assert.equal(details.open, true);
  const updated = plain(status);
  updated.pending.keys["demo.db"] = true;
  h.context.renderStatus(updated);
  assert.match(h.element("pending-list").children[1].textContent, /已验证/);
  assert.equal(details.open, true);
  assert.equal(h.element("decrypt").disabled, false);
  h.context.renderStatus({...updated, pending: null});
  assert.equal(h.element("pending-status").hidden, true);
  assert.equal(h.element("pending-list").children.length, 0);
  assert.equal(details.open, false);
});

test("跨天时等正在运行的任务结束后重新读取联系人和可用日期", async () => {
  const h = setup();
  h.state.contactsLoaded = true;
  h.state.contacts = [{username: "synthetic_user", has_messages: false}];
  h.state.username = "";
  h.state.data = null;
  const status = {today: "2026-10-08", active: {valid: true, account: h.state.account}, task: null};
  h.replies.push({...status, task: {state: "running", action: "verify", messages: []}}, status,
    {contacts: [{username: "synthetic_user", has_messages: true}]}, available("2026-10-08"), status);
  await h.pollStatus();
  assert.equal(h.requests.length, 1);
  await h.pollStatus();
  await h.pollStatus();
  assert.deepEqual(h.requests.map(request => request.url),
    ["/api/status", "/api/status", "/api/contacts?account=synthetic_account", "/api/analysis", "/api/status"]);
  assert.equal(h.state.data.available.last, "2026-10-08");
});

test("首次轮询即已完成的更新也加载新分析，同一任务仅加载一次", async () => {
  const h = setup();
  h.state.contacts = [{username: "synthetic_user"}];
  h.state.contactsLoaded = true;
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
  h.replies.push(available("2026-10-07"));
  await h.loadAnalysis();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].body.follow_latest.daily, false);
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
  h.replies.push(available("2026-10-07"));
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

test("切换到群聊后可以搜索群名，趋势和发言榜显示群成员，切回好友清空榜单", async () => {
  const h = setup();
  const group = {username: "team@chatroom", display_name: "小组", label: "小组 · 演示群", has_messages: true};
  h.replies.push({contacts: [group]}, available("2026-10-02"));
  await h.context.switchConversation(true);
  assert.equal(h.requests[0].url, "/api/contacts?account=synthetic_account&kind=group");
  assert.equal(h.requests[1].body.username, group.username);
  for (const query of ["演示群", "小组", "team"]) assert.equal(h.listedContacts(query)[0].username, group.username);
  assert.equal(h.element("select-groups")["aria-pressed"], "true");
  const daily = {bounds: ["2026-09-01", "2026-10-02T23:59:59.999"],
    dates: ["2026-09-01", "2026-10-02"], counts: {"我": [1, 2], "对方": [2, 3], "总计": [3, 5]}};
  h.state.data.charts = {daily};
  await h.renderTrend("daily", daily);
  const trace = h.element("daily-chart").traces[1];
  assert.equal(trace.name, "其他成员");
  assert.match(trace.hovertemplate, /其他成员/);
  h.context.table = (target, columns, rows) => { h.element(target).rows = rows; };
  const stats = {speakers: 11, ranking: Array.from({length: 11}, (_, i) => ({"排名": i + 1}))};
  h.context.renderMembers(stats);
  assert.equal(h.element("member-count").textContent, "发言人数 11 人");
  assert.equal(h.element("member-table").rows.length, 10);
  assert.equal(h.element("member-toggle").hidden, false);
  h.state.membersExpanded = true;
  h.context.renderMembers(stats);
  assert.equal(h.element("member-table").rows.length, 11);
  h.replies.push({contacts: []});
  await h.context.switchConversation(false);
  assert.equal(h.element("group-members").hidden, true);
  assert.equal(h.element("member-link").hidden, true);
  assert.equal(h.element("analysis").hidden, false);
  assert.equal(h.state.username, "");
  assert.equal(h.context.otherLabel(), "对方");
});

test("群聊列表加载期间轮询不重复请求，切回好友后忽略迟到的群列表", async () => {
  const h = setup();
  const fetch = h.context.fetch;
  let resolveGroups, calls = 0;
  h.context.fetch = (url, options) => {
    if (!url.includes("kind=group")) return fetch(url, options);
    calls++;
    assert.equal(calls, 1);
    return new Promise(resolve => { resolveGroups = resolve; });
  };
  const pending = h.context.switchConversation(true);
  h.replies.push({active: {valid: true, account: h.state.account}, today: h.state.status.today});
  await h.pollStatus();
  assert.equal(calls, 1);
  h.replies.push({contacts: [{username: "friend", has_messages: true}]}, available("2026-10-02"));
  await h.context.switchConversation(false);
  resolveGroups({ok: true, json: async () => ({contacts: [{username: "slow@chatroom", has_messages: true}]})});
  await pending;
  assert.equal(h.state.username, "friend");
  assert.equal(h.state.contacts[0].username, "friend");
  assert.equal(h.state.loadingContacts, false);
});

test("记住群聊后重新打开页面直接加载上次选择的群", async () => {
  const h = setup();
  h.state.account = "";
  h.state.preferences.remember.contact = true;
  h.state.preferences.accounts.synthetic_account = {selected_contact: "team@chatroom"};
  h.replies.push({active: {valid: true, account: "synthetic_account"}, today: h.state.status.today},
    {contacts: [{username: "another@chatroom", has_messages: true}, {username: "team@chatroom", has_messages: true}]},
    available("2026-10-02"));
  await h.pollStatus();
  assert.equal(h.state.groupMode, true);
  assert.match(h.requests[1].url, /kind=group/);
  assert.equal(h.state.username, "team@chatroom");
});

test("更改排序或名单筛选在本地完成，只有当前好友被筛除才重新分析", async () => {
  const h = setup();
  h.state.contacts = [{username: "synthetic_user", display_name: "B", has_messages: false},
    {username: "other", display_name: "A", has_messages: true}];
  h.state.contactList = {only_with_messages: false, sort: "name"};
  await h.context.selectFromContacts(true);
  assert.equal(h.listedContacts()[0].username, "other");
  assert.equal(h.state.username, "synthetic_user");
  assert.equal(h.requests.length, 0);
  h.state.contactList.only_with_messages = true;
  h.replies.push(available("2026-10-02"));
  await h.context.selectFromContacts(true);
  assert.equal(h.state.username, "other");
  h.state.contactList.only_with_messages = false;
  await h.context.selectFromContacts(true);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].body.part, "overview");
});

test("切换联系人后等待请求期间不显示上一位的分析和记录范围", async () => {
  const h = setup();
  h.state.contacts = [{username: "second", display_name: "第二位"}];
  h.element("available-range").textContent = "上一位的记录范围";
  h.element("longest-panel").open = true;
  let finish;
  h.context.fetch = () => new Promise(resolve => { finish = resolve; });
  const pending = h.chooseContact("second");
  assert.equal(h.element("contact-search").value, "第二位");
  assert.equal(h.element("available-range").textContent, "");
  assert.equal(h.element("analysis-content").hidden, true);
  assert.equal(h.element("longest-panel").open, false);
  assert.equal(h.state.data, null);
  finish({ok: true, json: async () => available("2026-10-02")});
  await pending;
  assert.equal(h.element("analysis-content").hidden, false);
  assert.equal(h.state.dataUsername, "second");
});

test("完整校验失败后清空旧分析，并阻止在途请求重新显示", async () => {
  const h = setup();
  h.state.contacts = [{username: "synthetic_user"}];
  let finish;
  const fetch = h.context.fetch;
  h.context.fetch = () => new Promise(resolve => { finish = resolve; });
  const pending = h.loadAnalysis();
  h.context.fetch = fetch;
  h.replies.push({active: {valid: false, error: "合成校验失败", account: ""},
    task: {action: "verify", state: "failed", id: "verify1", error: "合成校验失败", messages: []}});
  await h.pollStatus();
  finish({ok: true, json: async () => available("2026-10-07")});
  await pending;
  assert.equal(h.element("database-badge").textContent, "校验失败");
  assert.equal(h.element("verify").disabled, false);
  assert.equal(h.element("analysis").hidden, true);
  assert.equal(h.state.contacts.length, 0);
  assert.equal(h.state.data, null);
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

test("概况不等待分词，切换日期复用文字统计，展开才取最长正文", async () => {
  const h = setup();
  const rendered = [], calendars = [];
  Object.assign(h.context, {
    renderSummary: h.renderSummary, renderHistory: history => calendars.push(history), renderIgnoredWords: () => {},
    metric: () => {}, table: (id, columns, rows) => { h.element(id).rows = rows; },
    renderTextStatistics: stats => rendered.push(stats),
  });
  const overview = {...available("2026-10-02"), metrics: {}, references: {}, types: [], warnings: [],
    charts: Object.fromEntries(scopes.slice(1).map(name => [name, {count: 1}])),
    data_version: "v1", longest_count: 1};
  let finish;
  const fetch = h.context.fetch;
  h.context.fetch = (url, options) => JSON.parse(options.body).part === "text"
    ? new Promise(resolve => { finish = resolve; }) : fetch(url, options);
  const history = {days: {"2026-10-02": 1}};
  h.replies.push({...overview, history}, {...overview});
  await h.loadAnalysis();
  assert.equal(h.requests[0].body.part, "overview");
  assert.equal(h.state.loadingAnalysis, false);
  assert.equal(h.state.textLoading, true);
  assert.equal(h.element("longest-count").textContent, "1 条");
  const initial = finish;
  await h.applyQuickRange(7);
  assert.equal(finish, initial);
  assert.equal(h.requests[1].body.history_version, "v1");
  assert.equal(h.state.data.history, history);
  assert.deepEqual(calendars, [history]);
  assert.equal(h.requests.length, 2);
  h.element("longest-panel").open = true;
  h.replies.push({longest: [{"内容": "合成示例"}]});
  await h.context.loadLongest();
  assert.deepEqual(h.requests[2].body, {username: "synthetic_user", part: "longest", data_version: "v1",
    global: {start: "2026-09-26", end: "2026-10-02"}});
  assert.equal(h.element("longest-table").rows[0]["内容"], "合成示例");
  finish({ok: true, json: async () => ({text_stats: {words: []}, ignored_words: []})});
  await new Promise(setImmediate);
  assert.equal(rendered.length, 1);
  assert.equal(h.state.textLoading, false);
  h.element("longest-panel").open = false;
  h.context.fetch = fetch;
  h.replies.push({...overview, data_version: "v2", history: {days: {}}}, {text_stats: {words: []}, ignored_words: []});
  await h.loadAnalysis();
  assert.equal(calendars.length, 2);
});

test("连续切换好友时只发送首位和最后一位的分词请求", async () => {
  const h = setup();
  const requested = [], displayed = [];
  let finish;
  h.context.renderIgnoredWords = () => {};
  h.context.renderTextStatistics = stats => displayed.push(stats);
  h.context.fetch = (url, options) => {
    const {username} = JSON.parse(options.body);
    requested.push(username);
    return new Promise(resolve => { finish = () => resolve({ok: true, json: async () => ({text_stats: username, ignored_words: []})}); });
  };
  function select(name) {
    h.context.clearAnalysis();
    h.state.username = h.state.dataUsername = name;
    h.state.data = {data_version: "v1"};
    return h.context.loadTextStatistics();
  }
  const first = select("A"), middle = select("B"), last = select("C");
  assert.deepEqual(requested, ["A"]);
  finish();
  await Promise.all([first, middle]);
  assert.deepEqual(requested, ["A", "C"]);
  finish();
  await last;
  assert.deepEqual(displayed, ["C"]);
});

test("旧联系人迟到的文字和最长消息不写入新页面", async () => {
  const h = setup();
  h.state.data.longest_count = 2;
  h.element("longest-panel").open = true;
  const pending = [];
  let rendered = false;
  h.context.renderIgnoredWords = () => {};
  h.context.renderTextStatistics = h.context.table = () => { rendered = true; };
  h.context.fetch = () => new Promise(resolve => pending.push(resolve));
  const text = h.context.loadTextStatistics(), longest = h.context.loadLongest();
  const next = h.chooseContact("another");
  pending[2]({ok: true, json: async () => available("2026-10-02")});
  await next;
  h.element("longest-panel").open = true;
  pending[0]({ok: true, json: async () => ({text_stats: {}, ignored_words: []})});
  pending[1]({ok: true, json: async () => ({longest: []})});
  await Promise.all([text, longest]);
  assert.equal(rendered, false);
});

test("忽略词写入本机后只更新排行，请求失败时保留原忽略词", async () => {
  const h = setup();
  h.context.renderIgnoredWords = () => {};
  h.context.table = (id, columns, rows) => { h.element(id).rows = rows; };
  const words = [{"词语": "早安"}];
  h.replies.push({ignored_words: ["晚安"]}, {text_stats: {words}, ignored_words: ["晚安"]});
  await h.changeIgnoredWord("晚安", true);
  assert.equal(h.requests[0].url, "/api/words/ignored");
  assert.deepEqual(h.requests[0].body, {word: "晚安", ignored: true});
  assert.deepEqual(h.requests[1].body, {username: "synthetic_user", part: "text"});
  assert.equal(h.element("word-table").rows, words);
  assert.deepEqual(plain(h.state.preferences.ignored_words), ["晚安"]);
  h.replies.push(new Error("synthetic save failure"));
  await h.changeIgnoredWord("晚安", false);
  assert.deepEqual(plain(h.state.preferences.ignored_words), ["晚安"]);
  assert.equal(h.state.wordBusy, false);
});

test("切换账号后忽略旧页面迟到的偏好保存结果", async () => {
  const h = setup();
  let finish;
  h.context.fetch = () => new Promise(resolve => { finish = resolve; });
  const saving = h.context.savePreferences();
  h.state.account = "synthetic_other_account";
  const current = h.state.preferences;
  finish({ok: true, json: async () => ({accounts: {synthetic_account: {}}})});
  await saving;
  assert.equal(h.state.preferences, current);
});

test("刚修改跟随开关便切换好友时，先保存上一位好友的设置", async () => {
  const h = setup();
  h.state.followLatest = {global: false, daily: false, hourly: true, heatmap: true};
  h.state.saveTimer = 1;
  h.replies.push(h.state.preferences, available("2026-10-02"));
  await h.chooseContact("synthetic_other_user");
  assert.equal(h.requests[0].url, "/api/preferences");
  assert.equal(h.requests[0].body.account, h.state.account);
  assert.equal(h.requests[0].body.username, "synthetic_user");
  assert.equal(h.requests[0].body.follow_latest.global, false);
  assert.equal(h.requests[1].body.username, "synthetic_other_user");
  assert.equal(h.state.saveTimer, null);
});
