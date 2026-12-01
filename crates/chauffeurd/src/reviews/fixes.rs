//! Applying a subject's fix in the user's own files, and taking it back
//! (docs/adr/reviews-subjects-and-decisions.md): personal instructions in `~/.claude/CLAUDE.md`
//! and `~/.codex/AGENTS.md`, through Settings › Global instructions' code; an allow rule in Claude
//! Code's `settings.json`. What will be written is given to `record` before anything is written,
//! and taking it back removes that alone, only while it is still there as written.
use super::allow_rules;
use super::subjects::Stored;
use crate::global_instructions::{self as files, Added, FileAt, Homes, Taken};
use crate::{Error, Result};
use chauffeur_protocol::instructions::InstructionAgent;
use chauffeur_protocol::model::AgentKind;
use chauffeur_protocol::reviews::{ReviewFix, ReviewSubjectKind, ReviewWrite};
use std::cell::RefCell;

fn instruction_agent(agent: AgentKind) -> Option<InstructionAgent> {
    match agent {
        AgentKind::Claude => Some(InstructionAgent::Claude),
        AgentKind::Codex => Some(InstructionAgent::Codex),
        AgentKind::Vibe => None,
    }
}

fn agent_kind(agent: InstructionAgent) -> AgentKind {
    match agent {
        InstructionAgent::Claude => AgentKind::Claude,
        InstructionAgent::Codex => AgentKind::Codex,
    }
}

fn written(
    subject: &Stored,
    kind: ReviewSubjectKind,
    agent: AgentKind,
    file: FileAt,
    text: String,
    inserted: String,
) -> ReviewWrite {
    ReviewWrite {
        subject_id: subject.id.clone(),
        kind,
        agent,
        path: file.path,
        place: file.place,
        text,
        inserted,
        confirmed: false,
        taken_back_at: None,
        left: None,
    }
}

/// Writes the fixes of `subjects`: personal instructions, all in one write per file, or one
/// permission. `record` gets what will be written (nothing for a fix the files hold already)
/// before anything is; when it fails, nothing is written.
pub(super) fn apply(
    homes: &Homes,
    subjects: &[&Stored],
    record: &mut dyn FnMut(&[ReviewWrite]) -> Result<()>,
) -> Result<()> {
    if let [subject] = subjects
        && let ReviewFix::Permission { rule, agent } = &subject.fix
    {
        if *agent != AgentKind::Claude {
            return Err(Error::Unavailable(
                "Chauffeur grants a permission to Claude Code only: add this rule to Codex yourself, or decline it".into(),
            ));
        }
        if !allow_rules::valid(rule) {
            return Err(Error::BadRequest(format!(
                "“{rule}” is not a Claude Code permission rule (a tool, with what it applies to in parentheses): decline this subject"
            )));
        }
        let writes = RefCell::new(Vec::new());
        return files::rewrite_claude_settings(
            homes,
            |file, text| {
                let Some((new, inserted)) = allow_rules::add(&file.path, text, rule)? else {
                    return Ok(None);
                };
                writes.borrow_mut().push(written(
                    subject,
                    ReviewSubjectKind::Permission,
                    AgentKind::Claude,
                    file.clone(),
                    rule.clone(),
                    inserted,
                ));
                Ok(Some(new))
            },
            || record(&writes.borrow()),
        );
    }
    let mut wanted = Vec::new();
    for subject in subjects {
        let ReviewFix::Instruction { line, agents } = &subject.fix else {
            return Err(Error::BadRequest(
                "Only personal instructions are applied together: apply a permission on its own"
                    .into(),
            ));
        };
        let agents: Vec<InstructionAgent> = agents
            .iter()
            .filter_map(|a| instruction_agent(*a))
            .collect();
        if agents.is_empty() {
            return Err(Error::BadRequest(format!(
                "“{}” names no agent with an instruction file (Claude Code or Codex): decline it",
                subject.title
            )));
        }
        wanted.push((line.clone(), agents));
    }
    files::add_instructions(homes, &wanted, &mut |added| {
        let writes: Vec<ReviewWrite> = subjects
            .iter()
            .zip(added)
            .flat_map(|(subject, added)| {
                added.iter().map(|a| {
                    written(
                        subject,
                        ReviewSubjectKind::Instruction,
                        agent_kind(a.agent),
                        a.file.clone(),
                        a.text.clone(),
                        a.inserted.clone(),
                    )
                })
            })
            .collect();
        record(&writes)
    })
}

/// Takes back what applying wrote: the instructions of one decision, or its one rule. `record`
/// gets what will become of each, in order (removed, or left with why: the user changed or
/// removed it since), before anything is written; when it fails, or a file cannot be written,
/// every file stays as it was.
pub(super) fn take_back(
    homes: &Homes,
    writes: &[&ReviewWrite],
    record: &mut dyn FnMut(&[Taken]) -> Result<()>,
) -> Result<()> {
    let file = |w: &ReviewWrite| FileAt {
        path: w.path.clone(),
        place: w.place.clone(),
    };
    if let [w] = writes
        && w.kind == ReviewSubjectKind::Permission
    {
        let taken = RefCell::new(Taken::Removed);
        return files::rewrite_claude_settings(
            homes,
            |now, text| {
                let was = file(w);
                let new = if now.path != was.path {
                    *taken.borrow_mut() = Taken::Left(format!(
                        "Claude Code reads {} now: {} was left as it is",
                        now.path, was.path
                    ));
                    None
                } else if now.place != was.place {
                    *taken.borrow_mut() = Taken::Left(format!(
                        "The folder of {} is another one now (a link pointed elsewhere?): it was left as it is",
                        was.path
                    ));
                    None
                } else {
                    let removed = match text {
                        Some(text) => allow_rules::remove(&now.path, text, &w.text, &w.inserted)?,
                        None => Err(format!("{} is gone", now.path)),
                    };
                    match removed {
                        Ok(new) => Some(new),
                        Err(why) => {
                            *taken.borrow_mut() = Taken::Left(why);
                            None
                        }
                    }
                };
                Ok(new)
            },
            || record(std::slice::from_ref(&taken.borrow())),
        );
    }
    let mut added = Vec::new();
    for w in writes {
        let agent = instruction_agent(w.agent)
            .filter(|_| w.kind == ReviewSubjectKind::Instruction)
            .ok_or_else(|| {
                Error::Internal(anyhow::anyhow!(
                    "a decision's writes mix a permission with other writes"
                ))
            })?;
        added.push(Added {
            agent,
            file: file(w),
            text: w.text.clone(),
            inserted: w.inserted.clone(),
        });
    }
    files::remove_instructions(homes, &added, record)
}
