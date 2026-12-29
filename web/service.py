"""网页调用的工作区与分析服务；不依赖 Streamlit。"""
from collections.abc import Callable
import hashlib
import os
from datetime import date
from pathlib import Path
from threading import Lock, RLock
from uuid import uuid4

from analysis.text_stats import text_statistics, visible_text_statistics
from core.contacts import contact_names, is_group, load_contacts, member_names
from core.errors import UserError
from core.key_extract import extract_keys, verify_key
from core.messages import contact_activity, group_usernames, load_messages, resolve_self_username
from core.paths import WORKSPACE_ROOT, discover_data_path, message_databases
from core.refresh import refresh_workspace
from core.version import VERIFIED_VERSION, detect_version
from core.workspace import (
    create_copy, decrypt_workspace, file_signature, load_keys, promote_pending, raw_databases,
    read_manifest, record_validation, recover_interrupted_promotion, save_keys, validate_workspace,
)
from web.data import analysis_data, day_details, records
from web.preferences import Preferences
from web.tasks import BusyError, Tasks, error_message


class Service:
    def __init__(self, root: Path = WORKSPACE_ROOT):
        self.root = root
        self.lock = RLock()
        self.text_lock = Lock()
        self.tasks = Tasks()
        self.preferences = Preferences(root / "preferences.json")
        self.pending_info = None
        self._invalidate("")
        self.version = detect_version() or ""

    def _invalidate(self, message: str) -> None:
        self.active_info = {"valid": False, "error": message, "account": ""}
        self.active_signature = None
        self._reset_analysis("")

    def _reset_analysis(self, version: str) -> None:
        self.data_version = version
        self.analysis_day = date.today()
        self.message_paths: tuple[Path, ...] = ()
        self.self_username = None
        self.contacts_cache = self.groups_cache = self.message_cache = self.text_stats_cache = None

    def startup(self) -> None:
        self.tasks.submit("validate", self._startup)

    def _startup(self, progress) -> None:
        with self.lock:
            recover_interrupted_promotion()
            progress("正在检查已有分析副本……")
            if (self.root / "active").exists():
                try:
                    self._activate(verify=True, progress=progress)
                except Exception as error:
                    self._invalidate(error_message("验证已有工作区", error))
                    raise
            self._pending()
            progress("本地数据库检查完成。")

    def _signature(self) -> tuple[tuple[str, int, int], ...]:
        return file_signature(self.root / "active")

    def _activate(self, verify: bool, progress: Callable[[str], None] | None = None, *, force: bool = False) -> None:
        active = self.root / "active"
        if verify:
            validate_workspace(active, progress or (lambda _: None), force=force)
        manifest = read_manifest(active)
        normalized = os.path.normcase(str(Path(manifest["source"]).resolve()))
        signature = self._signature()
        if not verify or signature != self.active_signature:
            self._reset_analysis(uuid4().hex)
        self.active_signature = signature
        self.active_info = {
            "valid": True, "error": "", "source": manifest["source"], "path": str(active),
            "copied_at": manifest["created_at"], "version": manifest["version"],
            "databases": list(manifest["decrypted"]), "reference_test": manifest.get("reference_test", False),
            "account": hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:24],
            "data_version": self.data_version,
        }
        if not verify:
            # refresh/decrypt 已逐库通过完整性检查，记录签名供下次快速校验。
            record_validation(active)

    def _pending(self) -> None:
        # 轮询期间保留上一次完整结果，读取失败时清除过期状态。
        try:
            self.pending_info = self._read_pending()
        except Exception:
            self.pending_info = None
            raise

    def _read_pending(self) -> dict | None:
        pending = self.root / "pending"
        if not (pending / "metadata" / "manifest.json").is_file():
            return None
        manifest = read_manifest(pending)
        verified = {}
        if manifest["stage"] in ("copied", "ready"):
            try:
                keys = load_keys(pending)
            except UserError:
                keys = {}
            verified = {name: verify_key(keys.get(name, b""), raw) for name, raw in raw_databases(pending).items()}
        return {
            "stage": manifest["stage"], "source": manifest["source"], "path": str(pending),
            "files": list(manifest["files"]), "keys": verified,
        }

    def status(self) -> dict:
        return {"version": self.version, "verified_version": VERIFIED_VERSION, "active": dict(self.active_info),
                "pending": self.pending_info, "task": self.tasks.snapshot(), "today": date.today().isoformat()}

    def _ready(self) -> None:
        if self.tasks.busy:
            raise BusyError("正在处理本地数据库，请等待完成。")
        if not self.active_info["valid"]:
            raise UserError(self.active_info["error"] or "请先完成分析副本的创建、密钥提取和解密。")
        try:
            if self._signature() != self.active_signature:
                self._activate(verify=True)
        except Exception as error:
            self._invalidate(error_message("验证工作区变化", error))
            raise UserError(self.active_info["error"]) from None

    def checked_account(self, expected: str | None) -> str:
        account = self.active_info["account"]
        if expected is not None and expected != account:
            raise BusyError("当前账号已切换，请等待页面刷新。")
        return account

    def _groups(self, database: Path) -> list[dict]:
        names = contact_names(database)
        groups = sorted(names.keys() | group_usernames(self.message_paths))
        latest = contact_activity(self.message_paths, groups, as_of=self.analysis_day)
        result = []
        for group in groups:
            last = latest[group]
            if group not in names and last is None:
                continue
            labels = names.get(group, (group,))
            result.append({
                "username": group, "display_name": labels[0], "label": " · ".join(labels),
                "has_messages": last is not None, "last_message_time": last.isoformat() if last else "",
            })
        return result

    def contacts(self, account: str | None = None, *, groups: bool = False) -> list[dict]:
        if self.tasks.busy:
            raise BusyError("正在处理本地数据库，请等待完成。")
        with self.lock:
            self._ready()
            self.checked_account(account)
            if self.analysis_day != date.today():
                # 跨天后原先排除的记录可能已可读取，旧日历和分词结果也要失效。
                self._reset_analysis(uuid4().hex)
                self.active_info = {**self.active_info, "data_version": self.data_version}
            plain = self.root / "active" / "decrypted"
            if not self.message_paths:
                self.message_paths = tuple(message_databases(plain))
            if groups:
                if self.groups_cache is None:
                    self.groups_cache = self._groups(plain / "contact.db")
                return self.groups_cache
            if self.contacts_cache is None:
                contacts = load_contacts(plain / "contact.db")
                latest = contact_activity(self.message_paths, contacts["username"].tolist(), as_of=self.analysis_day)
                contacts["has_messages"] = contacts["username"].map(lambda username: latest[username] is not None)
                contacts["last_message_time"] = contacts["username"].map(lambda username: latest[username].isoformat() if latest[username] else "")
                columns = ["username", "label", "display_name", "nick_name", "wechat_id", "has_messages", "last_message_time"]
                self.contacts_cache = records(contacts[columns])
            return self.contacts_cache

    def _text_result(self, messages: tuple, version: str) -> dict:
        # 分词只读已加载的消息，期间允许切换联系人、查看当天、筛选和校验。
        with self.text_lock:
            with self.lock:
                if version != self.data_version:
                    raise BusyError("分析副本已变化，请重新加载。")
                stats = self.text_stats_cache if messages is self.message_cache else None
            if stats is None:
                stats = text_statistics(messages[1])
                with self.lock:
                    if version != self.data_version:
                        raise BusyError("分析副本已变化，请重新加载。")
                    if messages is self.message_cache:
                        self.text_stats_cache = stats
            ignored = self.preferences.read()["ignored_words"]
            return {"text_stats": visible_text_statistics(stats, ignored), "ignored_words": ignored}

    def analyze(self, payload: dict) -> dict:
        if self.tasks.busy:
            raise BusyError("正在处理本地数据库，请等待完成。")
        part = payload.get("part", "full")
        if part not in ("full", "overview", "chart", "text", "longest"):
            raise UserError("分析请求无效。")
        with self.lock:
            username = payload.get("username")
            group = is_group(username)
            available = self.contacts(payload.get("account"), groups=group)
            version = self.data_version
            if payload.get("data_version", version) != version:
                raise BusyError("分析副本已变化，请重新加载。")
            if not any(item["username"] == username for item in available):
                raise UserError("当前副本中没有找到所选会话，请重新选择。")
            if self.message_cache is None or self.message_cache[0] != username:
                if self.self_username is None:
                    self.self_username = resolve_self_username(self.message_paths, self.active_info["source"])
                    if self.self_username is None:
                        raise UserError("无法确认本账号发送者映射，请从实际微信账号目录重新初始化。")
                frame = load_messages(self.message_paths, username, self.self_username, as_of=self.analysis_day)
                if group:
                    members = frame["member"].dropna().unique().tolist()
                    names = member_names(self.root / "active/decrypted/contact.db", members, self.self_username)
                    frame["member_name"] = frame["member"].map(names)
                self.message_cache = (username, frame, len(self.message_paths))
                self.text_stats_cache = None
            messages = self.message_cache
            _, frame, shards = messages
            if "day" in payload:
                return day_details(frame, payload["day"])
            if part in ("chart", "longest"):
                return analysis_data(frame, payload, shards)
            if part == "overview":
                include_history = payload.get("history_version") != version
                result = analysis_data(frame, payload, shards, include_history=include_history)
                result["data_version"] = version
                return result
            result = analysis_data(frame, payload, shards) if part == "full" else {}
        result.update(self._text_result(messages, version))
        return result

    def submit(self, payload: dict) -> dict:
        if self.tasks.busy:
            raise BusyError("已有任务正在运行，请等待完成。")
        action = payload.get("action")
        if action not in ("copy", "extract", "decrypt", "refresh", "verify"):
            raise UserError("未知的数据库操作。")
        version = payload.get("version") or self.version or VERIFIED_VERSION
        if not isinstance(version, str) or len(version) > 50:
            raise UserError("微信版本无效。")
        source = discover_data_path(payload.get("source", "")) if action == "copy" else None

        def operation(progress) -> None:
            with self.lock:
                try:
                    pending = self.root / "pending"
                    if action == "copy":
                        create_copy(source, version, progress)
                    elif action == "extract":
                        databases = raw_databases(pending)
                        try:
                            keys = {name: value for name, value in load_keys(pending).items()
                                    if name in databases and verify_key(value, databases[name])}
                        except UserError:
                            keys = {}
                        missing = {name: raw for name, raw in databases.items() if name not in keys}
                        keys.update(extract_keys(missing, progress) if missing else {})
                        save_keys(pending, keys)
                        unresolved = [name for name, raw in databases.items() if not verify_key(keys.get(name, b""), raw)]
                        if unresolved:
                            raise UserError("以下数据库未找到有效 key：" + "、".join(unresolved))
                    elif action == "verify":
                        if not self.active_info["valid"] and not self.active_info["error"]:
                            raise UserError("当前没有可校验的分析副本。")
                        try:
                            self._activate(verify=True, progress=progress, force=True)
                        except Exception:
                            self._invalidate("当前副本校验失败，请重试完整校验或重新初始化。")
                            raise
                        progress("完整校验通过。")
                    elif action == "decrypt":
                        decrypt_workspace(pending, progress)
                        load_contacts(pending / "decrypted" / "contact.db")
                        if resolve_self_username(message_databases(pending / "decrypted"), read_manifest(pending)["source"]) is None:
                            raise UserError("无法确认新副本的本账号发送者映射，未替换 active。")
                        promote_pending()
                        self._activate(verify=False)
                    else:
                        refresh_workspace(version, progress)
                        self._activate(verify=False)
                finally:
                    self._pending()
        return self.tasks.submit(action, operation)
