//! `chauffeur routine`: prompts the daemon runs by itself at set times (docs/adr/routines.md).
//! Inside a routine's workspace, the routine is that workspace's by default.
use crate::client::Client;
use chauffeur_protocol::client::{ClientCall, EmptyParams};
use chauffeur_protocol::model::AgentKind;
use chauffeur_protocol::routines::*;
use clap::Subcommand;
use std::io::Read;

#[derive(Subcommand)]
pub enum Action {
    /// List the routines, with their state and next run.
    Ls,
    /// Make a draft routine: a workspace of its own, whose refining chat drafts the routine's
    /// file from a chat (`--from`), or, by hand, from what it should do (`--repo`, `--describe`).
    New {
        /// The chat (id, or a workspace meaning its first chat).
        #[arg(long = "from", required_unless_present = "describe", conflicts_with_all = ["describe", "repos"])]
        chat: Option<String>,
        /// Its name; from a chat, the chat's title by default.
        #[arg(long, required_unless_present = "chat")]
        name: Option<String>,
        /// By hand: a repo it runs in (repeat for several).
        #[arg(long = "repo", requires = "describe")]
        repos: Vec<String>,
        /// By hand: what each run should do, in your words; the refining chat rewrites it.
        #[arg(long, requires = "repos")]
        describe: Option<String>,
        /// By hand: the agent of its refining chat and runs.
        #[arg(long, value_enum, default_value = "claude")]
        agent: crate::Agent,
        /// By hand: its model; the agent's default otherwise.
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
    },
    /// Show a routine and its current file.
    Show {
        /// Routine id or name, or its workspace.
        #[arg(env = "CHAUFFEUR_WORKSPACE_ID")]
        routine: String,
    },
    /// Save a new version of a routine's file, read from a file or stdin (`-`).
    ///
    /// Its `fallbacks`, three at most, are the models to use in that order when its own is not
    /// available: `fallbacks = [{ agent = "codex", model = "gpt-6.3-astra", effort = "high" }]`.
    Edit {
        #[arg(env = "CHAUFFEUR_WORKSPACE_ID")]
        routine: String,
        #[arg(long)]
        file: String,
    },
    /// Run a routine now, as a new chat of its workspace.
    Run {
        #[arg(env = "CHAUFFEUR_WORKSPACE_ID")]
        routine: String,
    },
    /// Make a routine run on its schedule.
    Activate {
        #[arg(env = "CHAUFFEUR_WORKSPACE_ID")]
        routine: String,
    },
    /// Stop a routine running on its schedule; Run still works.
    Pause {
        #[arg(env = "CHAUFFEUR_WORKSPACE_ID")]
        routine: String,
    },
    /// Answer the change a routine's last run proposes: with `yes` its agent makes it and opens the
    /// pull request, with `no` it is not proposed again.
    Decide {
        /// The proposal, by the id `chauffeur routine show` gives it: never another one the run put
        /// in its place since you read it.
        proposal: String,
        #[arg(value_enum)]
        answer: Answer,
        /// A word that goes with your answer.
        #[arg(long)]
        note: Option<String>,
    },
    /// Delete a routine; its workspace and its runs' chats stay.
    Rm { routine: String },
    /// A routine's versions and runs, newest first, with each run's last message.
    History {
        #[arg(env = "CHAUFFEUR_WORKSPACE_ID")]
        routine: String,
    },
    /// Find routines: read your own messages of the last days, every workspace included, and
    /// propose routines from the requests that come back or name a time window. Runs in the
    /// background; `chauffeur routine suggestions` shows what it proposes.
    Find {
        /// How many days back to read.
        #[arg(long, default_value_t = 14)]
        days: u32,
        /// The agent that reads them.
        #[arg(long, value_enum, default_value = "claude")]
        agent: crate::Agent,
        /// Its model; its default otherwise.
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        effort: Option<String>,
    },
    /// The routines Find routines proposes, waiting for you, and whether it runs.
    Suggestions,
    /// Act on a suggestion: make it a draft routine, keep it for later, or ignore it for good.
    Suggestion {
        id: String,
        #[arg(value_enum)]
        action: SuggestionAction,
    },
}

