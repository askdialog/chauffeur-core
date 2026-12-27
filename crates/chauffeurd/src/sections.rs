//! Sidebar sections: user-named groups of workspaces, between the pinned workspaces and the
//! others. The daemon keeps them, as it keeps the sidebar's order, so that every window and the
//! CLI agree; every change is published as `RegistryEvent::SectionsChanged`.

use chauffeur_protocol::events::RegistryEvent;
use chauffeur_protocol::model::SectionInfo;

use crate::{Daemon, Error, Result};

/// The longest name kept, in characters.
const NAME_MAX: usize = 60;

pub fn list(d: &Daemon) -> Result<Vec<SectionInfo>> {
    d.store.list_sections()
}

pub(crate) fn repo_mismatch(section: &SectionInfo) -> Error {
    Error::BadRequest(format!(
        "{} requires exactly these repos: {}; choose a matching workspace or use a manual section",
        section.name,
        section.repos.as_deref().unwrap_or_default().join(", ")
    ))
}

/// A section by its id, else by its name (any case).
pub fn resolve(d: &Daemon, key: &str) -> Result<SectionInfo> {
    let sections = list(d)?;
    let key = key.trim();
    let lower = key.to_lowercase();
    sections
        .iter()
        .find(|s| s.id == key)
        .or_else(|| sections.iter().find(|s| s.name.to_lowercase() == lower))
        .cloned()
        .ok_or_else(|| Error::not_found(format!("section {key}")))
}

/// Whether the section has this name, in any case.
pub(crate) fn is_named(section: &SectionInfo, name: &str) -> bool {
    section.name.to_lowercase() == name.to_lowercase()
}

/// The name, its spaces collapsed; refused when empty or one of the sidebar's own headings.
pub(crate) fn clean_name(name: &str) -> Result<String> {
    let name: String = name.split_whitespace().collect::<Vec<_>>().join(" ");
    let name: String = name
        .chars()
        .filter(|c| !c.is_control())
        .take(NAME_MAX)
        .collect();
    if name.is_empty() {
        return Err(Error::BadRequest("a section needs a name".into()));
    }
    let lower = name.to_lowercase();
    if ["pinned", "workspaces", "archived"].contains(&lower.as_str()) {
        return Err(Error::BadRequest(format!(
            "\"{name}\" is a heading of the sidebar already; pick another name"
        )));
    }
    Ok(name)
}

/// A clean name that no other section has.
fn free_name(d: &Daemon, name: &str, except: Option<&str>) -> Result<String> {
    let name = clean_name(name)?;
    if list(d)?
        .iter()
        .any(|s| Some(s.id.as_str()) != except && is_named(s, &name))
    {
        return Err(taken(&name));
    }
    Ok(name)
}

fn taken(name: &str) -> Error {
    Error::Conflict(format!("a section is already named {name}"))
}

/// Tells every client the sections as they are now.
pub fn publish(d: &Daemon) -> Result<Vec<SectionInfo>> {
    let sections = list(d)?;
    d.events.registry(RegistryEvent::SectionsChanged {
        sections: sections.clone(),
    });
    Ok(sections)
}

/// A new section, last of them; `workspace`, when given, is filed in it.
pub fn create(
    d: &Daemon,
    name: &str,
    workspace: Option<&str>,
    repos: &[String],
) -> Result<SectionInfo> {
    insert(d, name, workspace, false, repos)
}

/// A section the daemon files its own workspaces in (the daily reviews', the routines'), its id
/// kept under `key`: the one recorded, even renamed; else one the user named `name` (any case);
/// else a new one, `folded` or not. Once made, folding or moving it is the user's; deleted, it
/// comes back with the next workspace filed in it.
pub(crate) fn owned(d: &Daemon, key: &str, name: &str, folded: bool) -> Result<String> {
    let sections = list(d)?;
    if let Some(id) = d.store.kv_get(key)?
        && sections.iter().any(|s| s.id == id)
    {
        return Ok(id);
    }
    let id = match sections
        .iter()
        .find(|s| s.name.to_lowercase() == name.to_lowercase())
    {
        Some(section) => section.id.clone(),
        None => insert(d, name, None, folded, &[])?.id,
    };
    d.store.kv_set(key, &id)?;
    publish(d)?;
    Ok(id)
}

fn insert(
    d: &Daemon,
    name: &str,
    workspace: Option<&str>,
    folded: bool,
    repos: &[String],
) -> Result<SectionInfo> {
    let name = free_name(d, name, None)?;
    crate::workspaces::check_repo_refs(d.settings.get().forge, repos)?;
    // Checked first: a section is not left behind by a workspace that does not exist.
    let workspace = workspace.map(|w| d.workspaces.row(w)).transpose()?;
    let id = uuid::Uuid::now_v7().to_string();
    if let Some(workspace) = &workspace {
        d.workspaces.check_section_repos(
            workspace,
            &SectionInfo {
                id: id.clone(),
                name: name.clone(),
                folded,
                repos: Some(repos.to_vec()),
                reviews: None,
            },
        )?;
    }
    // Again, as it is added: a workspace created meanwhile may have come with a section of that name.
    if !d.store.insert_section(&id, &name, folded, repos)? {
        return Err(taken(&name));
    }
    publish(d)?;
    if let Some(workspace) = workspace {
        d.workspaces.set_section(&workspace.id, Some(&id))?;
    }
    resolve(d, &id)
}

pub fn set_repos(d: &Daemon, key: &str, repos: &[String]) -> Result<SectionInfo> {
    let section = resolve(d, key)?;
    crate::workspaces::check_repo_refs(d.settings.get().forge, repos)?;
    d.store.set_section_repos(&section.id, repos)?;
    publish(d)?;
    resolve(d, &section.id)
}

pub fn rename(d: &Daemon, key: &str, name: &str) -> Result<SectionInfo> {
    let section = resolve(d, key)?;
    let name = free_name(d, name, Some(&section.id))?;
    d.store.rename_section(&section.id, &name)?;
    publish(d)?;
    // Each of its workspaces carries the name.
    for row in d.store.list_workspaces()? {
        if row.section_id.as_deref() == Some(section.id.as_str()) {
            d.workspaces.publish(&row.id);
        }
    }
    resolve(d, &section.id)
}

pub fn fold(d: &Daemon, key: &str, folded: bool) -> Result<SectionInfo> {
    let section = resolve(d, key)?;
    if section.folded != folded {
        d.store.set_section_folded(&section.id, folded)?;
        publish(d)?;
    }
    resolve(d, &section.id)
}

/// Moves a section above `before`, or last.
pub fn move_to(d: &Daemon, key: &str, before: Option<&str>) -> Result<Vec<SectionInfo>> {
    let section = resolve(d, key)?;
    let before = before.map(|b| resolve(d, b)).transpose()?;
    let mut ids: Vec<String> = list(d)?
        .into_iter()
        .map(|s| s.id)
        .filter(|id| *id != section.id)
        .collect();
    let at = before
        .as_ref()
        .and_then(|b| ids.iter().position(|id| *id == b.id))
        .unwrap_or(ids.len());
    ids.insert(at, section.id);
    d.store.order_sections(&ids)?;
    publish(d)
}

/// Deletes a section: its workspaces, archived ones included, go back to no section. Nothing is
/// lost, so nothing is asked.
pub fn delete(d: &Daemon, key: &str) -> Result<Vec<SectionInfo>> {
    let section = resolve(d, key)?;
    let filed = d.store.delete_section(&section.id)?;
    for id in &filed {
        d.workspaces.publish(id);
    }
    publish(d)
}
