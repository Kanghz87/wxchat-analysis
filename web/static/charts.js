"use strict";

const chartNames = ["daily", "cumulative", "hourly", "heatmap"];

function rangeKey(name) { return name === "hourly" ? "xaxis2" : "xaxis"; }
function safeRange(value, bounds, minimum = DAY) {
  const full = bounds.map(millis);
  if (!value || value.length !== 2) return recentRange(bounds);
  const selected = value.map(millis);
  if (!selected.every(Number.isFinite) || selected[1] <= selected[0] ||
      selected[1] <= full[0] || selected[0] >= full[1]) return recentRange(bounds);
  const width = Math.min(full[1] - full[0], Math.max(Math.min(minimum, full[1] - full[0]), selected[1] - selected[0]));
  const left = Math.max(full[0], Math.min(full[1] - width, selected[0]));
  return [iso(left), iso(left + width)];
}
function recentRange(bounds) {
  const endDay = millis(bounds[1].slice(0, 10));
  return [iso(Math.max(millis(bounds[0]), endDay - 29 * DAY)), iso(millis(bounds[1]))];
}
function palette() {
  const dark = document.documentElement.dataset.theme === "dark";
  return dark ?
    {background: "#151a18", surface: "#1b211e", text: "#edf3f0", grid: "#2a332f", border: "#3a4640", mine: "#3dd598", other: "#f0a35e", total: "#93a099"} :
    {background: "#ffffff", surface: "#f7f9f8", text: "#1d2429", grid: "#edf2f0", border: "#dfe6e3", mine: "#0b9d6b", other: "#e88a3d", total: "#73807a"};
}
function layout(height = 450) {
  const colors = palette();
  return {
    height, paper_bgcolor: colors.background, plot_bgcolor: colors.background,
    font: {color: colors.text, family: "Microsoft YaHei, PingFang SC, sans-serif", size: 14},
    margin: {l: 66, r: 34, t: 40, b: 28},
    dragmode: "pan", hovermode: "x unified",
    xaxis: {showgrid: false, zeroline: false, tickfont: {size: 13}},
    yaxis: {fixedrange: true, gridcolor: colors.grid, zerolinecolor: colors.grid, rangemode: "tozero", tickfont: {size: 13}},
    legend: {orientation: "h", x: .5, xanchor: "center", y: 1.13, font: {size: 13}},
    hoverlabel: {bgcolor: colors.surface, bordercolor: colors.border, font: {color: colors.text, size: 13}},
  };
}
function dateAxis(name, data) {
  const colors = palette();
  return {
    type: "date", tickformat: "%m/%d", ticklabelmode: "period",
    nticks: Math.max(2, Math.min(8, data.dates?.length || 2)),
    tickfont: {size: 13}, showgrid: false, zeroline: false,
    range: safeRange(state.viewports[name] || (name === "cumulative" ? data.bounds : null), data.bounds, name === "hourly" ? DAY : 1),
    minallowed: data.bounds[0], maxallowed: data.bounds[1],
    rangeslider: {visible: true, thickness: .1, bgcolor: colors.surface, bordercolor: colors.border,
      borderwidth: 1, autorange: false, range: data.bounds},
  };
}

function renderChartNote(name) {
  const selected = state.dates[name], chart = state.data.charts[name];
  $(name + "-count").textContent = (name === "cumulative" ? "显示区间：" : "统计区间：") + selected.start + " 至 " + selected.end +
    " · " + (name === "cumulative" ? "期间新增 " : "") + number(chart.count) + " 条消息";
  if (name === "daily") renderActivityNote(chart.period);
}

