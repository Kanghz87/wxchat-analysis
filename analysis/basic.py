from datetime import date
from typing import Any

import pandas as pd

from core.message_types import REFERENCE_TYPE, message_type_label

LONGEST_LIMIT = 20


def message_labels(frame: pd.DataFrame) -> pd.Series:
    if "message_type" in frame:
        result = frame["message_type"].fillna("其他")
    else:
        labels = {kind: message_type_label(kind) for kind in frame["local_type"].dropna().unique()}
        result = frame["local_type"].map(labels).fillna("其他")
    return result.replace({"引用消息": "其他", "其他 / 未识别": "其他"})


def text_mask(frame: pd.DataFrame) -> pd.Series:
    # 解码时已标记文字和引用回复，判断文字无需重复整理其他类型的展示名称。
    kinds = frame["message_type"] if "message_type" in frame else message_labels(frame)
    return kinds.eq("文字")


def reference_counts(frame: pd.DataFrame) -> dict[str, int]:
    mask = frame["is_reference"].fillna(False) if "is_reference" in frame else frame["local_type"].eq(REFERENCE_TYPE).fillna(False)
    return {
        "total": int(mask.sum()),
        "mine": int((mask & frame["sender"].eq("我")).sum()),
        "other": int((mask & frame["sender"].eq("对方")).sum()),
    }


def filter_dates(frame: pd.DataFrame, start: date, end: date, *, days: pd.Index | None = None) -> pd.DataFrame:
    """按天截取只读统计区间，已排序的联系人消息可直接切片。"""
    if start > end:
        raise ValueError("起始日期不能晚于结束日期。")
    if days is None:
        days = pd.Index(frame["date"], dtype=object, copy=False)
    if days.is_monotonic_increasing:
        return frame.iloc[days.searchsorted(start):days.searchsorted(end, side="right")]
    return frame.loc[(days >= start) & (days <= end)]


def summarize(frame: pd.DataFrame, *, daily: pd.Series | None = None) -> dict[str, Any]:
    result = {
        "total": len(frame), "mine": int((frame["sender"] == "我").sum()),
        "other": int((frame["sender"] == "对方").sum()),
        "active_days": 0, "text_count": int(text_mask(frame).sum()),
        "busiest_day": None, "busiest_day_count": 0, "busiest_hour": None,
    }
    if not frame.empty:
        if daily is None:
            daily = frame.groupby("date", sort=True).size()
        result["active_days"] = len(daily)
        result["busiest_day"] = daily.idxmax()
        result["busiest_day_count"] = int(daily.max())
        result["busiest_hour"] = int(frame.groupby("hour", sort=True).size().idxmax())
    return result


def member_ranking(frame: pd.DataFrame) -> pd.DataFrame:
    """仅统计当前范围内能核实的群成员，按账号合并分片，同名成员独立排名。"""
    label = "member_name" if "member_name" in frame else "member"
    ranked = frame.groupby("member").agg(
        成员=(label, "first"), 消息数量=("date", "size"), 活跃天数=("date", "nunique"),
    )
    ranked = ranked.sort_values("消息数量", ascending=False, kind="stable").reset_index(drop=True)
    ranked.insert(0, "排名", range(1, len(ranked) + 1))
    ranked["占比"] = ranked["消息数量"] / max(1, ranked["消息数量"].sum()) * 100
    return ranked


def message_type_counts(frame: pd.DataFrame) -> pd.DataFrame:
    """排除系统、位置和名片；引用次数单独统计，回复归入正文类型。"""
    columns = ["消息类型", "消息数量", "占比", "我发送", "对方发送"]
    if frame.empty:
        return pd.DataFrame(columns=columns)
    typed = frame[["sender"]].copy()
    typed["消息类型"] = message_labels(frame)
    excluded = {"系统消息", "系统通知", "位置", "位置共享", "名片", "企业微信名片"}
    typed = typed.loc[~typed["消息类型"].isin(excluded) & typed["sender"].ne("系统")]
    if typed.empty:
        return pd.DataFrame(columns=columns)
    counts = typed.groupby(["消息类型", "sender"], dropna=False).size().unstack(fill_value=0)
    totals = counts.sum(axis=1)
    counts = counts.reindex(columns=["我", "对方"], fill_value=0)
    counts["消息数量"] = totals
    counts["占比"] = counts["消息数量"] / len(typed) * 100
    counts = counts.rename(columns={"我": "我发送", "对方": "对方发送"}).reset_index()
    counts.columns.name = None
    return counts[columns].sort_values(["消息数量", "消息类型"], ascending=[False, True], kind="stable").reset_index(drop=True)


def daily_by_sender(frame: pd.DataFrame) -> pd.DataFrame:
    """按实际有记录的日期聚合，一次请求中的各图共用。"""
    columns = ["我", "对方", "总计"]
    if frame.empty:
        return pd.DataFrame(columns=columns, dtype="int64")
    counts = frame.groupby(["date", "sender"], dropna=False).size().unstack(fill_value=0)
    # 先统计全部发送者，再取双方列，保留系统及未识别消息。
    counts["总计"] = counts.sum(axis=1)
    return counts.reindex(columns=columns, fill_value=0)


