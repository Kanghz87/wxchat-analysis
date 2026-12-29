"use strict";

const DAY = 86400000;

function millis(value) {
  if (typeof value === "number") return value;
  const text = String(value).replace(" ", "T");
  return Date.parse(text.length === 10 ? text + "T00:00:00Z" : /Z$|[+-]\d\d:\d\d$/.test(text) ? text : text + "Z");
}
function iso(value) { return new Date(value).toISOString(); }

function updateDateInputs() {
  for (const [name, value] of Object.entries(state.dates)) {
    $(name + "-start").value = value.start;
    $(name + "-end").value = value.end;
  }
  for (const name of ["global", ...chartNames]) $("follow-" + name).checked = !!state.followLatest[name];
}

function resolveFollowing(dates, following, latest) {
  const result = {...following};
  for (const name of ["global", ...chartNames]) {
    if (typeof result[name] !== "boolean") result[name] = !dates[name] || dates[name].end === latest;
  }
  return result;
}
function extendDateRanges(dates, viewports, following, nextEnd) {
  const result = {dates: structuredClone(dates), viewports: structuredClone(viewports), changed: false};
  if (!nextEnd) return result;
  for (const name of ["global", ...chartNames]) {
    const selected = dates[name];
    if (!selected || !following[name] || selected.end === nextEnd) continue;
    const oldEnd = selected.end;
    const shift = millis(nextEnd) - millis(oldEnd);
    result.dates[name].end = nextEnd;
    if (selected.start > nextEnd) result.dates[name].start = nextEnd;
    result.changed = true;
    const viewport = viewports[name];
    if (!Array.isArray(viewport) || viewport.length !== 2) continue;
    const bounds = viewport.map(millis);
    if (!bounds.every(Number.isFinite) || iso(bounds[1]).slice(0, 10) !== oldEnd) continue;
    // 已显示全部历史时保留左端；停在最新日期的局部视图则保持宽度向后移动。
    const left = bounds[0] <= millis(selected.start) ? bounds[0] : bounds[0] + shift;
    result.viewports[name] = [iso(left), iso(bounds[1] + shift)];
  }
  return result;
}
function applyDateRange(name, start, end, showAll = false, following = undefined) {
  // 请求成功后才一起提交日期、跟随开关和缩放，失败时仍用上次显示的范围。
  const dates = {...state.dates}, viewports = {...state.viewports}, followLatest = {...state.followLatest};
  const names = name === "global" ? ["global", ...chartNames] : [name];
  for (const scope of names) {
    if (typeof following === "boolean") followLatest[scope] = following;
    else if (dates[scope]?.end !== end) followLatest[scope] = false;
    dates[scope] = {start, end};
    if (showAll && ["daily", "cumulative", "hourly"].includes(scope)) {
      viewports[scope] = [start, end + "T23:59:59.999"];
    } else delete viewports[scope];
  }
  say("");
  return loadAnalysis({dates, viewports, followLatest, scope: name});
}
function selectAllDates(name) {
  if (!state.data || state.data.empty || state.busy) return;
  const available = state.data.available;
  const end = available.last > state.status.today ? state.status.today : available.last;
  return applyDateRange(name, available.first, end, true, true);
}
function applyQuickRange(days) {
  if (!state.data || state.data.empty || state.busy) return;
  const available = state.data.available;
  const end = available.last > state.status.today ? state.status.today : available.last;
  const start = iso(Math.max(millis(available.first), millis(end) - (days - 1) * DAY)).slice(0, 10);
  if (start > end) return;
  return applyDateRange("global", start, end, true, false);
}
function setFollowLatest(name, enabled) {
  const names = name === "global" ? ["global", ...chartNames] : [name];
  const followLatest = {...state.followLatest};
  names.forEach(scope => { followLatest[scope] = enabled; });
  if (enabled) return loadAnalysis({followLatest, scope: name});
  state.followLatest = followLatest;
  updateDateInputs();
  scheduleSave();
}

function installDateEvents() {
  document.querySelectorAll(".date-controls").forEach(controls => {
    controls.addEventListener("change", () => {
      const name = controls.dataset.range;
      const startInput = $(name + "-start");
      const start = startInput.value, end = $(name + "-end").value;
      if (!start || !end || start < startInput.min || start > end || end > state.status.today) {
        updateDateInputs();
        say("日期无效，已恢复上次的日期范围。起始日期不能晚于结束日期，也不能选择未来日期。", true);
        return;
      }
      applyDateRange(name, start, end);
    });
  });
  document.querySelectorAll("[data-select-dates]").forEach(button => {
    button.addEventListener("click", () => selectAllDates(button.dataset.selectDates));
  });
  document.querySelectorAll("[data-quick-days]").forEach(button => {
    button.addEventListener("click", () => applyQuickRange(Number(button.dataset.quickDays)));
  });
  document.querySelectorAll("[data-follow-latest]").forEach(input => {
    input.addEventListener("change", () => setFollowLatest(input.dataset.followLatest, input.checked));
  });
  document.querySelectorAll("[data-viewport]").forEach(button => {
    button.addEventListener("click", () => {
      const name = button.dataset.viewport, bounds = state.data?.charts[name].bounds;
      if (bounds) setViewport(name, button.dataset.rangeAction === "all" ? bounds : recentRange(bounds));
    });
  });
}