function renderActivityNote(period = state.data?.charts.daily.period) {
  $("activity-note").hidden = !state.activityVisible;
  $("activity-note").className = period ? "success" : "muted small";
  $("activity-note").textContent = period ?
    "高活跃：" + period.start + " 至 " + period.end + "（" + period.days + " 天），共 " + number(period.message_count) + " 条消息。" :
    "当前范围没有明显的高活跃区间。";
}
function clearChart(id) {
  const gd = $(id);
  if (gd._fullLayout) Plotly.purge(gd);
  delete gd.dataset.wired;
  gd.replaceChildren();
}
function emptyChart(id) {
  clearChart(id);
  const empty = document.createElement("div");
  empty.className = "empty-chart";
  empty.textContent = "本图所选日期范围内没有可浏览的记录。";
  $(id).append(empty);
}
async function renderTrend(name, data) {
  if (!data.bounds) { emptyChart(name + "-chart"); return; }
  const colors = palette();
  const traces = ["我", "对方", "总计"].map((sender, index) => ({
    type: "scatter", mode: "lines+markers", name: sender === "对方" ? otherLabel() : sender, x: data.dates, y: data.counts[sender],
    line: {color: [colors.mine, colors.other, colors.total][index], width: 2, shape: name === "cumulative" ? "linear" : "spline", smoothing: .5},
    marker: {size: 4}, fill: index === 2 ? "tozeroy" : "none", fillcolor: "rgba(11,157,107,.10)",
    hovertemplate: (sender === "对方" ? otherLabel() : sender) + "：%{y:,.0f} 条<extra></extra>",
  }));
  const figure = layout(480);
  figure.xaxis = dateAxis(name, data);
  figure.xaxis.hoverformat = "%Y-%m-%d";
  figure.yaxis.title = {text: name === "cumulative" ? "累计消息数量" : "消息数量", font: {size: 13}};
  figure.uirevision = state.account + state.username + name + JSON.stringify(state.dates[name]);
  if (name === "daily" && data.period) {
    figure.shapes = [{type: "rect", xref: "x", yref: "paper", x0: data.period.start,
      x1: iso(millis(data.period.end) + DAY - 1), y0: 0, y1: 1,
      fillcolor: "rgba(239,68,68,.12)", line: {width: 0}, layer: "below",
      name: "高活跃", showlegend: true, legendgroup: "activity",
      visible: state.activityVisible ? true : "legendonly"}];
  }
  const gd = $(name + "-chart");
  const serial = state.analysisSerial;
  await Plotly.react(gd, traces, figure, {responsive: true, scrollZoom: true, displayModeBar: false, displaylogo: false});
  if (serial !== state.analysisSerial) return;
  if (!gd.dataset.wired) {
    gd.dataset.wired = "true";
    gd.on("plotly_click", event => {
      const index = event.points?.[0]?.pointNumber;
      const day = state.data?.charts?.[name]?.dates?.[index];
      if (day) return showDay(day);
    });
    gd.on("plotly_relayout", event => {
      if (state.rendering || state.loadingAnalysis) return;
      const visible = event["shapes[0].visible"] ?? event.shapes?.[0]?.visible;
      if (name === "daily" && visible !== undefined) {
        state.activityVisible = visible !== false && visible !== "legendonly";
        renderActivityNote();
      }
      if (!Object.keys(event).some(key => key.startsWith("xaxis."))) return;
      state.viewports[name] = gd.layout.xaxis.range.map(value => iso(millis(value)));
      scheduleSave();
    });
  }
  state.viewports[name] = gd.layout.xaxis.range.map(value => iso(millis(value)));
}
function hourlyCounts(bounds) {
  const client = state.hourly;
  const first = Math.max(0, Math.min(client.dates.length - 1, Math.floor((millis(bounds[0]) - client.origin) / DAY)));
  const after = Math.max(first + 1, Math.min(client.dates.length, Math.ceil((millis(bounds[1]) - client.origin) / DAY)));
  return {counts: client.prefix[after].map((count, hour) => count - client.prefix[first][hour]), first, after};
}
function updateHourly(renderedCounts) {
  const gd = $("hourly-chart");
  if (!state.hourly || !gd.layout) return;
  const bounds = gd.layout.xaxis2.range;
  const {counts, first, after} = hourlyCounts(bounds);
  const total = counts.reduce((sum, value) => sum + value, 0);
  $("hourly-visible").textContent = state.hourly.dates[first] + " 至 " + state.hourly.dates[after - 1] + " · " + number(total) + " 条消息";
  gd.dataset.start = state.hourly.dates[first];
  gd.dataset.end = state.hourly.dates[after - 1];
  gd.dataset.count = total;
  state.viewports.hourly = bounds.map(value => iso(millis(value)));
  // 首次绘制已设置柱高，只有实际显示范围改变了统计结果才需要修正。
  if (!renderedCounts || counts.some((value, hour) => value !== renderedCounts[hour])) {
    Plotly.restyle(gd, {y: [counts]}, [0]);
  }
}
function setViewport(name, value) {
  const data = state.data?.charts[name];
  const gd = $(name + "-chart");
  if (!data?.bounds || !gd.layout) return Promise.resolve();
  const safe = safeRange(value, data.bounds, name === "hourly" ? DAY : 1);
  state.viewports[name] = safe;
  return Plotly.relayout(gd, {[rangeKey(name) + ".range"]: safe});
}
function wireHourly(gd) {
  if (gd.dataset.wired) return;
  gd.dataset.wired = "true";
  gd.on("plotly_relayout", event => {
    if (state.rendering || state.loadingAnalysis || !state.hourly || !Object.keys(event).some(key => key.startsWith("xaxis2."))) return;
    const current = gd.layout.xaxis2.range.map(millis);
    const safe = safeRange(gd.layout.xaxis2.range, state.data.charts.hourly.bounds).map(millis);
    if (Math.abs(current[0] - safe[0]) > 1 || Math.abs(current[1] - safe[1]) > 1) {
      setViewport("hourly", safe);
    } else { updateHourly(); scheduleSave(); }
  });
  if (gd._hourDomWired) return;
  gd._hourDomWired = true;
  gd.addEventListener("wheel", event => {
    if (state.loadingAnalysis || !state.hourly || !gd.layout) return;
    event.preventDefault();
    const current = gd.layout.xaxis2.range.map(millis);
    const factor = Math.exp(Math.max(-180, Math.min(180, event.deltaY)) / 400);
    const size = gd._fullLayout._size, box = gd.getBoundingClientRect();
    const anchor = Math.max(0, Math.min(1, (event.clientX - box.left - size.l) / size.w));
    const width = (current[1] - current[0]) * factor;
    const center = current[0] + (current[1] - current[0]) * anchor;
    setViewport("hourly", [center - width * anchor, center + width * (1 - anchor)]);
  }, {passive: false, capture: true});
  let dragging = null;
  gd.addEventListener("mousedown", event => {
    if (state.loadingAnalysis || !state.hourly || !gd._fullLayout) return;
    const box = gd.getBoundingClientRect(), size = gd._fullLayout._size;
    const x = event.clientX - box.left, y = event.clientY - box.top;
    if (event.button === 0 && x >= size.l && x <= size.l + size.w && y >= size.t && y <= size.t + size.h * .57) {
      dragging = {x: event.clientX, bounds: gd.layout.xaxis2.range.map(millis), width: size.w};
      event.preventDefault();
    }
  }, {capture: true});
  document.addEventListener("mousemove", event => {
    if (!dragging) return;
    const shift = -(event.clientX - dragging.x) / dragging.width * (dragging.bounds[1] - dragging.bounds[0]);
    setViewport("hourly", [dragging.bounds[0] + shift, dragging.bounds[1] + shift]);
  }, {capture: true});
  document.addEventListener("mouseup", () => { dragging = null; }, {capture: true});
  gd.addEventListener("dblclick", () => {
    if (state.hourly) setViewport("hourly", recentRange(state.data.charts.hourly.bounds));
  });
}
async function renderHourly(data) {
  if (!data.bounds || !data.dates?.length) {
    state.hourly = null;
    $("hourly-visible").textContent = "没有可浏览的记录";
    emptyChart("hourly-chart"); return;
  }
  const colors = palette();
  const prefix = [Array(24).fill(0)];
  for (const row of data.hours) prefix.push(row.map((count, hour) => Number(count) + prefix[prefix.length - 1][hour]));
  state.hourly = {prefix, dates: data.dates, origin: millis(data.bounds[0])};
  const axis = dateAxis("hourly", data);
  const {counts} = hourlyCounts(axis.range);
  const traces = [
    {type: "bar", x: Array.from({length: 24}, (_, hour) => hour), y: counts,
      marker: {color: colors.mine}, hovertemplate: "%{x}:00<br>%{y} 条<extra></extra>"},
    {type: "scatter", x: data.dates, y: data.counts["总计"], xaxis: "x2", yaxis: "y2", mode: "lines",
      line: {color: colors.total, width: 1.5}, fill: "tozeroy", fillcolor: "rgba(113,131,236,.16)",
      hovertemplate: "%{x|%Y-%m-%d}<br>%{y} 条<extra></extra>"},
  ];
  const figure = layout(510);
  figure.showlegend = false;
  figure.hovermode = "closest";
  figure.xaxis = {title: {text: "小时", font: {size: 13}}, dtick: 1, fixedrange: true, showgrid: false, anchor: "y", tickfont: {size: 12.5}};
  figure.yaxis = {...figure.yaxis, title: {text: "消息数量", font: {size: 13}}, domain: [.43, 1]};
  figure.xaxis2 = {...axis, anchor: "y2"};
  figure.yaxis2 = {domain: [.09, .24], fixedrange: true, showgrid: false, showticklabels: false, zeroline: false};
  const gd = $("hourly-chart");
  const serial = state.analysisSerial;
  await Plotly.react(gd, traces, figure, {responsive: true, displaylogo: false, displayModeBar: false, scrollZoom: false, doubleClick: false});
  if (serial !== state.analysisSerial) return;
  wireHourly(gd);
  updateHourly(counts);
}
async function renderHeatmap(data) {
  const figure = layout(330);
  figure.hovermode = "closest"; figure.margin.t = 10;
  figure.xaxis = {title: {text: "小时", font: {size: 13}}, dtick: 1, showgrid: false, fixedrange: true, tickfont: {size: 12.5}};
  figure.yaxis = {autorange: "reversed", fixedrange: true, tickfont: {size: 13}};
  await Plotly.react($("heatmap-chart"), [{
    type: "heatmap", z: data.counts, x: Array.from({length: 24}, (_, i) => i),
    y: ["周一", "周二", "周三", "周四", "周五", "周六", "周日"], colorscale: "Reds", zmin: 0,
    colorbar: {title: {text: "消息数", font: {size: 13}}, tickfont: {size: 12.5}},
    hovertemplate: "%{y} %{x}:00<br>%{z} 条<extra></extra>",
  }], figure, {responsive: true, displayModeBar: false, displaylogo: false});
}
async function renderCharts(names = chartNames) {
  const data = state.data;
  if (!data) return;
  state.rendering = true;
  try {
    for (const name of names) {
      if (state.data !== data) return;
      if (name === "hourly") await renderHourly(data.charts.hourly);
      else if (name === "heatmap") await renderHeatmap(data.charts.heatmap);
      else await renderTrend(name, data.charts[name]);
    }
  } finally { if (state.data === data) state.rendering = false; }
}
