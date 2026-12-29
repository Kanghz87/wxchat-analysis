"use strict";

// 与图表使用同一套日期字符串。按 UTC 做日历运算，避免本地时区导致日期偏移。
function calendarCells(year, days, first, last) {
  const start = Date.UTC(year, 0, 1);
  const offset = (new Date(start).getUTCDay() + 6) % 7;
  const length = (Date.UTC(year + 1, 0, 1) - start) / DAY;
  const cells = [];
  for (let i = 0; i < length; i++) {
    const day = iso(start + i * DAY).slice(0, 10);
    if (day < first || day > last) continue;
    cells.push({day, count: days[day] || 0, row: (offset + i) % 7 + 2, column: Math.floor((offset + i) / 7) + 2});
  }
  return {cells, weeks: Math.ceil((length + offset) / 7)};
}

function renderHistory(history) {
  const dates = Object.keys(history.days).sort();
  $("history").hidden = !dates.length;
  $("calendar-link").hidden = !dates.length;
  if (!dates.length) return;
  const year = $("calendar-year");
  const first = dates[0], last = dates.at(-1);
  const latest = last.slice(0, 4);
  const owner = JSON.stringify([state.account, state.username]);
  const selected = year.dataset.owner === owner && year.value !== year.dataset.latest ? year.value : latest;
  Object.assign(year.dataset, {owner, first, last, latest});
  year.replaceChildren();
  for (let y = Number(latest); y >= Number(first.slice(0, 4)); y--) {
    year.append(new Option(y + " 年", String(y)));
  }
  year.value = selected >= first.slice(0, 4) && selected <= latest ? selected : latest;
  renderCalendar(history.days);

  const milestones = $("milestones");
  milestones.replaceChildren();
  for (const {target, date} of history.milestones) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = target === 1 ? "首次聊天" : "第 " + number(target) + " 条消息";
    const value = document.createElement("strong");
    value.textContent = date || "尚未达到";
    button.append(value);
    button.disabled = !date;
    if (date) button.addEventListener("click", () => showDay(date));
    milestones.append(button);
  }
}

function renderCalendar(days) {
  const year = $("calendar-year");
  const {first, last} = year.dataset;
  const {cells, weeks} = calendarCells(Number(year.value), days, first, last);
  const grid = $("calendar-grid");
  grid.replaceChildren();
  grid.style.gridTemplateColumns = "30px repeat(" + weeks + ", minmax(0, 1fr))";
  grid.style.gridTemplateRows = "auto repeat(7, 1fr)";
  function label(text, row, column) {
    const span = document.createElement("span");
    span.textContent = text;
    span.style.gridArea = row + " / " + column;
    grid.append(span);
  }
  ["周一", "周三", "周五", "周日"].forEach((text, i) => label(text, 2 + i * 2, 1));
  const peak = Math.max(1, ...cells.map(cell => cell.count));
  let month = "", lastLabel = -2, total = 0, active = 0;
  for (const {day, count, row, column} of cells) {
    const current = day.slice(5, 7);
    if (current !== month) {
      if (column - lastLabel >= 3) {
        label(Number(current) + "月", 1, Math.min(column, weeks - 1));
        lastLabel = column;
      }
      month = current;
    }
    total += count;
    if (count) active++;
    const button = document.createElement("button");
    button.type = "button";
    button.style.gridArea = row + " / " + column;
    button.dataset.level = Math.ceil(4 * Math.sqrt(count / peak));
    button.title = day + " · " + number(count) + " 条消息";
    button.setAttribute("aria-label", button.title);
    button.tabIndex = day === cells.at(-1).day ? 0 : -1;
    button.addEventListener("click", () => showDay(day));
    grid.append(button);
  }
  $("calendar-summary").textContent = year.value + " 年 · " + number(total) + " 条消息 · 活跃 " + active + " 天";
  const scroll = grid.parentElement;
  const latest = grid.querySelector("button[tabindex='0']");
  if (latest) scroll.scrollLeft = Math.max(0, latest.offsetLeft - grid.offsetLeft - scroll.clientWidth + 32);
}

function moveCalendarFocus(event) {
  const step = {ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7}[event.key];
  if (!step) return;
  event.preventDefault();
  const buttons = [...event.currentTarget.querySelectorAll("button")];
  const next = buttons[buttons.indexOf(event.target) + step];
  if (!next) return;
  buttons.forEach(button => { button.tabIndex = button === next ? 0 : -1; });
  next.focus();
}

let dayRequest = 0;
async function showDay(day) {
  if (state.busy || state.loadingAnalysis || !state.username || state.username !== state.dataUsername) return;
  const dialog = $("day-dialog"), status = $("day-status");
  const request = ++dayRequest, username = state.username;
  const current = () => request === dayRequest && dialog.open && username === state.username;
  $("day-title").textContent = day + " · 当天详情";
  $("day-content").hidden = true;
  status.textContent = "正在读取当天统计…";
  dialog.showModal();
  dialog.scrollTop = 0;
  try {
    const data = await api("/api/analysis", "POST", {username, day, data_version: state.data?.data_version});
    if (!current()) return;
    if (!data.metrics.total) {
      status.textContent = "当前副本在这一天没有可读取的消息。";
      return;
    }
    status.textContent = "";
    metric("day-metrics", [["总消息", "total", "total"], ["我发送", "mine", "me"], [otherLabel() + "发送", "other", "other"]]
      .map(([label, field, scope]) => {
        const chars = data.characters[scope];
        return [label, number(data.metrics[field]), number(chars.chinese_chars) + " 个汉字 · " + number(chars.all_chars) + " 个字符"];
      }));
    const rest = data.metrics.total - data.metrics.mine - data.metrics.other;
    $("day-note").textContent = rest ? "总计另含 " + number(rest) + " 条系统或未识别消息。" : "";
    table("day-types", ["消息类型", "消息数量", "占比", "我发送", "对方发送"], data.types, "当天没有可统计的消息类型。");
    $("day-content").hidden = false;
    const figure = layout(210);
    figure.margin = {l: 45, r: 12, t: 10, b: 32};
    figure.xaxis = {...figure.xaxis, fixedrange: true, dtick: dialog.clientWidth < 560 ? 3 : 1};
    figure.hovermode = "closest";
    await Plotly.react($("day-hours"), [{
      type: "bar", x: data.hours.map((_, i) => i), y: data.hours, marker: {color: palette().mine},
      hovertemplate: "%{x} 时 · %{y:,.0f} 条<extra></extra>",
    }], figure, {responsive: true, displayModeBar: false});
  } catch (error) {
    if (current()) status.textContent = error.message || "当天详情加载失败，请重试。";
  }
}
