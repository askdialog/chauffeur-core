//! A daemon with the reviews' fake sidecar for agent and a fake `gh` on its PATH: no test reaches
//! GitHub, Linear or a real agent.
use super::*;
use chauffeur_protocol::events::ChatEvent;
use std::path::{Path, PathBuf};

/// A `gh` keeping its pull requests in `gh-prs.json` beside it and every call in `gh-calls`; a
/// `fail-<verb>` file beside it makes that verb fail.
const FAKE_GH: &str = r#"#!/usr/bin/env python3
import json,sys,pathlib
root=pathlib.Path(__file__).parent
a=sys.argv[1:]
with open(root/'gh-calls','a') as f: f.write(' '.join(a)+'\n')
db=root/'gh-prs.json'
prs=json.loads(db.read_text()) if db.exists() else []
if a[:2]==['pr','list']:
  head=a[a.index('--head')+1]; state=a[a.index('--state')+1]
  print(json.dumps([dict(p,isCrossRepository=False) for p in prs if p['headRefName']==head and (state=='all' or p['state'].lower()==state)]))
  sys.exit(0)
if (root/('fail-'+a[1])).exists():
  print('X GitHub refused it',file=sys.stderr); sys.exit(1)
p=next(p for p in prs if p['number']==int(a[2]))
if a[1]=='ready': p['isDraft']='--undo' in a
elif a[1]=='close': p['state']='CLOSED'
db.write_text(json.dumps(prs))
"#;

struct Fixture {
    d: Arc<Daemon>,
    gh: PathBuf,
    root: PathBuf,
}

impl Fixture {
    async fn new(root: &Path) -> Self {
        let d = super::super::tests::seed(root).await;
        Self::with(d, root)
    }

    /// The daemon stopped, and started again on the same folders.
    async fn restart(self) -> Self {
        self.d.shutdown.cancel();
        self.d.chats.sidecar.shutdown().await;
        let d = Daemon::open(self.d.paths.clone()).unwrap();
        d.chats
            .sidecar
            .use_binary(self.root.join("fake-sidecar.py"));
        Self::with(d, &self.root)
    }