#[derive(Clone, Copy, PartialEq, clap::ValueEnum)]
pub enum Answer {
    Yes,
    No,
}

#[derive(Clone, Copy, clap::ValueEnum)]
pub enum SuggestionAction {
    Create,
    Later,
    Ignore,
}

fn read_file(path: &str) -> anyhow::Result<String> {
    if path == "-" {
        let mut text = String::new();
        std::io::stdin()
            .take(1024 * 1024)
            .read_to_string(&mut text)?;
        return Ok(text);
    }
    std::fs::read_to_string(path).map_err(|error| anyhow::anyhow!("could not read {path}: {error}"))
}

fn state(routine: &RoutineInfo) -> String {
    let mut text = routine.state.as_str().to_string();
    if routine.pending {
        text.push_str(", a missed run is due");
    }
    if let Some(next) = &routine.next_run_at {
        text.push_str(&format!(", next run {}", local(next)));
    }
    text
}

fn local(rfc3339: &str) -> String {
    chrono::DateTime::parse_from_rfc3339(rfc3339)
        .map(|t| {
            t.with_timezone(&chrono::Local)
                .format("%a %Y-%m-%d %H:%M")
                .to_string()
        })
        .unwrap_or_else(|_| rfc3339.to_string())
}

fn line(routine: &RoutineInfo) -> String {
    format!(
        "{}  {}  v{}  ({})",
        routine.spec.name,
        routine.id,
        routine.version,
        state(routine)
    )
}

/// "claude claude-sonnet-5-6", or the agent alone on its default model.
fn model(agent: AgentKind, model: Option<&str>) -> String {
    let parts: Vec<&str> = std::iter::once(agent.as_str()).chain(model).collect();
    parts.join(" ")
}

fn details(routine: &RoutineInfo) -> String {
    let mut out = line(routine);
    out.push_str(&format!("\n  workspace {}", routine.workspace_id));
    let spec = &routine.spec;
    if !spec.fallbacks.is_empty() {
        let then = spec.fallbacks.iter();
        let then = then.map(|f| model(f.agent, f.model.as_deref()));
        let models: Vec<String> = std::iter::once(model(spec.agent, spec.model.as_deref()))
            .chain(then)
            .collect();
        out.push_str(&format!("\n  runs on {}", models.join(", then ")));
    }
    if let Some(run) = &routine.last_run {
        out.push_str(&format!(
            "\n  last run {} ({}), chat {}",
            local(&run.started_at),
            run_state(run),
            run.chat_id
        ));
        for said in run_says(run, &routine.workspace_id) {
            out.push_str(&format!("\n    {said}"));
        }
    }
    if let Some(error) = &routine.error {
        out.push_str(&format!("\n  last scheduled run failed: {error}"));
    }
    if let Some(proposal) = &routine.proposal {
        out.push_str(&proposal_text(proposal));
    }
    out.push_str(&format!("\n\n{}", routine.file.trim_end()));
    out
}

fn proposal_text(proposal: &RoutineProposal) -> String {
    let what = &proposal.what;
    let mut out = format!(
        "\n\n  Proposed {}: {}",
        local(&proposal.created_at),
        what.title
    );
    let parts = [
        ("How it knows", Some(&what.evidence)),
        ("Why it matters", Some(&what.impact)),
        ("What it would change", Some(&what.change)),
        ("Not checked", what.unverified.as_ref()),
    ];
    for (name, text) in parts {
        if let Some(text) = text {
            out.push_str(&format!("\n  {name}: {text}"));
        }
    }
    out.push_str(&format!(
        "\n  {} Answer with `chauffeur routine decide {} yes|no`.",
        what.question, proposal.id
    ));
    out
}

fn run_line(run: &RoutineRun) -> String {
    let how = match run.trigger {
        RoutineTrigger::Manual => "by hand",
        RoutineTrigger::Schedule => "on schedule",
    };
    format!(
        "run {} {how}, v{}, {}{}  chat {}",
        local(&run.started_at),
        run.version,
        run_state(run),
        if run.closed { ", closed" } else { "" },
        run.chat_id
    )
}

