from collections import Counter
from collections.abc import Sequence
from contextlib import closing
from pathlib import Path
import sqlite3

import pandas as pd

from core.errors import UserError
from core.sqlite_utils import open_readonly

SYSTEM_CONTACTS = {
    "filehelper", "weixin", "fmessage", "newsapp", "medianote", "floatbottle",
    "qqmail", "tmessage", "qmessage", "masssendapp", "feedsapp", "weibo",
    "facebookapp", "notification_messages", "brandsessionholder",
}


def is_group(username: object) -> bool:
    return isinstance(username, str) and username.endswith("@chatroom")


def contact_names(database: Path, usernames: Sequence[str] | None = None) -> dict[str, tuple[str, ...]]:
    """默认只读群名。指定成员时也查非好友的备注和昵称，不把他们加入好友列表。"""
    names = {}
    with closing(open_readonly(database)) as connection:
        columns = {row[1] for row in connection.execute('PRAGMA table_info("contact")')}
        if "username" not in columns:
            raise UserError("contact.db 缺少联系人标识，无法读取群聊。")
        fields = [field for field in ("username", "remark", "nick_name", "alias") if field in columns]
        sql = "SELECT " + ", ".join(fields) + " FROM contact WHERE "
        if usernames is None:
            for row in connection.execute(sql + "username GLOB '*@chatroom'"):
                if is_group(row[0]):
                    names[row[0]] = _names(row)
        else:
            for start in range(0, len(usernames), 500):
                batch = usernames[start:start + 500]
                placeholders = ",".join("?" for _ in batch)
                for row in connection.execute(sql + f"username IN ({placeholders})", batch):
                    names[row[0]] = _names(row)
    return names


def _names(row: sqlite3.Row) -> tuple[str, ...]:
    values = (value.strip() for value in row[1:] if isinstance(value, str) and value.strip())
    return tuple(dict.fromkeys(values)) or (row[0],)


def member_names(database: Path, members: Sequence[str], self_username: str) -> dict[str, str]:
    names = contact_names(database, members)
    labels = {user: "我" if user == self_username else names.get(user, (user,))[0] for user in members}
    counts = Counter(labels.values())
    for user, label in labels.items():
        if user != self_username and (counts[label] > 1 or label == "我"):
            labels[user] = f"{label}（{user}）"
    return labels


def load_contacts(database: Path) -> pd.DataFrame:
    with closing(open_readonly(database)) as connection:
        columns = {row[1] for row in connection.execute('PRAGMA table_info("contact")')}
        if "username" not in columns:
            raise UserError("contact.db 缺少 contact 表或 username 字段，当前数据库结构可能不兼容。")
        if "local_type" not in columns:
            raise UserError("contact.db 缺少联系人类型字段，无法区分通讯录好友与非好友，请使用已验证版本的数据。")
        names = ("username", "nick_name", "remark", "alias")
        selected = [f'"{name}"' if name in columns else f"NULL AS {name}" for name in names]
        # 4.1.13.65：1 为普通已添加联系人，5 为已添加的企业微信联系人。
        # 3 是群内非好友；不能把整个 contact 缓存表作为通讯录。
        conditions = ["local_type IN (1, 5)", "username NOT LIKE '%@chatroom'", "username NOT GLOB 'gh_*'"]
        if "flag" in columns:
            conditions.append("(COALESCE(flag, 0) & 1) = 1")
        if "delete_flag" in columns:
            conditions.append("COALESCE(delete_flag, 0) = 0")
        if "verify_flag" in columns:
            conditions.append("COALESCE(verify_flag, 0) = 0")
        rows = connection.execute(
            "SELECT " + ", ".join(selected) + ' FROM "contact" WHERE ' + " AND ".join(conditions),
        ).fetchall()
    frame = pd.DataFrame.from_records([tuple(row) for row in rows], columns=names)
    frame = frame.fillna("")
    valid = frame["username"].map(lambda value: isinstance(value, str) and bool(value.strip()))
    frame = frame.loc[valid.astype(bool)].copy()
    frame = frame[~frame["username"].str.lower().isin(SYSTEM_CONTACTS)].copy()
    for name in ("remark", "nick_name", "alias"):
        frame[name] = frame[name].map(lambda value: value.strip() if isinstance(value, str) else "")
    frame["display_name"] = frame["remark"].where(frame["remark"] != "", frame["nick_name"])
    frame["display_name"] = frame["display_name"].where(frame["display_name"] != "", frame["username"])
    frame["wechat_id"] = frame["alias"].where(frame["alias"] != "", frame["username"])
    frame["label"] = (
        frame["remark"].where(frame["remark"] != "", "未备注") + " - "
        + frame["nick_name"].where(frame["nick_name"] != "", "未设置昵称") + " - "
        + frame["wechat_id"]
    )
    return frame.drop_duplicates("username").sort_values(["display_name", "username"]).reset_index(drop=True)
