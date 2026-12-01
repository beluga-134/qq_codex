//! 联系人状态 ContactStore：自己的资料 + WSL 终端联系人。
//! 2026-12-01 砍掉了聊天假机器人（演示联系人、消息收发、自动回复、聊天式假终端），
//! OICQ 只剩"终端 + 项目"两条线；本模块只管联系人和在线状态。

use crate::types::*;
use std::sync::Mutex;
use tauri::State;

#[derive(Debug)]
pub(crate) struct ContactStore {
    pub(crate) current_user: Contact,
    pub(crate) contacts: Vec<Contact>,
    pub(crate) active_contact_id: String,
}

impl ContactStore {
    /// 启动时的初始状态：一个默认 WSL 终端，选中它
    pub(crate) fn new() -> Self {
        let now = now_ms();
        Self {
            current_user: Contact {
                id: SELF_ID.into(),
                display_name: "小鲸".into(),
                account: "10001".into(),
                avatar_seed: "self".into(),
                presence: "online".into(),
                status_message: "今天也要保持联络".into(),
                group: "self".into(),
                unread_count: 0,
                last_message: String::new(),
                last_message_at: now,
            },
            contacts: vec![terminal_contact(TERMINAL_ID, "WSL 终端", "WSL SHELL", now)],
            active_contact_id: TERMINAL_ID.into(),
        }
    }

    pub(crate) fn snapshot(&self) -> AppSnapshot {
        AppSnapshot {
            current_user: self.current_user.clone(),
            contacts: self.contacts.clone(),
            active_contact_id: self.active_contact_id.clone(),
        }
    }

    pub(crate) fn create_terminal_contact(&mut self) -> Contact {
        let mut ordinal = 2_u32;
        let (id, display_name, account) = loop {
            let id = format!("terminal-{ordinal}");
            if self.contacts.iter().all(|contact| contact.id != id) {
                break (
                    id,
                    format!("WSL 终端 {ordinal}"),
                    format!("WSL SHELL #{ordinal}"),
                );
            }
            ordinal = ordinal.saturating_add(1);
        };
        let contact = terminal_contact(&id, &display_name, &account, now_ms());
        self.contacts.push(contact.clone());
        self.active_contact_id = id;
        contact
    }

    pub(crate) fn rename_terminal_contact(
        &mut self,
        contact_id: &str,
        display_name: &str,
    ) -> Result<Contact, String> {
        if !is_terminal_contact_id(contact_id) {
            return Err("只能重命名 WSL 终端".into());
        }
        let display_name = normalize_terminal_name(display_name)?;
        let contact = self
            .contacts
            .iter_mut()
            .find(|contact| contact.id == contact_id)
            .ok_or_else(|| format!("找不到终端：{contact_id}"))?;
        contact.display_name = display_name;
        Ok(contact.clone())
    }

    pub(crate) fn set_presence(&mut self, presence: &str) -> Result<Contact, String> {
        let mut presence = presence.trim().to_ascii_lowercase();
        if presence == "invisible" {
            presence = "offline".into();
        }
        if !matches!(presence.as_str(), "online" | "away" | "busy" | "offline") {
            return Err("状态必须是 online、away、busy 或 offline".into());
        }
        self.current_user.presence = presence;
        Ok(self.current_user.clone())
    }

    pub(crate) fn contact(&self, contact_id: &str) -> Result<&Contact, String> {
        self.contacts
            .iter()
            .find(|contact| contact.id == contact_id)
            .ok_or_else(|| format!("找不到联系人：{contact_id}"))
    }
}

fn terminal_contact(id: &str, display_name: &str, account: &str, now: u64) -> Contact {
    Contact {
        id: id.into(),
        display_name: display_name.into(),
        account: account.into(),
        avatar_seed: "terminal".into(),
        presence: "online".into(),
        status_message: "WSL2 默认发行版 · Linux shell".into(),
        group: "工具".into(),
        unread_count: 0,
        last_message: String::new(),
        last_message_at: now,
    }
}

pub(crate) fn is_terminal_contact_id(contact_id: &str) -> bool {
    contact_id == TERMINAL_ID
        || contact_id
            .strip_prefix("terminal-")
            .map(|suffix| {
                !suffix.is_empty() && suffix.chars().all(|character| character.is_ascii_digit())
            })
            .unwrap_or(false)
}

pub(crate) fn normalize_terminal_name(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("终端名称不能为空".into());
    }
    if trimmed.chars().count() > 24 {
        return Err("终端名称不能超过 24 个字符".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("终端名称包含不支持的控制字符".into());
    }
    Ok(trimmed.into())
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

pub(crate) type ManagedContacts = Mutex<ContactStore>;

#[tauri::command]
pub(crate) fn bootstrap(state: State<'_, ManagedContacts>) -> Result<AppSnapshot, String> {
    let store = state
        .lock()
        .map_err(|_| "联系人状态暂时不可用".to_string())?;
    Ok(store.snapshot())
}

#[tauri::command]
pub(crate) fn create_terminal_contact(
    state: State<'_, ManagedContacts>,
) -> Result<Contact, String> {
    let mut store = state
        .lock()
        .map_err(|_| "联系人状态暂时不可用".to_string())?;
    Ok(store.create_terminal_contact())
}

#[tauri::command]
pub(crate) fn rename_terminal_contact(
    contact_id: String,
    display_name: String,
    state: State<'_, ManagedContacts>,
) -> Result<Contact, String> {
    let mut store = state
        .lock()
        .map_err(|_| "联系人状态暂时不可用".to_string())?;
    store.rename_terminal_contact(&contact_id, &display_name)
}

#[tauri::command]
pub(crate) fn set_presence(
    presence: String,
    state: State<'_, ManagedContacts>,
) -> Result<Contact, String> {
    let mut store = state
        .lock()
        .map_err(|_| "联系人状态暂时不可用".to_string())?;
    store.set_presence(&presence)
}