/// Where a run stands, as the daemon worked it out; as its chat is, from one that does not.
fn run_state(run: &RoutineRun) -> String {
    let state = match run.state {
        Some(RoutineRunState::Waits) => "waits for your answer",
        Some(RoutineRunState::Works) => "running",
        Some(RoutineRunState::Retries) => {
            let at = run.again_at.as_deref().map(local);
            return format!("starts again {}", at.unwrap_or_else(|| "soon".into()));
        }
        Some(RoutineRunState::Done) => "done",
        Some(RoutineRunState::Partial) => "partly done",
        Some(RoutineRunState::Blocked) => "blocked",
        Some(RoutineRunState::Undeclared) => "result not declared",
        Some(RoutineRunState::Failed) => "failed",
        Some(RoutineRunState::Deleted) => "deleted",
        None => run.status.map_or("deleted", |status| status.as_str()),
    };
    state.into()
}

/// What came of a run, the logins it goes without, and its models when it is not on the routine's
/// first or stopped for lack of it.
fn run_says(run: &RoutineRun, workspace: &str) -> Vec<String> {
    let without = run.logins.iter().map(|login| {
        format!(
            "Goes without {} until you log in: `chauffeur session login {} --workspace {workspace}`.",
            login.label, login.name
        )
    });
    let next = run.stopped.as_ref().map(|stopped| {
        let next = &stopped.next;
        format!(
            "{} The app runs it again with {}.",
            stopped.why,
            model(next.agent, next.model.as_deref())
        )
    });
    let said = run.summary.iter().cloned().chain(without);
    said.chain(run.fallback.iter().cloned())
        .chain(next)
        .collect()
}

fn print_or<T: serde::Serialize>(json: bool, value: &T, text: impl FnOnce() -> String) {
    match json {
        true => println!(
            "{}",
            serde_json::to_string_pretty(value).expect("results serialize")
        ),
        false => println!("{}", crate::render::sanitize_terminal(&text())),
    }
}

fn history_text(result: &RoutineHistory, workspace: &str) -> String {
    let mut out = Vec::new();
    for run in &result.runs {
        out.push(run_line(run));
        out.extend(
            run_says(run, workspace)
                .iter()
                .map(|said| format!("    {said}")),
        );
        if let Some(text) = &run.last_text {
            out.extend(text.lines().map(|l| format!("    {l}")));
        }
    }
    if let Some(error) = &result.runs_error {
        out.push(format!("Could not read the runs: {error}"));
    } else if result.runs.is_empty() {
        out.push("no runs yet".into());
    }
    out.push(String::new());
    if let Some(error) = &result.versions_error {
        out.push(format!("Could not read the versions: {error}"));
    }
    for version in &result.versions {
        out.push(format!(
            "version {} of {}",
            version.version,
            local(&version.created_at)
        ));
    }
    out.join("\n")
}

fn find_text(find: &RoutineFindInfo) -> String {
    let mut out = Vec::new();
    if let Some(run) = &find.running {
        out.push(format!(
            "running since {}: {} reads {} of your messages of the last {} days",
            local(&run.started_at),
            run.agent.as_str(),
            run.messages,
            run.days
        ));
    } else if let Some(error) = &find.last_error {
        out.push(format!("the last analysis failed: {error}"));
    }
    for suggestion in &find.suggestions {
        out.push(format!(
            "{}  {}  [{}]",
            suggestion.spec.name,
            suggestion.id,
            suggestion.state.as_str()
        ));
        if !suggestion.why.is_empty() {
            out.push(format!("  {}", suggestion.why));
        }
        for request in &suggestion.requests {
            out.push(format!(
                "  - {} in {}: {}",
                local(&request.at),
                request.workspace,
                request.text.lines().next().unwrap_or_default()
            ));
        }
    }
    if find.suggestions.is_empty() && find.running.is_none() {
        out.push("no suggestion waiting — `chauffeur routine find` looks for some".into());
    }
    out.join("\n")
}

