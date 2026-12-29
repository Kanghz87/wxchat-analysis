from collections.abc import Sequence
from contextlib import closing
from datetime import date, datetime
import hashlib
from pathlib import Path
import sqlite3

import pandas as pd

from core.contacts import is_group
from core.sqlite_utils import open_readonly
from core.text import decode_blob_text
from core.logging_utils import log_failure
from core.message_types import MESSAGE_PARSE_VERSION, REFERENCE_TYPE, message_type_label, reference_reply
from core.errors import UserError

FRAME_COLUMNS = [
    "timestamp", "date", "hour", "weekday", "sender", "local_type",
    "content", "char_count", "sort_seq", "local_id", "source_db", "message_type", "is_reference",
]
WANTED = ("local_id", "local_type", "real_sender_id", "create_time", "message_content", "compress_content", "sort_seq")
REQUIRED = {"local_type", "real_sender_id", "create_time"}
SENDER_RESOLUTION_VERSION = 2
# datetime 精度为微秒，向内取整后直接比较，避免为每条消息额外构造 Timestamp。
MIN_MESSAGE_TIME = pd.Timestamp.min.ceil("us").to_pydatetime()
MAX_MESSAGE_TIME = pd.Timestamp.max.floor("us").to_pydatetime()


def conversation_table(username: str) -> str:
    return "Msg_" + hashlib.md5(username.encode("utf-8")).hexdigest()


def _message_time(value: object) -> datetime | None:
    """联系人排序和消息读取使用相同的本机时间、pandas 纳秒范围。"""
    if not isinstance(value, (int, float)):
        return None
    try:
        timestamp = datetime.fromtimestamp(value)
    except (ValueError, TypeError, OSError, OverflowError):
        return None
    return timestamp if MIN_MESSAGE_TIME <= timestamp <= MAX_MESSAGE_TIME else None


def contact_activity(
    databases: Sequence[Path], usernames: Sequence[str], *, as_of: date | None = None,
) -> dict[str, datetime | None]:
    """读取会话是否有记录及末尾时间，不加载或解码消息正文。"""
    today = as_of or date.today()
    latest: dict[str, datetime | None] = dict.fromkeys(usernames)
    tables = {conversation_table(username): username for username in usernames}
    for database in databases:
        try:
            with closing(open_readonly(database)) as connection:
                existing = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
                for table in tables.keys() & existing:
                    columns = {row[1] for row in connection.execute(f'PRAGMA table_info("{table}")')}
                    if not REQUIRED.issubset(columns):
                        continue
                    value = connection.execute(f'SELECT MAX(create_time) FROM "{table}"').fetchone()[0]
                    if value is None:
                        continue
                    timestamp = _message_time(value)
                    if timestamp is None or timestamp.date() > today:
                        # 仅异常会话回退，避免无效或未来时间遮住其余记录。
                        for row in connection.execute(f'SELECT create_time FROM "{table}" ORDER BY create_time DESC'):
                            timestamp = _message_time(row[0])
                            if timestamp is not None and timestamp.date() <= today:
                                break
                        else:
                            continue
                    username = tables[table]
                    if latest[username] is None or timestamp > latest[username]:
                        latest[username] = timestamp
        except sqlite3.DatabaseError as error:
            log_failure("读取联系人记录索引", error)
            raise UserError(f"{database.name} 无法读取联系人记录索引，请更新分析副本。") from None
    return latest


def group_usernames(databases: Sequence[Path]) -> set[str]:
    """补充未保存到通讯录、但可在消息分片中识别的群。"""
    groups = set()
    for database in databases:
        with closing(open_readonly(database)) as connection:
            columns = {row[1] for row in connection.execute('PRAGMA table_info("Name2Id")')}
            if "user_name" in columns:
                rows = connection.execute("SELECT user_name FROM Name2Id WHERE user_name GLOB '*@chatroom'")
                groups.update(row[0] for row in rows if is_group(row[0]))
    return groups


def sender_mapping(connection: sqlite3.Connection, usernames: Sequence[str] | None = None) -> dict[int, str]:
    """real_sender_id 对应当前分片 Name2Id 的 rowid，不是固定的收发方向。"""
    columns = {row[1] for row in connection.execute('PRAGMA table_info("Name2Id")')}
    if "user_name" not in columns:
        return {}
    sql = 'SELECT rowid, user_name FROM "Name2Id"'
    if usernames is not None:
        sql += " WHERE user_name IN (" + ", ".join("?" for _ in usernames) + ")"
    return {
        row[0]: row[1] for row in connection.execute(sql, usernames or ())
        if isinstance(row[1], str) and row[1]
    }


def resolve_self_username(databases: Sequence[Path], source: str | Path) -> str | None:
    """从账号目录取候选 username，并用实际映射表核实；无法确认时不猜 ID=2。"""
    source_path = Path(source)
    account_folder = source_path.parent.name if source_path.name.lower() == "db_storage" else source_path.name
    candidates = (account_folder, account_folder.rsplit("_", 1)[0])
    matches: set[str] = set()
    for database in databases:
        with closing(open_readonly(database)) as connection:
            matches.update(name for name in sender_mapping(connection, candidates).values() if name in candidates)
    return next(iter(matches)) if len(matches) == 1 else None