    fn with(d: Arc<Daemon>, root: &Path) -> Self {
        let gh = root.join("bin");
        std::fs::create_dir_all(&gh).unwrap();
        std::fs::write(gh.join("gh"), FAKE_GH).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(gh.join("gh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut vars = std::collections::BTreeMap::from([(
            "PATH".to_string(),
            format!("{}:/usr/bin:/bin", gh.display()),
        )]);
        if let Ok(home) = std::env::var("HOME") {
            vars.insert("HOME".into(), home);
        }
        d.shell_env.set_vars(vars);
        Self {
            d,
            gh,
            root: root.to_path_buf(),
        }
    }

    /// A subject of the latest refresh, never decided.
    fn subject(&self, id: &str, fix: ReviewFix) {
        let at = "2026-11-29T10:00:00.000Z";
        let s = Stored {
            id: id.into(),
            title: format!("Subject {id}"),
            summary: "The check fails after the review is open.".into(),
            fix,
            evidence: vec![ReviewEvidence {
                id: "e1".into(),
                workspace_id: "w".into(),
                chat_id: "c".into(),
                workspace: "schema-validation".into(),
                branch: "b".into(),
                at: "2026-11-28T10:00:00Z".into(),
                quote: "schema-check failed again".into(),
                source_seq: 1,
                from_review: false,
                role: "user_message".into(),
                human: true,
            }],
            minutes_each: 5,
            cost_reason: "A CI round trip".into(),
            measure: ReviewMeasure {
                label: "schema-check failures".into(),
                counting: ReviewCounting::Unknown {
                    description: "not counted".into(),
                },
                weeks: Vec::new(),
                counted_at: None,
            },
            withdrawal: None,
            first_proposed: at.into(),
            last_proposed: at.into(),
            returned_from: Vec::new(),
        };
        self.d
            .store
            .with(|c| {
                c.execute(
                    "INSERT INTO review_subjects(id,json,updated_at) VALUES(?1,?2,?3)",
                    params![id, serde_json::to_string(&s).unwrap(), at],
                )
            })
            .unwrap();
        self.d.store.kv_set("reviews.subjects_at", at).unwrap();
    }

    fn fix(&self, id: &str) -> ReviewCodeFix {
        load(&self.d.store, id).unwrap().expect("a fix")
    }

    fn calls(&self) -> String {
        std::fs::read_to_string(self.gh.join("gh-calls")).unwrap_or_default()
    }

    /// Its agent opens a pull request on the fix's branch.
    fn open_pr(&self, id: &str, number: u64) {
        let workspace = self.fix(id).workspace_id.unwrap();
        let branch = self.d.store.worktrees_of(&workspace).unwrap()[0]
            .branch
            .clone();
        let db = self.gh.join("gh-prs.json");
        let mut prs: Vec<Value> = std::fs::read(&db)
            .ok()
            .map(|b| serde_json::from_slice(&b).unwrap())
            .unwrap_or_default();
        prs.push(serde_json::json!({"number":number,"url":format!("https://github.com/acme/repo/pull/{number}"),"isDraft":true,"state":"OPEN","headRefName":branch}));
        std::fs::write(db, serde_json::to_vec(&prs).unwrap()).unwrap();
    }

    /// The end of a turn of the fix's agent, and its record.
    async fn turn_ends(&self, id: &str, error: Option<&str>) {
        let chat = self.fix(id).chat_id.unwrap();
        let before = self.fix(id);
        let event: ChatEvent = serde_json::from_value(serde_json::json!({
            "type": "turn_ended", "outcome": if error.is_some() { "error" } else { "success" },
            "cost_usd": 0.42, "error": error,
        }))
        .unwrap();
        self.d.chats.on_event(&chat, event);
        for _ in 0..200 {
            if self.fix(id) != before {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the turn's end was not recorded");
    }

    async fn decide(&self, id: &str, action: ReviewDecisionAction) -> Result<String> {
        let key = uuid::Uuid::now_v7().to_string();
        super::super::decide(
            &self.d,
            ReviewDecideParams {
                subject_ids: vec![id.into()],
                action,
                note: None,
                idempotency_key: key.clone(),
            },
        )
        .await
        .map(|_| key)
    }

    fn state(&self, id: &str) -> ReviewSubjectState {
        subjects::list(&self.d.store, Local::now())
            .unwrap()
            .into_iter()
            .find(|s| s.id == id)
            .unwrap()
            .state
    }

    fn workspaces_of(&self, id: &str) -> usize {
        self.d
            .store
            .list_workspaces()
            .unwrap()
            .iter()
            .filter(|w| w.slug.contains(&format!("review-fix-{id}")))
            .count()
    }
}

fn code() -> ReviewFix {
    ReviewFix::Code {
        repos: vec!["repo".into()],
        brief: "Run schema-check in the pre-push hook.".into(),
    }
}

#[tokio::test]
async fn a_weekly_review_prepares_each_open_code_subject_once_in_a_workspace_of_its_own() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    f.subject(
        "words",
        ReviewFix::Instruction {
            line: "Run schema-check first.".into(),
            agents: vec![AgentKind::Claude],
        },
    );
    // The first weekly review after the update prepares them as any later one does.
    prepare_due(&f.d).await.unwrap();
    prepare_due(&f.d).await.unwrap();
    let fix = f.fix("schema");
    assert_eq!(fix.state, ReviewCodeFixState::Preparing);
    assert!(fix.started_at.is_some());
    assert_eq!(f.workspaces_of("schema"), 1, "one workspace, however often");
    let workspace = fix.workspace_id.clone().unwrap();
    let chats = f.d.store.chats_of(&workspace).unwrap();
    assert_eq!(chats.len(), 1, "one agent, however often");
    assert_eq!(fix.chat_id.as_deref(), Some(chats[0].id.as_str()));
    assert_eq!(fix.agent, chats[0].agent);
    let brief =
        f.d.store
            .events_of_chat(&chats[0].id)
            .unwrap()
            .into_iter()
            .find_map(|e| match e.event {
                chauffeur_protocol::events::Event::Chat {
                    event: ChatEvent::UserMessage { text, .. },
                    ..
                } => Some(text),
                _ => None,
            })
            .unwrap();
    for part in [
        "Subject schema",
        "schema-check failed again",
        "Run schema-check in the pre-push hook.",
        "as a draft",
        "Never merge",
    ] {
        assert!(brief.contains(part), "{part} is in the brief");
    }
    assert!(load(&f.d.store, "words").unwrap().is_none());
    let guard = unattended(&f.d, &workspace).expect("its agents are guarded");
    assert!(guard.protected_branches.contains(&"main".to_string()));
    let other =
        f.d.store
            .list_workspaces()
            .unwrap()
            .into_iter()
            .find(|w| w.id != workspace)
            .unwrap();
    assert!(unattended(&f.d, &other.id).is_none());
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn the_end_of_its_agents_turn_records_the_draft_or_why_there_is_none() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.turn_ends("schema", None).await;
    let failed = f.fix("schema");
    assert_eq!(failed.state, ReviewCodeFixState::Failed);
    assert!(failed.reason.unwrap().contains("without opening a draft"));
    f.open_pr("schema", 41);
    f.turn_ends("schema", None).await;
    let ready = f.fix("schema");
    assert_eq!(ready.state, ReviewCodeFixState::DraftReady);
    assert_eq!(ready.pull_requests.len(), 1);
    assert_eq!(ready.pull_requests[0].number, 41);
    assert!(ready.pull_requests[0].draft);
    assert_eq!(ready.cost_usd, Some(0.42));
    assert!(ready.finished_at.is_some());
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_fix_whose_agent_could_not_start_says_why_and_a_request_starts_it_in_the_same_workspace()
{
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    let agent = crate::chats::default_choice(&f.d).unwrap().agent;
    f.d.usage.account_lost(&f.d, agent, "token expired".into());
    prepare_due(&f.d).await.unwrap();
    let fix = f.fix("schema");
    assert_eq!(fix.state, ReviewCodeFixState::NotStarted);
    assert!(fix.reason.unwrap().contains("signed out"));
    assert!(fix.started_at.is_none());
    assert_eq!(f.workspaces_of("schema"), 1);
    f.d.usage.set_account(
        &f.d,
        agent,
        chauffeur_protocol::model::AccountStatus::SignedIn,
        None,
    );
    request(&f.d, "schema").await.unwrap();
    assert_eq!(f.fix("schema").state, ReviewCodeFixState::Preparing);
    for _ in 0..200 {
        if f.fix("schema").started_at.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(f.fix("schema").started_at.is_some());
    assert_eq!(f.workspaces_of("schema"), 1, "the workspace made first");
    let again = request(&f.d, "schema").await.unwrap_err().to_string();
    assert!(again.contains("being prepared already"), "{again}");
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn apply_is_refused_until_the_draft_is_open_then_marks_it_ready_and_undo_puts_it_back() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    let refused = f.decide("schema", ReviewDecisionAction::Apply).await;
    assert!(
        refused
            .unwrap_err()
            .to_string()
            .contains("not prepared yet")
    );
    prepare_due(&f.d).await.unwrap();
    let refused = f.decide("schema", ReviewDecisionAction::Apply).await;
    assert!(
        refused
            .unwrap_err()
            .to_string()
            .contains("still being prepared")
    );
    f.turn_ends("schema", Some("API overloaded")).await;
    let refused = f.decide("schema", ReviewDecisionAction::Apply).await;
    assert!(refused.unwrap_err().to_string().contains("API overloaded"));
    f.open_pr("schema", 7);
    f.turn_ends("schema", None).await;
    std::fs::write(f.gh.join("fail-ready"), "").unwrap();
    let refused = f.decide("schema", ReviewDecisionAction::Apply).await;
    assert!(
        refused
            .unwrap_err()
            .to_string()
            .contains("GitHub refused it")
    );
    assert_eq!(f.state("schema"), ReviewSubjectState::Open, "forgotten");
    std::fs::remove_file(f.gh.join("fail-ready")).unwrap();
    let decision = f
        .decide("schema", ReviewDecisionAction::Apply)
        .await
        .unwrap();
    assert!(f.calls().contains("pr ready 7\n"));
    assert_eq!(f.state("schema"), ReviewSubjectState::Applied);
    assert!(f.fix("schema").pull_requests[0].ready_at.is_some());
    super::super::undo(
        &f.d,
        ReviewUndoParams {
            decision_id: decision,
        },
    )
    .await
    .unwrap();
    assert!(f.calls().contains("pr ready 7 --undo"));
    assert_eq!(f.state("schema"), ReviewSubjectState::Open);
    assert!(!f.calls().contains("merge"), "nothing is ever merged");
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn apply_leaves_a_pull_request_that_is_no_longer_the_workspaces_own() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.open_pr("schema", 7);
    f.turn_ends("schema", None).await;
    // Recorded as #7, but its branch's open pull request is #8 now.
    std::fs::write(f.gh.join("gh-prs.json"), "[]").unwrap();
    f.open_pr("schema", 8);
    let refused = f.decide("schema", ReviewDecisionAction::Apply).await;
    assert!(
        refused
            .unwrap_err()
            .to_string()
            .contains("no longer the open pull request")
    );
    assert!(!f.calls().contains("pr ready"));
    assert_eq!(f.state("schema"), ReviewSubjectState::Open);
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn decline_tries_each_step_says_what_failed_and_stands() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.open_pr("schema", 7);
    f.turn_ends("schema", None).await;
    std::fs::write(f.gh.join("fail-close"), "").unwrap();
    let decision = f
        .decide("schema", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    assert_eq!(f.state("schema"), ReviewSubjectState::Declined);
    let fix = f.fix("schema");
    assert_eq!(fix.closed_by.as_deref(), Some(decision.as_str()));
    assert!(fix.left.iter().any(|l| l.contains("#7 was not closed")));
    let workspace =
        f.d.store
            .find_workspace(fix.workspace_id.as_deref().unwrap())
            .unwrap()
            .unwrap();
    assert_eq!(
        workspace.state,
        WorkspaceState::Archived,
        "archived though closing failed"
    );
    let undo = super::super::undo(
        &f.d,
        ReviewUndoParams {
            decision_id: decision,
        },
    )
    .await;
    assert!(undo.unwrap_err().to_string().contains("cannot be undone"));
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn decline_closes_the_draft_and_later_leaves_it() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    for id in ["kept", "closed"] {
        f.subject(id, code());
    }
    prepare_due(&f.d).await.unwrap();
    f.open_pr("kept", 7);
    f.open_pr("closed", 8);
    f.turn_ends("kept", None).await;
    f.turn_ends("closed", None).await;
    f.decide("kept", ReviewDecisionAction::Later).await.unwrap();
    f.decide("closed", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    assert!(f.calls().contains("pr close 8\n"));
    assert!(!f.calls().contains("pr close 7"), "only its own");
    let kept = f.fix("kept");
    assert!(kept.closed_by.is_none());
    let workspace =
        f.d.store
            .find_workspace(kept.workspace_id.as_deref().unwrap())
            .unwrap()
            .unwrap();
    assert_eq!(workspace.state, WorkspaceState::Ready);
    assert!(f.fix("closed").pull_requests[0].closed_at.is_some());
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_daemon_stopped_between_two_steps_is_carried_on_without_a_second_workspace_or_agent() {
    let dir = tempfile::tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    // Claimed, its workspace's creation cut short.
    f.subject("cut", code());
    save(&f.d.store, "cut", &empty(AgentKind::Claude, None)).unwrap();
    let ws =
        f.d.workspaces
            .create_for_review(
                CreateWorkspaceParams {
                    name: Some("review-fix-cut".into()),
                    repos: vec!["repo".into()],
                    ..Default::default()
                },
                Some(Claim::Fix("cut")),
                None,
            )
            .await
            .unwrap()
            .workspace;
    f.d.store
        .set_workspace_state(&ws.id, WorkspaceState::Creating, None)
        .unwrap();
    // Its workspace ready and its chat made, the daemon stopped before recording the chat.
    f.subject("unrecorded", code());
    prepare_due(&f.d).await.unwrap();
    let mut unrecorded = f.fix("unrecorded");
    let chat = unrecorded.chat_id.take().unwrap();
    unrecorded.started_at = None;
    save(&f.d.store, "unrecorded", &unrecorded).unwrap();
    f.d.store
        .with(|c| {
            c.execute(
                "UPDATE review_fixes SET chat_id = NULL WHERE subject_id = 'unrecorded'",
                [],
            )
        })
        .unwrap();
    f = f.restart().await;
    resume(&f.d).await.unwrap();
    let cut = f.fix("cut");
    assert!(cut.started_at.is_some());
    assert_ne!(cut.workspace_id.as_deref(), Some(ws.id.as_str()));
    assert!(f.d.store.find_workspace(&ws.id).unwrap().is_none());
    assert_eq!(f.workspaces_of("cut"), 1);
    let unrecorded = f.fix("unrecorded");
    assert_eq!(unrecorded.chat_id.as_deref(), Some(chat.as_str()));
    let workspace = unrecorded.workspace_id.unwrap();
    assert_eq!(f.d.store.chats_of(&workspace).unwrap().len(), 1);
    assert_eq!(f.workspaces_of("unrecorded"), 1);
    // Its pull request opened, its turn's end never seen: read at the next start.
    f.open_pr("unrecorded", 9);
    f = f.restart().await;
    resume(&f.d).await.unwrap();
    assert_eq!(
        f.fix("unrecorded").state,
        ReviewCodeFixState::DraftReady,
        "{:?}",
        f.fix("unrecorded")
    );
    // A decline recorded, its steps not run.
    subjects::decide(
        &f.d.store,
        &|| unreachable!("a code subject writes no file"),
        ReviewDecideParams {
            subject_ids: vec!["unrecorded".into()],
            action: ReviewDecisionAction::Decline,
            note: None,
            idempotency_key: uuid::Uuid::now_v7().to_string(),
        },
        &now(),
    )
    .unwrap();
    f = f.restart().await;
    resume(&f.d).await.unwrap();
    assert!(f.fix("unrecorded").closed_by.is_some());
    assert!(f.calls().contains("pr close 9\n"));
    resume(&f.d).await.unwrap();
    assert_eq!(f.calls().matches("pr close 9").count(), 1);
    f.d.chats.sidecar.shutdown().await;
}