pub async fn run(client: &mut Client, action: Action, json: bool) -> anyhow::Result<()> {
    let call = match action {
        Action::Find {
            days,
            agent,
            model,
            effort,
        } => {
            let result: RoutineFindInfo = client
                .call(ClientCall::RoutineFind(RoutineFindParams {
                    days,
                    agent: agent.into(),
                    model,
                    effort,
                }))
                .await?;
            print_or(json, &result, || find_text(&result));
            return Ok(());
        }
        Action::Suggestions => {
            let result: RoutineFindInfo = client
                .call(ClientCall::RoutineSuggestions(EmptyParams {}))
                .await?;
            print_or(json, &result, || find_text(&result));
            return Ok(());
        }
        Action::Suggestion {
            id,
            action: SuggestionAction::Create,
        } => ClientCall::RoutineSuggestionCreate(RoutineSuggestionParams { suggestion: id }),
        Action::Suggestion { id, action } => {
            let state = match action {
                SuggestionAction::Later => RoutineSuggestionState::Later,
                _ => RoutineSuggestionState::Ignored,
            };
            let result: RoutineFindInfo = client
                .call(ClientCall::RoutineSuggestionSet(
                    RoutineSuggestionSetParams {
                        suggestion: id,
                        state,
                    },
                ))
                .await?;
            print_or(json, &result, || find_text(&result));
            return Ok(());
        }
        Action::Ls => {
            let result: RoutinesResult =
                client.call(ClientCall::RoutineList(EmptyParams {})).await?;
            print_or(json, &result, || match result.routines.is_empty() {
                true => {
                    "no routines — make one from a chat with `chauffeur routine new --from <chat>`"
                        .into()
                }
                false => result
                    .routines
                    .iter()
                    .map(line)
                    .collect::<Vec<_>>()
                    .join("\n"),
            });
            return Ok(());
        }
        Action::History { routine } => {
            let params = RoutineParams { routine };
            let result: RoutineHistory = client
                .call(ClientCall::RoutineHistory(params.clone()))
                .await?;
            let mut workspace = String::new();
            if !json && result.runs.iter().any(|run| !run.logins.is_empty()) {
                let info: RoutineInfo = client.call(ClientCall::RoutineGet(params)).await?;
                workspace = info.workspace_id;
            }
            print_or(json, &result, || history_text(&result, &workspace));
            return Ok(());
        }
        Action::Run { routine } => {
            let result: RoutineRun = client
                .call(ClientCall::RoutineRun(RoutineParams { routine }))
                .await?;
            print_or(json, &result, || run_line(&result));
            return Ok(());
        }
        Action::Rm { routine } => {
            let result: RoutinesResult = client
                .call(ClientCall::RoutineDelete(RoutineParams { routine }))
                .await?;
            print_or(json, &result, || "deleted; its workspace stays".into());
            return Ok(());
        }
        Action::Show { routine } => {
            let result: RoutineInfo = client
                .call(ClientCall::RoutineGet(RoutineParams { routine }))
                .await?;
            print_or(json, &result, || details(&result));
            return Ok(());
        }
        Action::New {
            chat: Some(chat),
            name,
            ..
        } => ClientCall::RoutineCreate(RoutineCreateParams { chat, name }),
        Action::New {
            chat: None,
            name,
            repos,
            describe,
            agent,
            model,
            effort,
        } => ClientCall::RoutineCreateByHand(RoutineCreateByHandParams {
            name: name.unwrap_or_default(),
            repos,
            description: describe.unwrap_or_default(),
            agent: agent.into(),
            model,
            effort,
        }),
        Action::Decide {
            proposal,
            answer,
            note,
        } => {
            let all: RoutinesResult = client.call(ClientCall::RoutineList(EmptyParams {})).await?;
            let proposes = |routine: &RoutineInfo| {
                let open = routine.proposal.as_ref();
                open.is_some_and(|open| open.id == proposal)
            };
            let Some(routine) = all.routines.into_iter().find(proposes) else {
                anyhow::bail!(
                    "that proposal no longer waits for you: `chauffeur routine show <routine>` tells what does"
                );
            };
            ClientCall::RoutineDecide(RoutineDecideParams {
                routine: routine.id,
                proposal,
                accept: answer == Answer::Yes,
                note,
            })
        }
        Action::Edit { routine, file } => ClientCall::RoutineEdit(RoutineEditParams {
            routine,
            file: read_file(&file)?,
        }),
        Action::Activate { routine } => ClientCall::RoutineSetActive(RoutineSetActiveParams {
            routine,
            active: true,
        }),
        Action::Pause { routine } => ClientCall::RoutineSetActive(RoutineSetActiveParams {
            routine,
            active: false,
        }),
    };
    let result: RoutineInfo = client.call(call).await?;
    print_or(json, &result, || line(&result));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_routine_and_its_runs_say_which_models_they_use_and_why() {
        let run = serde_json::json!({
            "chat_id": "c1", "version": 2, "trigger": "schedule", "started_at": "2026-12-27T08:00:00Z",
            "status": "idle", "closed": false, "last_text": "Nothing new.",
            "fallback": "Used GPT-6.3 Astra: Claude's weekly limit is reached",
            "stopped": { "why": "This run had already made changes.", "next": { "agent": "vibe" } },
        });
        let mut routine = serde_json::json!({
            "id": "r1", "workspace_id": "w1", "refine_chat": null, "source_chat": null, "state": "active",
            "version": 2, "file": "name = 'Triage'", "next_run_at": null, "pending": false,
            "last_run": run, "error": null, "created_at": "2026-12-01T08:00:00Z",
            "spec": {
                "name": "Triage", "prompt": "Triage", "model": "claude-sonnet-5-6",
                "fallbacks": [{ "agent": "codex", "model": "gpt-6.3-astra" }, { "agent": "vibe" }],
            },
        });
        let shown = |routine: &serde_json::Value| {
            details(&serde_json::from_value(routine.clone()).unwrap())
        };
        let says = shown(&routine);
        for part in [
            "\n  runs on claude claude-sonnet-5-6, then codex gpt-6.3-astra, then vibe\n",
            "\n    Used GPT-6.3 Astra: Claude's weekly limit is reached\n",
            "\n    This run had already made changes. The app runs it again with vibe.\n",
        ] {
            assert!(says.contains(part), "{says}");
        }
        let history = serde_json::json!({ "versions": [], "runs": [run] });
        let history = history_text(&serde_json::from_value(history).unwrap(), "w1");
        assert!(
            history.contains("    Used GPT-6.3 Astra: Claude's weekly limit is reached\n"),
            "{history}"
        );
        routine["spec"]["fallbacks"] = serde_json::json!([]);
        routine["last_run"] = serde_json::Value::Null;
        assert!(!shown(&routine).contains("runs on"));
    }

    #[test]
    fn a_run_says_where_it_stands_and_what_came_of_it() {
        let shown = |more: serde_json::Value| {
            let mut run = serde_json::json!({
                "chat_id": "c1", "version": 2, "trigger": "schedule",
                "started_at": "2026-12-27T08:00:00Z", "status": "idle", "closed": false,
            });
            run.as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            let history = serde_json::json!({ "versions": [], "runs": [run] });
            history_text(&serde_json::from_value(history).unwrap(), "w1")
        };
        let partial = shown(serde_json::json!({
            "state": "partial", "summary": "The code is read, not the costs.",
            "logins": [{ "name": "aws", "label": "AWS (staging)" }],
        }));
        for part in [
            " on schedule, v2, partly done  chat c1\n    The code is read, not the costs.\n",
            "\n    Goes without AWS (staging) until you log in: `chauffeur session login aws --workspace w1`.\n",
        ] {
            assert!(partial.contains(part), "{partial}");
        }
        let undeclared = shown(serde_json::json!({ "state": "undeclared" }));
        assert!(undeclared.contains(", result not declared  chat"));
        let retries = serde_json::json!({ "state": "retries", "again_at": "2026-12-27T08:02:00Z" });
        let at = local("2026-12-27T08:02:00Z");
        assert!(shown(retries).contains(&format!(", starts again {at}  chat")));
        // From a daemon that does not say it.
        assert!(shown(serde_json::json!({})).contains(", idle  chat"));
    }
}
