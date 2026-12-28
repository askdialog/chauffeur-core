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
if a[:2]==['api','user']:
  print((root/'gh-user').read_text() if (root/'gh-user').exists() else 'octocat'); sys.exit(0)
if a[:2]==['pr','view']:
  p=next(p for p in prs if str(p['number'])==a[2].rsplit('/',1)[-1])
  print(json.dumps(p)); sys.exit(0)
if a[:2]==['pr','list']:
  head=a[a.index('--head')+1]; state=a[a.index('--state')+1]
  print(json.dumps([dict(p,isCrossRepository=False) for p in prs if p['headRefName']==head and (state=='all' or p['state'].lower()==state)]))
  sys.exit(0)
if (root/('fail-'+a[1])).exists():
  print('X GitHub refused it',file=sys.stderr); sys.exit(1)
p=next(p for p in prs if str(p['number'])==a[2].rsplit('/',1)[-1])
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
        prs.push(serde_json::json!({"number":number,"url":format!("https://github.com/acme/repo/pull/{number}"),"isDraft":true,"state":"OPEN","headRefName":branch,"createdAt":chrono::Utc::now().to_rfc3339(),"author":{"login":"octocat"}}));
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
        for _ in 0..1500 {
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
                fix: None,
                subject_ids: vec![id.into()],
                action,
                note: None,
                idempotency_key: key.clone(),
            },
            super::super::Origin::Mac,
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
    for _ in 0..1500 {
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
    assert!(
        f.calls()
            .contains("pr ready https://github.com/acme/repo/pull/7\n")
    );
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
    assert!(
        f.calls()
            .contains("pr ready https://github.com/acme/repo/pull/7 --undo")
    );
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
    assert!(fix.left.iter().any(|l| l.contains("pull/7 was not closed")));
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
    assert!(
        f.calls()
            .contains("pr close https://github.com/acme/repo/pull/8\n")
    );
    assert!(
        !f.calls()
            .contains("pr close https://github.com/acme/repo/pull/7"),
        "only its own"
    );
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
    // Its workspace ready and a chat of the user's opened there, the fix's never recorded.
    f.subject("adopted", code());
    prepare_due(&f.d).await.unwrap();
    let adopted = f.fix("adopted");
    let adopted_workspace = adopted.workspace_id.clone().unwrap();
    let theirs =
        f.d.chats
            .create(chauffeur_protocol::client::CreateChatParams {
                workspace: adopted_workspace.clone(),
                prompt: Some("What does this repo do?".into()),
                ..Default::default()
            })
            .await
            .unwrap();
    f.d.store
        .with(|c| {
            c.execute(
                "DELETE FROM chats WHERE id = ?1",
                [adopted.chat_id.as_deref().unwrap()],
            )
        })
        .unwrap();
    let mut forgotten = adopted.clone();
    forgotten.chat_id = None;
    forgotten.started_at = None;
    save(&f.d.store, "adopted", &forgotten).unwrap();
    f.d.store
        .with(|c| {
            c.execute(
                "UPDATE review_fixes SET chat_id = NULL WHERE subject_id = 'adopted'",
                [],
            )
        })
        .unwrap();
    // Its agent opened its draft just before the stop, its turn's end never seen.
    f.open_pr("unrecorded", 9);
    f = f.restart().await;
    // As at the daemon's start: an unfinished creation is given up first.
    f.d.workspaces.recover_after_restart();
    for _ in 0..1500 {
        if f.d.store.find_workspace(&ws.id).unwrap().is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    resume(&f.d).await.unwrap();
    let adopted = f.fix("adopted");
    assert_ne!(
        adopted.chat_id.as_deref(),
        Some(theirs.id.as_str()),
        "never the user's chat"
    );
    assert_eq!(f.d.store.chats_of(&adopted_workspace).unwrap().len(), 2);
    // The weekly pass above found its creation cut short: not started, made again at the next.
    let cut = f.fix("cut");
    assert_eq!(cut.state, ReviewCodeFixState::NotStarted);
    assert!(cut.reason.unwrap().contains("cut short"));
    prepare_due(&f.d).await.unwrap();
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
    // Read at that start.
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
            fix: None,
            subject_ids: vec!["unrecorded".into()],
            action: ReviewDecisionAction::Decline,
            note: None,
            idempotency_key: uuid::Uuid::now_v7().to_string(),
        },
        &now(),
        super::super::Origin::Mac,
    )
    .unwrap();
    f = f.restart().await;
    resume(&f.d).await.unwrap();
    assert!(f.fix("unrecorded").closed_by.is_some());
    assert!(
        f.calls()
            .contains("pr close https://github.com/acme/repo/pull/9\n")
    );
    resume(&f.d).await.unwrap();
    assert_eq!(
        f.calls()
            .matches("pr close https://github.com/acme/repo/pull/9")
            .count(),
        1
    );
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_brief_the_agent_refused_is_not_a_start_and_a_request_sends_it_again_in_the_same_chat() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    std::fs::write(dir.path().join("refuse-sessions"), "").unwrap();
    prepare_due(&f.d).await.unwrap();
    let refused = f.fix("schema");
    assert_eq!(refused.state, ReviewCodeFixState::NotStarted, "{refused:?}");
    assert!(refused.started_at.is_none());
    let workspace = refused.workspace_id.clone().unwrap();
    std::fs::remove_file(dir.path().join("refuse-sessions")).unwrap();
    request(&f.d, "schema").await.unwrap();
    for _ in 0..1500 {
        if f.fix("schema").started_at.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let started = f.fix("schema");
    assert!(started.started_at.is_some());
    assert_eq!(started.chat_id, refused.chat_id, "the same chat");
    assert_eq!(f.d.store.chats_of(&workspace).unwrap().len(), 1);
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_subject_decided_before_its_preparation_ran_is_never_prepared() {
    let dir = tempfile::tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    // As `reviews.prepare_fix` leaves it before its task runs.
    save(&f.d.store, "schema", &empty(AgentKind::Claude, None)).unwrap();
    f.decide("schema", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    prepare_due(&f.d).await.unwrap();
    f = f.restart().await;
    resume(&f.d).await.unwrap();
    prepare(&f.d, "schema").await.unwrap();
    assert_eq!(f.workspaces_of("schema"), 0);
    assert!(f.fix("schema").started_at.is_none());
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_subject_back_from_a_decline_gets_a_fix_that_decline_never_touches() {
    let dir = tempfile::tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    let declined = f
        .decide("schema", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    // Worse since: back, open, its decline kept.
    let mut s = subjects::stored(&f.d.store).unwrap().remove(0);
    s.returned_from.push(declined);
    f.d.store
        .with(|c| {
            c.execute(
                "UPDATE review_subjects SET json = ?2 WHERE id = ?1",
                params!["schema", serde_json::to_string(&s).unwrap()],
            )
        })
        .unwrap();
    prepare_due(&f.d).await.unwrap();
    assert!(f.fix("schema").started_at.is_some());
    f.open_pr("schema", 5);
    f = f.restart().await;
    resume(&f.d).await.unwrap();
    let fix = f.fix("schema");
    assert!(fix.closed_by.is_none(), "{fix:?}");
    assert_eq!(fix.state, ReviewCodeFixState::DraftReady);
    assert!(!f.calls().contains("pr close"));
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_turn_of_another_chat_in_its_workspace_changes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    let workspace = f.fix("schema").workspace_id.unwrap();
    let theirs =
        f.d.chats
            .create(chauffeur_protocol::client::CreateChatParams {
                workspace: workspace.clone(),
                ..Default::default()
            })
            .await
            .unwrap();
    let event: ChatEvent =
        serde_json::from_value(serde_json::json!({"type": "turn_ended", "outcome": "success"}))
            .unwrap();
    f.d.chats.on_event(&theirs.id, event);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let _settled = lock().await;
    assert_eq!(f.fix("schema").state, ReviewCodeFixState::Preparing);
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn decline_leaves_a_pull_request_its_agent_did_not_open_and_says_what_an_archive_left() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    for id in ["replaced", "archived"] {
        f.subject(id, code());
    }
    prepare_due(&f.d).await.unwrap();
    f.open_pr("replaced", 7);
    f.open_pr("archived", 8);
    f.turn_ends("replaced", None).await;
    f.turn_ends("archived", None).await;
    // #7 closed on GitHub, #9 opened from the same branch by someone else.
    let mut prs: Vec<Value> =
        serde_json::from_slice(&std::fs::read(f.gh.join("gh-prs.json")).unwrap()).unwrap();
    prs[0]["state"] = "CLOSED".into();
    std::fs::write(f.gh.join("gh-prs.json"), serde_json::to_vec(&prs).unwrap()).unwrap();
    f.open_pr("replaced", 9);
    let mut prs: Vec<Value> =
        serde_json::from_slice(&std::fs::read(f.gh.join("gh-prs.json")).unwrap()).unwrap();
    prs.last_mut().unwrap()["author"]["login"] = "colleague".into();
    std::fs::write(f.gh.join("gh-prs.json"), serde_json::to_vec(&prs).unwrap()).unwrap();
    f.decide("replaced", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    assert!(
        !f.calls()
            .contains("pr close https://github.com/acme/repo/pull/9")
    );
    let workspace = f.fix("archived").workspace_id.unwrap();
    f.d.workspaces.archive(&workspace, true).await.unwrap();
    f.decide("archived", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    let archived = f.fix("archived");
    assert!(
        archived
            .left
            .iter()
            .any(|l| l.contains("pull/8 was left as it is")),
        "{archived:?}"
    );
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn decline_leaves_a_pull_request_on_the_branch_of_a_fix_whose_agent_never_started() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    let agent = crate::chats::default_choice(&f.d).unwrap().agent;
    f.d.usage.account_lost(&f.d, agent, "token expired".into());
    prepare_due(&f.d).await.unwrap();
    assert_eq!(f.fix("schema").state, ReviewCodeFixState::NotStarted);
    // The user opened one from its workspace's branch.
    f.open_pr("schema", 3);
    f.decide("schema", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    assert!(!f.calls().contains("pr close"));
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_decline_cut_short_after_its_archive_closes_the_draft_at_the_next_start() {
    let dir = tempfile::tempdir().unwrap();
    let mut f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    // Its agent opened #4, its turn's end never seen.
    f.open_pr("schema", 4);
    let workspace = f.fix("schema").workspace_id.unwrap();
    let trees: Vec<String> =
        f.d.store
            .worktrees_of(&workspace)
            .unwrap()
            .into_iter()
            .map(|t| t.id)
            .collect();
    // Recorded, begun, archived: then the stop.
    let decision = subjects::decide(
        &f.d.store,
        &|| unreachable!("a code subject writes no file"),
        ReviewDecideParams {
            fix: None,
            subject_ids: vec!["schema".into()],
            action: ReviewDecisionAction::Decline,
            note: None,
            idempotency_key: uuid::Uuid::now_v7().to_string(),
        },
        &now(),
        super::super::Origin::Mac,
    )
    .unwrap()
    .unwrap();
    set_declining(
        &f.d.store,
        "schema",
        Some(&Declining {
            decision: decision.id.clone(),
            worktrees: trees,
        }),
    )
    .unwrap();
    f.d.workspaces.archive(&workspace, true).await.unwrap();
    f = f.restart().await;
    resume(&f.d).await.unwrap();
    assert!(
        f.calls()
            .contains("pr close https://github.com/acme/repo/pull/4\n")
    );
    let fix = f.fix("schema");
    assert_eq!(fix.closed_by.as_deref(), Some(decision.id.as_str()));
    assert!(declining(&f.d.store, "schema").unwrap().is_none());
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn the_draft_is_found_on_the_branch_its_agent_switched_to() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    let workspace = f.fix("schema").workspace_id.unwrap();
    let tree = f.d.store.worktrees_of(&workspace).unwrap().remove(0);
    assert!(
        std::process::Command::new("git")
            .args([
                "-C",
                &tree.path,
                "switch",
                "-q",
                "-c",
                "fix/schema-check-first"
            ])
            .status()
            .unwrap()
            .success()
    );
    let mut prs: Vec<Value> = Vec::new();
    prs.push(serde_json::json!({"number":6,"url":"https://github.com/acme/repo/pull/6","isDraft":true,"state":"OPEN","headRefName":"fix/schema-check-first","createdAt":chrono::Utc::now().to_rfc3339(),"author":{"login":"octocat"}}));
    std::fs::write(f.gh.join("gh-prs.json"), serde_json::to_vec(&prs).unwrap()).unwrap();
    f.turn_ends("schema", None).await;
    let fix = f.fix("schema");
    assert_eq!(fix.state, ReviewCodeFixState::DraftReady, "{fix:?}");
    assert_eq!(fix.pull_requests[0].number, 6);
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn decline_closes_the_draft_on_a_branch_its_agent_switched_to_before_its_turn_ended() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    let workspace = f.fix("schema").workspace_id.unwrap();
    let tree = f.d.store.worktrees_of(&workspace).unwrap().remove(0);
    assert!(
        std::process::Command::new("git")
            .args(["-C", &tree.path, "switch", "-q", "-c", "fix/schema"])
            .status()
            .unwrap()
            .success()
    );
    let prs = serde_json::json!([{"number":6,"url":"https://github.com/acme/repo/pull/6","isDraft":true,"state":"OPEN","headRefName":"fix/schema","createdAt":chrono::Utc::now().to_rfc3339(),"author":{"login":"octocat"}}]);
    std::fs::write(f.gh.join("gh-prs.json"), prs.to_string()).unwrap();
    f.decide("schema", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    assert!(
        f.calls()
            .contains("pr close https://github.com/acme/repo/pull/6\n")
    );
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_draft_found_closed_is_not_one_to_apply() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.open_pr("schema", 2);
    let mut prs: Vec<Value> =
        serde_json::from_slice(&std::fs::read(f.gh.join("gh-prs.json")).unwrap()).unwrap();
    prs[0]["state"] = "CLOSED".into();
    std::fs::write(f.gh.join("gh-prs.json"), serde_json::to_vec(&prs).unwrap()).unwrap();
    f.turn_ends("schema", None).await;
    let fix = f.fix("schema");
    assert_eq!(fix.state, ReviewCodeFixState::Failed);
    assert!(fix.reason.unwrap().contains("was closed"));
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn decline_closes_its_recorded_draft_whatever_branch_the_workspace_is_on() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.open_pr("schema", 7);
    f.turn_ends("schema", None).await;
    let workspace = f.fix("schema").workspace_id.unwrap();
    let tree = f.d.store.worktrees_of(&workspace).unwrap().remove(0);
    assert!(
        std::process::Command::new("git")
            .args(["-C", &tree.path, "switch", "-q", "-c", "elsewhere"])
            .status()
            .unwrap()
            .success()
    );
    f.decide("schema", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    assert!(
        f.calls()
            .contains("pr close https://github.com/acme/repo/pull/7\n")
    );
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_draft_merged_by_hand_is_applied_without_being_marked() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.open_pr("schema", 7);
    f.turn_ends("schema", None).await;
    assert_eq!(f.fix("schema").state, ReviewCodeFixState::DraftReady);
    // Merged by hand after it was recorded.
    let mut prs: Vec<Value> =
        serde_json::from_slice(&std::fs::read(f.gh.join("gh-prs.json")).unwrap()).unwrap();
    prs[0]["state"] = "MERGED".into();
    std::fs::write(f.gh.join("gh-prs.json"), serde_json::to_vec(&prs).unwrap()).unwrap();
    f.decide("schema", ReviewDecisionAction::Apply)
        .await
        .unwrap();
    assert_eq!(f.state("schema"), ReviewSubjectState::Applied);
    assert!(!f.calls().contains("pr ready"));
    assert!(f.fix("schema").pull_requests[0].merged_at.is_some());
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_pull_request_older_than_its_agent_is_never_taken_for_its_draft() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    let workspace = f.fix("schema").workspace_id.unwrap();
    let branch = f.d.store.worktrees_of(&workspace).unwrap()[0]
        .branch
        .clone();
    let prs = serde_json::json!([{"number":2,"url":"https://github.com/acme/repo/pull/2","isDraft":true,"state":"OPEN","headRefName":branch,"createdAt":"2026-01-01T00:00:00Z","author":{"login":"octocat"}}]);
    std::fs::write(f.gh.join("gh-prs.json"), prs.to_string()).unwrap();
    f.turn_ends("schema", None).await;
    let fix = f.fix("schema");
    assert_eq!(fix.state, ReviewCodeFixState::Failed);
    assert!(fix.pull_requests.is_empty());
    f.d.chats.sidecar.shutdown().await;
}

#[test]
fn a_gitlab_merge_request_is_named_in_its_own_project() {
    assert_eq!(
        forge_args(
            Forge::Gitlab,
            &["close"],
            42,
            "https://gitlab.example.com/group/sub/web/-/merge_requests/42"
        ),
        [
            "mr",
            "close",
            "42",
            "-R",
            "https://gitlab.example.com/group/sub/web"
        ]
    );
    assert_eq!(
        forge_args(
            Forge::Github,
            &["ready", "--undo"],
            7,
            "https://github.com/acme/web/pull/7"
        ),
        [
            "pr",
            "ready",
            "https://github.com/acme/web/pull/7",
            "--undo"
        ]
    );
}

#[tokio::test]
async fn a_colleagues_draft_opened_since_is_never_taken_for_its_draft() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    let workspace = f.fix("schema").workspace_id.unwrap();
    let branch = f.d.store.worktrees_of(&workspace).unwrap()[0]
        .branch
        .clone();
    let prs = serde_json::json!([{"number":3,"url":"https://github.com/acme/repo/pull/3","isDraft":true,"state":"OPEN","headRefName":branch,"createdAt":chrono::Utc::now().to_rfc3339(),"author":{"login":"colleague"}}]);
    std::fs::write(f.gh.join("gh-prs.json"), prs.to_string()).unwrap();
    f.turn_ends("schema", None).await;
    assert!(f.fix("schema").pull_requests.is_empty());
    f.decide("schema", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    assert!(!f.calls().contains("pr close"));
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_draft_opened_after_the_user_switched_accounts_is_still_its_agents() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    f.d.store.kv_set("gh_login", "octocat").unwrap();
    prepare_due(&f.d).await.unwrap();
    // `gh auth switch` since Chauffeur read the login.
    std::fs::write(f.gh.join("gh-user"), "hubot").unwrap();
    let workspace = f.fix("schema").workspace_id.unwrap();
    let branch = f.d.store.worktrees_of(&workspace).unwrap()[0]
        .branch
        .clone();
    let prs = serde_json::json!([{"number":4,"url":"https://github.com/acme/repo/pull/4","isDraft":true,"state":"OPEN","headRefName":branch,"createdAt":chrono::Utc::now().to_rfc3339(),"author":{"login":"hubot"}}]);
    std::fs::write(f.gh.join("gh-prs.json"), prs.to_string()).unwrap();
    f.turn_ends("schema", None).await;
    assert_eq!(f.fix("schema").state, ReviewCodeFixState::DraftReady);
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn a_grouped_decline_closes_each_draft_a_retry_turn_included() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    for id in ["first", "retried"] {
        f.subject(id, code());
    }
    prepare_due(&f.d).await.unwrap();
    f.open_pr("first", 7);
    f.turn_ends("first", None).await;
    f.turn_ends("retried", None).await;
    assert_eq!(f.fix("retried").state, ReviewCodeFixState::Failed);
    // The user asked its agent to carry on: it opened its draft, its turn not ended.
    let chat = f.fix("retried").chat_id.unwrap();
    f.d.chats.on_event(&chat, ChatEvent::TurnStarted);
    f.open_pr("retried", 8);
    let key = uuid::Uuid::now_v7().to_string();
    super::super::decide(
        &f.d,
        ReviewDecideParams {
            fix: None,
            subject_ids: vec!["first".into(), "retried".into()],
            action: ReviewDecisionAction::Decline,
            note: None,
            idempotency_key: key,
        },
        super::super::Origin::Mac,
    )
    .await
    .unwrap();
    assert!(
        f.calls()
            .contains("pr close https://github.com/acme/repo/pull/7\n")
    );
    assert!(
        f.calls()
            .contains("pr close https://github.com/acme/repo/pull/8\n")
    );
    for id in ["first", "retried"] {
        assert!(f.fix(id).closed_by.is_some());
        assert!(declining(&f.d.store, id).unwrap().is_none());
    }
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn decline_closes_a_draft_reopened_since_it_was_seen_closed() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.open_pr("schema", 5);
    let set = |state: &str| {
        let mut prs: Vec<Value> =
            serde_json::from_slice(&std::fs::read(f.gh.join("gh-prs.json")).unwrap()).unwrap();
        prs[0]["state"] = state.into();
        std::fs::write(f.gh.join("gh-prs.json"), serde_json::to_vec(&prs).unwrap()).unwrap();
    };
    set("CLOSED");
    f.turn_ends("schema", None).await;
    assert!(f.fix("schema").pull_requests[0].closed_at.is_some());
    set("OPEN");
    // The workspace on another branch meanwhile.
    let workspace = f.fix("schema").workspace_id.unwrap();
    let tree = f.d.store.worktrees_of(&workspace).unwrap().remove(0);
    assert!(
        std::process::Command::new("git")
            .args(["-C", &tree.path, "switch", "-q", "-c", "elsewhere"])
            .status()
            .unwrap()
            .success()
    );
    f.decide("schema", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    assert!(
        f.calls()
            .contains("pr close https://github.com/acme/repo/pull/5\n")
    );
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn decline_says_when_a_reopened_draft_could_not_be_closed() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.open_pr("schema", 5);
    let set = |state: &str| {
        let mut prs: Vec<Value> =
            serde_json::from_slice(&std::fs::read(f.gh.join("gh-prs.json")).unwrap()).unwrap();
        prs[0]["state"] = state.into();
        std::fs::write(f.gh.join("gh-prs.json"), serde_json::to_vec(&prs).unwrap()).unwrap();
    };
    set("CLOSED");
    f.turn_ends("schema", None).await;
    set("OPEN");
    std::fs::write(f.gh.join("fail-close"), "").unwrap();
    f.decide("schema", ReviewDecisionAction::Decline)
        .await
        .unwrap();
    assert!(
        f.fix("schema")
            .left
            .iter()
            .any(|l| l.contains("pull/5 was not closed"))
    );
    f.d.chats.sidecar.shutdown().await;
}

async fn with_draft(root: &Path) -> Fixture {
    let f = Fixture::new(root).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.open_pr("schema", 7);
    f.turn_ends("schema", None).await;
    f
}

#[tokio::test]
async fn an_unmentioned_fix_still_preparing_waits_for_an_answer() {
    let dir = tempfile::tempdir().unwrap();
    let f = Fixture::new(dir.path()).await;
    f.subject("schema", code());
    prepare_due(&f.d).await.unwrap();
    f.d.store
        .kv_set("reviews.subjects_at", "new analysis")
        .unwrap();
    assert_eq!(f.fix("schema").state, ReviewCodeFixState::Preparing);
    assert!(super::super::announce_weekly(&f.d, Local::now().date_naive()).unwrap());
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn only_current_matching_reads_change_a_draft_and_reopening_brings_it_back() {
    let dir = tempfile::tempdir().unwrap();
    let f = with_draft(dir.path()).await;
    let pr = f.fix("schema").pull_requests.remove(0);
    let read = |state: &str| Observation {
        repo: pr.repo.clone(),
        number: pr.number,
        url: pr.url.clone(),
        state: state.into(),
        draft: false,
        began: Instant::now(),
    };
    let stale = read("CLOSED");
    let list =
        |days| subjects::list(&f.d.store, Local::now() + chrono::Duration::days(days)).unwrap();
    f.d.store
        .kv_set("reviews.subjects_at", "new analysis")
        .unwrap();
    assert!(subjects::is_open(&list(0)[0]));
    update_prs(&f.d, "schema", vec![read("MERGED")])
        .await
        .unwrap();
    assert!(!subjects::is_open(&list(27)[0]));
    assert!(!super::super::announce_weekly(&f.d, Local::now().date_naive()).unwrap());
    assert!(list(29).is_empty());
    update_prs(&f.d, "schema", vec![read("OPEN")])
        .await
        .unwrap();
    update_prs(
        &f.d,
        "schema",
        vec![
            stale,
            Observation {
                repo: "other".into(),
                ..read("CLOSED")
            },
            Observation {
                url: "other".into(),
                ..read("CLOSED")
            },
        ],
    )
    .await
    .unwrap();
    assert!(subjects::is_open(&list(29)[0]));
    assert!(subjects::decisions(&f.d.store).unwrap().is_empty());
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn startup_updates_closed_drafts_without_deciding_or_archiving() {
    let dir = tempfile::tempdir().unwrap();
    let f = with_draft(dir.path()).await;
    let file = f.gh.join("gh-prs.json");
    let mut prs: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    prs[0]["state"] = "CLOSED".into();
    std::fs::write(file, serde_json::to_vec(&prs).unwrap()).unwrap();
    let f = f.restart().await;
    super::super::resume_fixes(&f.d).await.unwrap();
    let fix = f.fix("schema");
    assert_eq!(f.state("schema"), ReviewSubjectState::Open);
    assert!(fix.closed_by.is_none() && fix.pull_requests[0].closed_at.is_some());
    assert_eq!(
        f.d.workspaces
            .row(&fix.workspace_id.unwrap())
            .unwrap()
            .state,
        WorkspaceState::Ready
    );
    assert!(!f.calls().contains("pr close"));
    f.d.chats.sidecar.shutdown().await;
}

#[tokio::test]
async fn partial_reads_update_only_seen_requests_even_after_an_answer() {
    let dir = tempfile::tempdir().unwrap();
    let f = with_draft(dir.path()).await;
    f.decide("schema", ReviewDecisionAction::Apply)
        .await
        .unwrap();
    let mut fix = f.fix("schema");
    let mut second = fix.pull_requests[0].clone();
    second.number = 8;
    second.url = "https://github.com/acme/repo/pull/8".into();
    fix.pull_requests.push(second.clone());
    save(&f.d.store, "schema", &fix).unwrap();
    let file = f.gh.join("gh-prs.json");
    let mut prs: Vec<Value> = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    prs[0]["state"] = "MERGED".into();
    std::fs::write(&file, serde_json::to_vec(&prs).unwrap()).unwrap();
    reconcile_fixes(&f.d).await.unwrap();
    let fix = f.fix("schema");
    assert!(fix.pull_requests[0].merged_at.is_some());
    assert_eq!(fix.pull_requests[1], second);
    assert_eq!(f.state("schema"), ReviewSubjectState::Applied);
    f.d.chats.sidecar.shutdown().await;
}
