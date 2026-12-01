//! Applying a subject's fix in the user's own files, and taking it back
//! (docs/adr/reviews-subjects-and-decisions.md): personal instructions in `~/.claude/CLAUDE.md`
//! and `~/.codex/AGENTS.md`, through Settings › Global instructions' code; an allow rule in Claude
//! Code's `settings.json`. What is written is recorded, and taking it back removes that alone,
//! only while it is still there as written.
use super::allow_rules;
use super::subjects::Stored;
use crate::global_instructions::{self as files, Added, Homes, Taken};
use crate::{Error, Result};
use chauffeur_protocol::instructions::InstructionAgent;
use chauffeur_protocol::model::AgentKind;
use chauffeur_protocol::reviews::{ReviewFix, ReviewSubjectKind, ReviewWrite};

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

/// Writes the fixes of `subjects`: personal instructions, all in one write per file, or one
/// permission. Returns what was written; nothing for a fix the files already held.
pub(super) fn apply(homes: &Homes, subjects: &[&Stored]) -> Result<Vec<ReviewWrite>> {
    let write = |subject: &Stored, kind, agent, path: String, text: String| ReviewWrite {
        subject_id: subject.id.clone(),
        kind,
        agent,
        path,
        text,
        taken_back_at: None,
        left: None,
    };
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
        let mut wrote = false;
        let path = files::rewrite_claude_settings(homes, |path, text| {
            let new = allow_rules::add(path, text, rule)?;
            wrote = new.is_some();
            Ok(new)
        })?;
        return Ok(wrote
            .then(|| {
                write(
                    subject,
                    ReviewSubjectKind::Permission,
                    AgentKind::Claude,
                    path,
                    rule.clone(),
                )
            })
            .into_iter()
            .collect());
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
        wanted.push((line.clone(), agents));
    }
    let added = files::add_instructions(homes, &wanted)?;
    Ok(subjects
        .iter()
        .zip(added)
        .flat_map(|(subject, added)| {
            added.into_iter().map(|a| {
                write(
                    subject,
                    ReviewSubjectKind::Instruction,
                    agent_kind(a.agent),
                    a.path,
                    a.text,
                )
            })
        })
        .collect())
}

/// Takes back what applying wrote, in order: each removed, or left with why (the user changed
/// or removed it since). An error leaves every file as it was.
pub(super) fn take_back(homes: &Homes, writes: &[&ReviewWrite]) -> Result<Vec<Taken>> {
    let mut out: Vec<Option<Taken>> = vec![None; writes.len()];
    let instructions: Vec<(usize, Added)> = writes
        .iter()
        .enumerate()
        .filter(|(_, w)| w.kind == ReviewSubjectKind::Instruction)
        .filter_map(|(i, w)| {
            let agent = instruction_agent(w.agent)?;
            Some((
                i,
                Added {
                    agent,
                    path: w.path.clone(),
                    text: w.text.clone(),
                },
            ))
        })
        .collect();
    if !instructions.is_empty() {
        let added: Vec<Added> = instructions.iter().map(|(_, a)| a.clone()).collect();
        for ((i, _), taken) in instructions
            .iter()
            .zip(files::remove_instructions(homes, &added)?)
        {
            out[*i] = Some(taken);
        }
    }
    for (i, w) in writes.iter().enumerate() {
        if w.kind != ReviewSubjectKind::Permission {
            continue;
        }
        let mut taken = Taken::Removed;
        files::rewrite_claude_settings(homes, |path, text| {
            if path != w.path {
                taken = Taken::Left(format!(
                    "Claude Code reads {path} now: {} was left as it is",
                    w.path
                ));
                return Ok(None);
            }
            let new = match text {
                Some(text) => allow_rules::remove(path, text, &w.text)?,
                None => None,
            };
            if new.is_none() {
                taken = Taken::Left(format!(
                    "{path} no longer allows “{}”: you removed it",
                    w.text
                ));
            }
            Ok(new)
        })?;
        out[i] = Some(taken);
    }
    Ok(out
        .into_iter()
        .map(|taken| {
            taken.unwrap_or_else(|| {
                Taken::Left("Chauffeur does not write this agent's files".into())
            })
        })
        .collect())
}
