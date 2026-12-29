"use strict";

const contactPicker = {items: [], index: -1};

function updateContactMode() {
  const group = state.groupMode;
  $("select-friends").setAttribute("aria-pressed", String(!group));
  $("select-groups").setAttribute("aria-pressed", String(group));
  $("contact-label").textContent = group ? "群聊" : "联系人";
  $("contact-search").placeholder = group ? "搜索群名、备注或群标识" : "搜索备注、昵称或微信号";
  $("contact-options").setAttribute("aria-label", group ? "群聊列表" : "通讯录好友");
  $("contact-empty").textContent = group ? "没有匹配的群聊。" : "没有匹配的好友。";
  $("sort-by-name").textContent = group ? "群名称" : "备注 / 昵称";
}
async function switchConversation(group) {
  if (state.busy || state.groupMode === group) return;
  const account = state.account;
  if (state.saveTimer || state.saving) await savePreferences();
  if (account !== state.account || state.busy || !state.status.active.valid || state.groupMode === group) return;
  state.groupMode = group;
  state.contacts = []; state.username = "";
  state.updatePending = false; state.updateBaseline = null;
  clearAnalysis(); closeContactPicker(); updateDisabled(); say("");
  $("available-range").textContent = group ? "正在读取群聊…" : "正在读取好友…";
  try { await loadContacts(); }
  catch (error) { $("available-range").textContent = error.message; }
}

