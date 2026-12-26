"use strict";

const contactPicker = {items: [], index: -1};

function scopedView(username) {
  return state.preferences.accounts?.[state.account]?.views?.[username] || {};
}
async function chooseContact(username, preserve = false) {
  if (username !== state.username && state.username && (state.saveTimer || state.saving)) {
    const account = state.account;
    await savePreferences();
    if (account !== state.account || state.busy || !state.status.active.valid) return;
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
function contactName(contact) { return contact.display_name || contact.label || contact.username; }
function contactDetail(contact) {
  return "微信昵称：" + (contact.nick_name || "未设置昵称") + " · 微信号：" + (contact.wechat_id || contact.username);
}
function updateSelectedContact() {
  const contact = state.contacts.find(item => item.username === state.username);
  $("contact-search").value = contact ? contactName(contact) : "";
  $("contact-search").title = contact?.label || "";
  $("contact-subtitle").textContent = contact ? contactDetail(contact) : "选择一位好友查看聊天统计";
  $("contact-avatar").textContent = contact ? Array.from(contactName(contact))[0] : "微";
  $("contact-note").textContent = "通讯录好友共 " + state.contacts.length + " 位 · 有可读取记录 " + state.contacts.filter(item => item.has_messages).length + " 位";
}
function closeContactPicker() {
  $("contact-dropdown").hidden = true;
  $("contact-search").setAttribute("aria-expanded", "false");
  $("contact-search").removeAttribute("aria-activedescendant");
  $("contact-toggle").setAttribute("aria-expanded", "false");
  $("contact-toggle").setAttribute("aria-label", "展开联系人列表");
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
  $("contact-results").textContent = search ? "匹配 " + contactPicker.items.length + " 位好友" : "共 " + state.contacts.length + " 位好友 · 输入关键词搜索";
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
  $("contact-toggle").setAttribute("aria-label", "收起联系人列表");
  populateContacts();
  $("contact-search").focus();
}
function installContactEvents() {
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
  const account = state.account;
  state.contactsLoaded = false;
  const response = await api("/api/contacts?account=" + encodeURIComponent(account));
  if (account !== state.account || !state.status.active.valid) return;
  state.contacts = response.contacts;
  state.contactsLoaded = true;
  updateDisabled();
  await selectFromContacts(preserve, true);
}
async function selectFromContacts(preserve, reload = false) {
  const eligible = listedContacts();
  if (!eligible.length) {
    state.username = ""; clearAnalysis();
    closeContactPicker(); updateDisabled();
    $("analysis").hidden = !state.contacts.length;
    if (!state.contacts.length) { say("没有找到通讯录好友。"); return; }
    $("available-range").textContent = "当前筛选下没有可读取记录，可切换筛选查看全部好友。";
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
    if (remembered && !eligible.some(contact => contact.username === remembered)) say("上次选择的好友不在列表中，已切换。");
    username = eligible.some(contact => contact.username === remembered) ? remembered : eligible[0].username;
  }
  await chooseContact(username, validCurrent);
}
