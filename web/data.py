"""DataFrame 转网页数据，沿用现有统计口径。"""
from datetime import date
import json

import pandas as pd

from analysis.basic import (
    busiest_period, chat_history, daily_by_sender, daily_range, filter_dates, hourly_counts,
    longest_text, longest_text_count, member_ranking, message_type_counts, reference_counts, summarize, weekday_hour_counts,
)
from analysis.text_stats import character_counts, text_rows
from core.errors import UserError

CHARTS = ("daily", "cumulative", "hourly", "heatmap")


def interval(value: dict | None, first: date, last: date, follow_to: date | None = None) -> tuple[date, date]:
    try:
        start = date.fromisoformat(value["start"]) if value else first
        end = date.fromisoformat(value["end"]) if value else min(last, date.today())
        if start > end or start < date(1970, 1, 1) or end > date.today():
            raise ValueError()
        if follow_to is not None:
            return min(start, follow_to), follow_to
        return start, end
    except (KeyError, TypeError, ValueError):
        raise UserError("日期无效：请填写完整起止日期，起始日期不能晚于结束日期，不能选择未来日期。") from None


def records(frame: pd.DataFrame) -> list[dict]:
    return json.loads(frame.to_json(orient="records", date_format="iso", force_ascii=False))


def bounds(start: date, end: date) -> list[str]:
    return [start.isoformat(), end.isoformat() + "T23:59:59.999"]


def day_details(frame: pd.DataFrame, value: str) -> dict:
    """只返回当天的汇总数据，不传递聊天正文。"""
    day, _ = interval({"start": value, "end": value}, date.today(), date.today())
    selected = filter_dates(frame, day, day)
    counts = summarize(selected)
    return {
        "date": day.isoformat(),
        "metrics": {field: counts[field] for field in ("total", "mine", "other")},
        "characters": character_counts(text_rows(selected)),
        "hours": hourly_counts(selected)["消息数量"].tolist(),
        "types": records(message_type_counts(selected)),
    }


def _summary(selected: pd.DataFrame, daily: pd.Series) -> dict:
    metrics = summarize(selected, daily=daily)
    if metrics["busiest_day"] is not None:
        metrics["busiest_day"] = metrics["busiest_day"].isoformat()
    return {
        "metrics": metrics, "references": reference_counts(selected),
        "types": records(message_type_counts(selected)),
        "system_count": int(selected["sender"].eq("系统").sum()),
        "unknown_count": int(selected["sender"].eq("未识别").sum()),
    }


def analysis_data(frame: pd.DataFrame, request: dict, shards: int, *, include_history: bool = True) -> dict:
    part = request.get("part", "full")
    choices = request.get("charts", {})
    following = request.get("follow_latest", {})
    if not isinstance(choices, dict) or not isinstance(following, dict) or any(
        key not in ("global", *CHARTS) or not isinstance(value, bool) for key, value in following.items()
    ):
        raise UserError("图表日期参数无效。")
    # 本次请求中的日期边界和各图切片共用同一个索引及其排序检查结果。
    days = pd.Index(frame["date"], dtype=object, copy=False)
    today = date.today()
    if days.empty:
        first = last = today
    elif days.is_monotonic_increasing:
        first, last = days[0], days[-1]
    else:
        first, last = days.min(), days.max()
    latest = min(last, today)
    result = {"charts": {}}
    by_day = None
    if part == "chart":
        name = request.get("chart")
        if name not in CHARTS:
            raise UserError("图表名称无效。")
        names = (name,)
        global_start, global_end = first, latest
        selected = None
    else:
        names = CHARTS
        global_start, global_end = interval(request.get("global"), first, last, latest if following.get("global") else None)
        selected = frame
        if global_start > first or global_end < last:
            selected = filter_dates(frame, global_start, global_end, days=days)
        if part == "longest":
            return {"longest": records(longest_text(selected))}
        by_day = daily_by_sender(frame)
        totals = by_day["总计"]
        result.update(_summary(selected, totals.loc[global_start:global_end]))
        if "member" in selected:
            ranking = member_ranking(selected)
            result["group"] = {"speakers": len(ranking), "ranking": records(ranking)}
        result["available"] = {"first": first.isoformat(), "last": last.isoformat(), "count": len(frame), "shards": shards}
        result["empty"] = frame.empty
        result["warnings"] = frame.attrs.get("warnings", [])
        if include_history:
            result["history"] = chat_history(frame, daily=totals)
        if part == "overview":
            result["longest_count"] = longest_text_count(selected)
        else:
            result["longest"] = records(longest_text(selected))
    trend = None
    for name in names:
        start, end = interval(choices.get(name), global_start, global_end, latest if following.get(name) else None)
        if selected is not None and (start, end) == (global_start, global_end):
            chart_frame = selected
        else:
            chart_frame = filter_dates(frame, start, end, days=days)
        # 选择没有数据的历史日期允许空图，右端始终不超过最新记录及今天。
        if end > last:
            end = last
        chart = {"count": len(chart_frame), "bounds": bounds(start, end) if start <= end else None}
        if name == "heatmap":
            chart["counts"] = weekday_hour_counts(chart_frame).to_numpy().tolist()
        elif start <= end:
            if name == "hourly" and trend is not None and chart["bounds"] == result["charts"]["daily"]["bounds"]:
                daily = trend
            else:
                if by_day is None:  # 单图请求仅累计图需要全历史。
                    by_day = daily_by_sender(frame if name == "cumulative" else chart_frame)
                daily = daily_range(by_day, start, end, cumulative=name == "cumulative")
            chart["dates"] = daily["日期"].astype(str).tolist()
            chart["counts"] = {sender: daily[sender].tolist() for sender in ("我", "对方", "总计")}
            if name == "daily":
                trend = daily
                period = busiest_period(daily)
                if period:
                    period = {**period, "start": period["start"].isoformat(), "end": period["end"].isoformat()}
                chart["period"] = period
            elif name == "hourly":
                matrix = chart_frame.groupby(["date", "hour"]).size().unstack(fill_value=0) if not chart_frame.empty else pd.DataFrame()
                chart["hours"] = matrix.reindex(index=daily["日期"], columns=range(24), fill_value=0).to_numpy().tolist()
        result["charts"][name] = chart
    return result