def daily_range(counts: pd.DataFrame, start: date, end: date, *, cumulative: bool = False) -> pd.DataFrame:
    first = min(start, counts.index[0]) if cumulative and not counts.empty else start
    index = pd.Index(pd.date_range(first, end, freq="D").date, name="日期")
    daily = counts.reindex(index, fill_value=0)
    if cumulative:
        daily = daily.cumsum().loc[start:]
    return daily.reset_index()


def daily_counts(frame: pd.DataFrame, start: date, end: date) -> pd.DataFrame:
    return daily_range(daily_by_sender(frame), start, end)


def chat_history(frame: pd.DataFrame, *, daily: pd.Series | None = None) -> dict[str, Any]:
    """按自然日汇总全部记录，里程碑与累计图的总计口径一致。"""
    if daily is None:
        daily = frame.groupby("date", sort=True).size()
    daily = daily.loc[daily.index <= date.today()] if not daily.empty else daily
    cumulative = daily.cumsum()
    milestones = []
    for target in (1, 1_000, 10_000, 50_000):
        index = cumulative.searchsorted(target)
        reached = daily.index[index].isoformat() if index < len(daily) else None
        milestones.append({"target": target, "date": reached})
    return {"days": {day.isoformat(): int(count) for day, count in daily.items()},
            "milestones": milestones}


def cumulative_counts(frame: pd.DataFrame, start: date, end: date) -> pd.DataFrame:
    """从全部可读取记录开始累加；起止日期仅决定返回的显示区间。"""
    return daily_range(daily_by_sender(frame), start, end, cumulative=True)


def busiest_period(daily: pd.DataFrame) -> dict[str, Any] | None:
    """在补齐日历日期的每日统计中，找持续高活跃且双方消息总量最多的一段。"""
    counts = (daily["我"] + daily["对方"]).reset_index(drop=True)
    if counts.empty:
        return None
    # 七日均线仅用于识别趋势，最终区间可以短于或长于七天。
    trend = counts.rolling(7, center=True, min_periods=1).mean()
    support = counts.gt(0).rolling(7, center=True, min_periods=1).sum().ge(3)
    baseline = float(trend.median())
    elevated = trend[support & trend.gt(baseline)]
    if elevated.empty:
        return None
    high = float(elevated.quantile(0.75))
    seeds = support & trend.ge(high) & trend.gt(baseline)
    threshold = max(high * 0.5, baseline)
    active = support & trend.ge(threshold) & trend.gt(baseline)
    groups = active.ne(active.shift(fill_value=False)).cumsum()
    best = None
    for _, block in counts[active].groupby(groups[active]):
        if not seeds.loc[block.index].any():
            continue
        # 至少三个日期真正有较高消息量，避免单日突增带动均线。
        if (block.ge(threshold) & block.gt(baseline)).sum() < 3:
            continue
        nonzero = block[block.gt(0)]
        first, last = int(nonzero.index[0]), int(nonzero.index[-1])
        total = int(counts.loc[first:last].sum())
        # 按时间顺序遍历，消息数相同时保留较早的一段。
        if best is None or total > best["message_count"]:
            best = {
                "start": daily.iloc[first]["日期"],
                "end": daily.iloc[last]["日期"],
                "days": last - first + 1,
                "message_count": total,
            }
    return best


def hourly_counts(frame: pd.DataFrame) -> pd.DataFrame:
    counts = frame.groupby("hour").size().reindex(range(24), fill_value=0)
    return counts.rename_axis("小时").rename("消息数量").reset_index()


def weekday_hour_counts(frame: pd.DataFrame) -> pd.DataFrame:
    if frame.empty:
        return pd.DataFrame(0, index=range(7), columns=range(24))
    return frame.groupby(["weekday", "hour"]).size().unstack(fill_value=0).reindex(
        index=range(7), columns=range(24), fill_value=0,
    )


def _longest_text_mask(frame: pd.DataFrame) -> pd.Series:
    return (
        text_mask(frame)
        & (frame["char_count"] > 0)
        & frame["sender"].isin(("我", "对方"))
    )


def longest_text_count(frame: pd.DataFrame) -> int:
    return min(LONGEST_LIMIT, int(_longest_text_mask(frame).sum()))


def longest_text(frame: pd.DataFrame) -> pd.DataFrame:
    columns = ["char_count", "timestamp", "source_db", "local_id", "sender", "content"]
    selected = frame.loc[_longest_text_mask(frame), columns]
    result = selected.sort_values(
        ["char_count", "timestamp", "source_db", "local_id"],
        ascending=[False, True, True, True], kind="stable",
    ).head(LONGEST_LIMIT)[["char_count", "sender", "timestamp", "content"]].copy()
    if "member_name" in frame:
        result["sender"] = frame.loc[result.index, "member_name"]
    result.columns = ["字符数", "发送者", "时间", "内容"]
    result.insert(0, "排名", range(1, len(result) + 1))
    return result.reset_index(drop=True)