function scopedView(username) {
  return state.preferences.accounts?.[state.account]?.views?.[username] || {};
}
async function chooseContact(username, preserve = false) {
  if (username !== state.username && state.username && (state.saveTimer || state.saving)) {
    const account = state.account, serial = state.contactSerial;
    await savePreferences();
    if (account !== state.account || serial !== state.contactSerial || state.busy || !state.status.active.valid) return;
  }
  state.username = username;
  closeContactPicker();
  if (!preserve) {
    state.typeExpanded = false;
    const saved = scopedView(username);
    state.dates = state.preferences.remember.dates ? structuredClone(saved.dates || {}) : {};
    state.viewports = state.preferences.remember.viewports ? structuredClone(saved.viewports || {}) : {};
    state.followLatest = structuredClone(saved.follow_latest || {});
  }
  await loadAnalysis();
}
function contactName(contact) {
  if (state.groupMode && contact.label) return contact.label;
  return contact.display_name || contact.label || contact.username;
}
function contactDetail(contact) {
  if (state.groupMode) return "群标识：" + contact.username;
  return "微信昵称：" + (contact.nick_name || "未设置昵称") + " · 微信号：" + (contact.wechat_id || contact.username);
}
function updateSelectedContact() {
  const contact = state.contacts.find(item => item.username === state.username);
  $("contact-search").value = contact ? contactName(contact) : "";
  $("contact-search").title = contact?.label || "";
  $("contact-subtitle").textContent = contact ? contactDetail(contact) : state.groupMode ? "选择群聊查看统计" : "选择一位好友查看聊天统计";
  $("contact-avatar").textContent = state.groupMode ? "群" : contact ? Array.from(contactName(contact))[0] : "微";
  const unit = state.groupMode ? " 个" : " 位";
  $("contact-note").textContent = (state.groupMode ? "群聊共 " : "通讯录好友共 ") + state.contacts.length + unit +
    " · 有可读取记录 " + state.contacts.filter(item => item.has_messages).length + unit;
}
function closeContactPicker() {
  $("contact-dropdown").hidden = true;
  $("contact-search").setAttribute("aria-expanded", "false");
  $("contact-search").removeAttribute("aria-activedescendant");
  $("contact-toggle").setAttribute("aria-expanded", "false");
  $("contact-toggle").setAttribute("aria-label", state.groupMode ? "展开群聊列表" : "展开联系人列表");
  updateSelectedContact();
}
function highlightContact(index, scroll = false) {
  contactPicker.index = index;
  const entries = $("contact-options").children;
  Array.from(entries).forEach((entry, position) => entry.classList.toggle("is-active", position === index));
  if (index < 0) { $("contact-search").removeAttribute("aria-activedescendant"); return; }
  $("contact-search").setAttribute("aria-activedescendant", entries[index].id);
  if (scroll) entries[index].scrollIntoView({block: "nearest"});
}
function pickContact(username) {
  if (state.busy) return;
  if (username === state.username) { closeContactPicker(); return; }
  say("");
  state.updatePending = false;
  state.updateBaseline = null;
  $("update-summary").hidden = true;
  chooseContact(username);
}
function listedContacts(search = "") {
  search = search.toLocaleLowerCase().trim();
  return state.contacts.filter(contact => (!state.contactList.only_with_messages || contact.has_messages) &&
    [contact.label, contact.display_name, contact.nick_name, contact.wechat_id, contact.username]
      .some(value => String(value || "").toLocaleLowerCase().includes(search))).sort((left, right) =>
        (state.contactList.sort === "recent" ? (right.last_message_time || "").localeCompare(left.last_message_time || "") : 0) ||
        contactName(left).localeCompare(contactName(right), "zh-CN") || left.username.localeCompare(right.username));
}
function populateContacts() {
  const search = $("contact-search").value.toLocaleLowerCase().trim();
  contactPicker.items = listedContacts(search);
  $("contact-options").replaceChildren();
  contactPicker.items.forEach((contact, index) => {
    const entry = document.createElement("button");
    entry.type = "button"; entry.tabIndex = -1;
    entry.id = "contact-option-" + index; entry.className = "contact-option";
    entry.setAttribute("role", "option");
    entry.setAttribute("aria-selected", String(contact.username === state.username));
    const avatar = document.createElement("span");
    avatar.className = "contact-avatar"; avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = Array.from(contactName(contact))[0];
    const description = document.createElement("span");
    description.className = "contact-description";
    const name = document.createElement("span");
    name.className = "contact-name"; name.textContent = contactName(contact);
    const detail = document.createElement("span");
    detail.className = "muted small"; detail.textContent = contactDetail(contact) +
      (contact.last_message_time ? " · 最近：" + contact.last_message_time.slice(0, 10) : " · 暂无记录");
    description.append(name, detail); entry.append(avatar, description);
    if (contact.username === state.username) {
      const check = document.createElement("span");
      check.className = "contact-check"; check.textContent = "✓"; check.setAttribute("aria-hidden", "true");
      entry.append(check);
    }
    entry.addEventListener("mousedown", event => event.preventDefault());
    entry.addEventListener("click", () => pickContact(contact.username));
    $("contact-options").append(entry);
  });
  $("contact-results").textContent = (search ? "匹配 " : "共 ") + contactPicker.items.length +
    (state.groupMode ? " 个群聊" : " 位好友") + (search ? "" : " · 输入关键词搜索");
  $("contact-empty").hidden = !!contactPicker.items.length;
  const selected = contactPicker.items.findIndex(contact => contact.username === state.username);
  highlightContact(selected >= 0 ? selected : contactPicker.items.length ? 0 : -1);
}
function openContactPicker() {
  if (state.busy || !$("contact-dropdown").hidden) return;
  $("contact-dropdown").hidden = false;
  $("contact-search").value = "";
  $("contact-search").setAttribute("aria-expanded", "true");
  $("contact-toggle").setAttribute("aria-expanded", "true");
  $("contact-toggle").setAttribute("aria-label", state.groupMode ? "收起群聊列表" : "收起联系人列表");
  populateContacts();
  $("contact-search").focus();
}
function installContactEvents() {
  $("select-friends").addEventListener("click", () => switchConversation(false));
  $("select-groups").addEventListener("click", () => switchConversation(true));
  $("contacts-with-messages").checked = state.contactList.only_with_messages;
  $("contact-sort").value = state.contactList.sort;
  for (const id of ["contacts-with-messages", "contact-sort"]) {
    $(id).addEventListener("change", async () => {
      state.contactList = {only_with_messages: $("contacts-with-messages").checked, sort: $("contact-sort").value};
      try { await selectFromContacts(true); scheduleSave(); } catch (error) { say(error.message, true); }
    });
  }
  const input = $("contact-search");
  input.addEventListener("focus", openContactPicker);
  input.addEventListener("input", () => {
    if (state.busy) return;
    $("contact-dropdown").hidden = false;
    input.setAttribute("aria-expanded", "true");
    $("contact-toggle").setAttribute("aria-expanded", "true");
    $("contact-toggle").setAttribute("aria-label", "收起联系人列表");
    populateContacts();
  });
  input.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if ($("contact-dropdown").hidden) { openContactPicker(); return; }
      if (contactPicker.items.length) {
        const step = event.key === "ArrowDown" ? 1 : -1;
        highlightContact((contactPicker.index + step + contactPicker.items.length) % contactPicker.items.length, true);
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if ($("contact-dropdown").hidden) openContactPicker();
      else if (contactPicker.index >= 0) pickContact(contactPicker.items[contactPicker.index].username);
    } else if (event.key === "Escape") {
      event.preventDefault(); closeContactPicker(); input.select();
    } else if (event.key === "Tab") closeContactPicker();
  });
  $("contact-toggle").addEventListener("click", () => {
    if ($("contact-dropdown").hidden) openContactPicker(); else closeContactPicker();
  });
  document.addEventListener("click", event => {
    if (!$("contact-picker").contains(event.target) && !$("contact-dropdown").hidden) closeContactPicker();
  });
}
async function loadContacts(preserve = false) {
  const account = state.account, group = state.groupMode;
  const serial = ++state.contactSerial;
  const current = () => serial === state.contactSerial && account === state.account && state.status.active.valid;
  updateContactMode();
  state.contactsLoaded = false;
  state.loadingContacts = true;
  let response;
  try {
    response = await api("/api/contacts?account=" + encodeURIComponent(account) + (group ? "&kind=group" : ""));
  } catch (error) {
    if (current()) throw error;
    return;
  } finally {
    if (serial === state.contactSerial) state.loadingContacts = false;
  }
  if (!current()) return;
  state.contacts = response.contacts;
  state.contactsLoaded = true;
  $("analysis").hidden = false;
  updateDisabled();
  await selectFromContacts(preserve, true);
}
async function selectFromContacts(preserve, reload = false) {
  const eligible = listedContacts();
  if (!eligible.length) {
    state.username = ""; clearAnalysis();
    closeContactPicker(); updateDisabled();
    const kind = state.groupMode ? "群聊" : "好友";
    $("available-range").textContent = state.contacts.length ?
      "当前筛选下没有可读取记录，可切换筛选查看全部" + kind + "。" : "当前副本中没有找到" + kind + "。";
    return;
  }
  const validCurrent = preserve && eligible.some(contact => contact.username === state.username);
  if (validCurrent && !reload) {
    closeContactPicker();
    return;
  }
  let username = state.username;
  if (!validCurrent) {
    const remembered = state.preferences.remember.contact ?
      state.preferences.accounts?.[state.account]?.selected_contact : "";
    if (typeof remembered === "string" && remembered && remembered.endsWith("@chatroom") === state.groupMode &&
        !eligible.some(contact => contact.username === remembered)) say("上次选择的会话不在列表中，已切换。");
    username = eligible.some(contact => contact.username === remembered) ? remembered : eligible[0].username;
  }
  await chooseContact(username, validCurrent);
}