def classify_sender(sender_id: int, local_type: int, mapping: dict[int, str], username: str, self_username: str | None) -> str:
    sender_username = mapping.get(sender_id)
    if self_username and sender_username == self_username:
        return "我"
    if sender_username == username:
        return "对方"
    if local_type == 10000:
        return "系统"
    return "未识别"


def group_sender(member: str | None, kind: str, self_username: str | None) -> tuple[str, str | None]:
    """方向列沿用已有统计口径，成员按各分片核实的 username 区分。"""
    if kind in ("系统消息", "系统通知"):
        return "系统", None
    if not member or not member.strip() or is_group(member):
        return "未识别", None
    return ("我" if member == self_username else "对方"), member


def _group_text(text: str, member: str) -> str:
    # 只去掉与分片发送者一致的群消息前缀，保留正文中的昵称和冒号。
    for separator in (":\n", ":\r\n"):
        prefix = member + separator
        if text.startswith(prefix):
            return text[len(prefix):].strip()
    return text


def load_messages(
    databases: Sequence[Path], username: str, self_username: str | None = None, *, as_of: date | None = None,
) -> pd.DataFrame:
    table = conversation_table(username)
    today = as_of or date.today()
    group = is_group(username)
    members = []
    participants = (username, self_username) if self_username else (username,)
    records = []
    warnings = []
    bad_times = future_times = undecoded = unknown_senders = unparsed_replies = 0
    for database in databases:
        try:
            with closing(open_readonly(database)) as connection:
                columns = {row[1] for row in connection.execute(f'PRAGMA table_info("{table}")')}
                if not columns:
                    continue
                missing = REQUIRED - columns
                if missing:
                    warnings.append(f"{database.name} 会话表缺少 {', '.join(sorted(missing))}，已跳过该分片，统计不完整。")
                    continue
                mapping = sender_mapping(connection, None if group else participants)
                if not mapping:
                    warnings.append(f"{database.name} 缺少有效发送者映射，无法确认的发送者会标记为“未识别”。")
                # 用 NULL 补齐缺失的可选列，各分片可以按同一个顺序解包。
                selected = ", ".join(f'"{name}"' if name in columns else "NULL" for name in WANTED)
                sql = f'SELECT {selected} FROM "{table}"'
                for row in connection.execute(sql):
                    local_id, local_type, sender_id, created, message, compressed_message, sort_seq = row
                    timestamp = _message_time(created)
                    if timestamp is None:
                        bad_times += 1
                        continue
                    day = timestamp.date()
                    if day > today:
                        future_times += 1
                        continue
                    content = ""
                    kind = message_type_label(local_type)
                    if group:
                        sender, member = group_sender(mapping.get(sender_id), kind, self_username)
                        members.append(member)
                    else:
                        sender = classify_sender(sender_id, local_type, mapping, username, self_username)
                        member = None
                    is_reference = local_type == REFERENCE_TYPE
                    if local_type == 1:
                        plain = decode_blob_text(message)
                        compressed = decode_blob_text(compressed_message)
                        if member:
                            plain = _group_text(plain, member)
                            compressed = _group_text(compressed, member)
                        content = compressed if len(compressed) > len(plain) else plain
                        undecoded += not bool(content)
                    elif local_type in (REFERENCE_TYPE, 49):
                        reply = reference_reply(message, compressed_message)
                        if reply is not None:
                            kind, content = reply
                            is_reference = True
                        elif is_reference:
                            kind = "其他"
                            unparsed_replies += 1
                    unknown_senders += sender == "未识别"
                    records.append((
                        timestamp, day, timestamp.hour, timestamp.weekday(), sender, local_type,
                        content, len(content), sort_seq or 0, local_id or 0, database.name, kind, is_reference,
                    ))
        except sqlite3.DatabaseError as error:
            log_failure("读取消息分片", error)
            warnings.append(f"{database.name} 读取失败，统计不完整；请重新初始化。")
    frame = pd.DataFrame.from_records(records, columns=FRAME_COLUMNS)
    del records
    if group:
        frame["member"] = members
        del members
    frame["timestamp"] = pd.to_datetime(frame["timestamp"])
    if not frame.empty:
        frame = frame.sort_values(["timestamp", "sort_seq", "source_db", "local_id"], kind="stable", ignore_index=True)
    if bad_times:
        warnings.append(f"{bad_times} 条消息时间无效，已排除；统计不完整。")
    if future_times:
        warnings.append(f"{future_times} 条消息的日期晚于今天，已暂时排除。到对应日期后会自动计入。")
    if undecoded:
        warnings.append(f"{undecoded} 条文字消息未能解析正文；已计入消息数量，不列入最长文字消息。")
    if unknown_senders:
        warnings.append(f"{unknown_senders} 条消息未能确认发送者，已标记为“未识别”。计入总消息，不计入个人发送数量。")
    if unparsed_replies:
        warnings.append(f"{unparsed_replies} 条引用回复正文未能解析；已计入引用次数，消息类型归为“其他”。")
    frame.attrs["warnings"] = warnings
    frame.attrs["self_username"] = self_username
    frame.attrs["sender_resolution_version"] = SENDER_RESOLUTION_VERSION
    frame.attrs["message_parse_version"] = MESSAGE_PARSE_VERSION
    return frame
