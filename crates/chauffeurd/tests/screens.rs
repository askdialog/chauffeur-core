//! The screens' listener as a browser meets it: a page keeps its sandbox wherever it is opened, its
//! address opens the files of its own folder and no others, and an export draws it whole. Drawing
//! needs the machine's Chrome: those tests pass without one, saying so.

use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use chauffeur_protocol::client::{CreateChatParams, CreateWorkspaceParams, DesignExportParams};
use chauffeur_protocol::deck::{DeckExportFormat, DeckExportParams, DeckParams};
use chauffeur_protocol::model::ChatKind;
use chauffeurd::canvas::DesignServer;
use chauffeurd::{Daemon, design_export, paths::Paths};

/// A font made for these tests, whose every letter is a square.
const FONT: &[u8] = include_bytes!("fixtures/screens/square.ttf");
const ICON: &str = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2 22 22H2Z"/></svg>"#;

struct Fixture {
    _dir: tempfile::TempDir,
    root: PathBuf,
    daemon: Arc<Daemon>,
}

/// A daemon with its screens' listener up, and one repo holding what a design has no business with.
async fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let clone = root.join("clones/repo-a");
    write(&clone, "service-account.json", r#"{"key": "REPO-SECRET"}"#);
    write(
        &clone,
        "config.js",
        r#"module.exports = { key: "REPO-SECRET" }"#,
    );
    write(
        &clone,
        "site/index.html",
        "<link rel=stylesheet href=style.css>",
    );
    write(&clone, "site/style.css", "p{}");
    for args in [
        &["init", "-q", "-b", "main"][..],
        &["add", "-A"],
        &["commit", "-q", "-m", "initial"],
    ] {
        let identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
        let git = Command::new("git")
            .arg("-C")
            .arg(&clone)
            .args(identity)
            .args(args)
            .status()
            .unwrap();
        assert!(git.success(), "git {args:?}");
    }
    let home = root.join("home");
    write(
        &home,
        "settings.toml",
        format!(
            "github_org = \"\"\ngithub_sources = false\ndefault_repos = [\"repo-a\"]\nbranch_prefix = \"t\"\n\
             clone_roots = []\nport_range_start = 46900\nlinear_enabled = false\n\n\
             [repos.repo-a]\npath = \"{}\"\ndefault_branch = \"main\"\n",
            clone.display()
        ),
    );
    let paths = Paths::new(home, root.join("workspaces"), root.join("repos"));
    let daemon = Daemon::open(paths).unwrap();
    daemon.chats.use_api_reachable(true);
    tokio::spawn(DesignServer::serve(daemon.clone()));
    while daemon.designs.export_url("up").is_none() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Fixture {
        _dir: dir,
        root,
        daemon,
    }
}

fn write(dir: &Path, file: &str, content: impl AsRef<[u8]>) {
    let path = dir.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, content).unwrap();
}

impl Fixture {
    async fn workspace(&self, name: &str) -> chauffeur_protocol::model::WorkspaceInfo {
        let params = CreateWorkspaceParams {
            name: Some(name.into()),
            ..Default::default()
        };
        self.daemon
            .workspaces
            .create(params)
            .await
            .unwrap()
            .workspace
    }

    /// A design chat of the workspace: its id and its folder.
    async fn design(&self, workspace: &str) -> (String, PathBuf) {
        let params = CreateChatParams {
            workspace: workspace.into(),
            kind: Some(ChatKind::Design),
            ..Default::default()
        };
        let chat = self.daemon.chats.create(params).await.unwrap();
        let path = self.daemon.workspaces.row(workspace).unwrap().path;
        let dir = chauffeurd::design::design_dir(&path, &chat.id).unwrap();
        (chat.id, dir.into())
    }

    /// Exports draw with the machine's Chrome, kept off the keychain and the clipboard. False
    /// without one.
    fn draws(&self) -> bool {
        let path = std::env::var("PATH").ok();
        let Some(chrome) = design_export::find_chrome(path.as_deref()) else {
            eprintln!("no Chrome on this machine: nothing is drawn");
            return false;
        };
        let script = self.root.join("chrome");
        let run = format!(
            "#!/bin/sh\nexec '{}' --use-mock-keychain \"$@\"\n",
            chrome.display()
        );
        std::fs::write(&script, run).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        self.daemon.designs.use_chrome(script);
        true
    }

    async fn export(&self, chat: &str, file: &str) -> Vec<u8> {
        let params = DesignExportParams {
            chat: chat.into(),
            files: vec![file.into()],
            name: Some(file.into()),
        };
        let export = design_export::export(&self.daemon, &params).await.unwrap();
        std::fs::read(export.path).unwrap()
    }
}

/// The policy's sandbox, which is there once.
fn sandbox(response: &reqwest::Response) -> String {
    let policy = response.headers()["content-security-policy"]
        .to_str()
        .unwrap();
    let mut directives = policy.split(';').map(str::trim);
    let sandbox = directives
        .find(|d| d.starts_with("sandbox"))
        .unwrap_or_default();
    assert!(!directives.any(|d| d.starts_with("sandbox")), "{policy}");
    sandbox.to_string()
}

fn read_by_a_page(response: &reqwest::Response) -> bool {
    response
        .headers()
        .get("access-control-allow-origin")
        .is_some_and(|origin| origin == "*")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_keeps_its_sandbox_and_its_address_opens_its_own_folder_only() {
    let f = fixture().await;
    let d = &f.daemon;
    let ws = f.workspace("mine").await;
    let other = f.workspace("other").await;
    let root = PathBuf::from(&ws.path);
    let (chat, dir) = f.design(&ws.id).await;
    let (neighbour, neighbour_dir) = f.design(&ws.id).await;
    for dir in [&dir, &neighbour_dir] {
        write(dir, "a.html", "<p>a</p>");
        write(dir, "icon.svg", ICON);
        write(dir, "data.json", "{}");
        write(dir, "comments.json", r#"{"comments": []}"#);
    }
    write(&root, ".chauffeur/note.md", "a note");
    write(&root, ".chauffeur/artifacts/deck/01.html", "<p>1</p>");
    write(&root, ".chauffeur/artifacts/deck/brand/a.css", "p{}");
    write(
        Path::new(&other.path),
        ".chauffeur/note.md",
        "another workspace's",
    );
    let http = reqwest::Client::new();
    let get = async |url: &str| http.get(url).send().await.unwrap();
    let whole = "sandbox allow-scripts allow-forms";

    // A design's screen and what it loads, which it may read; not what was said of it.
    let base = d.designs.base_url(&ws.id, &chat).unwrap();
    for (file, read) in [
        ("a.html", true),
        ("a.html?capture=1", true),
        ("icon.svg", true),
        ("data.json", true),
        ("comments.json", false),
    ] {
        let answer = get(&format!("{base}{file}")).await;
        assert_eq!(answer.status(), 200, "{file}");
        assert_eq!(sandbox(&answer), whole, "{file}");
        assert_eq!(read_by_a_page(&answer), read, "{file}");
    }
    // The workspace's pages too. A repo's are shown with the files they load, never read by it:
    // the repo holds more than what the page was made with.
    let page = d
        .designs
        .file_url(&ws.id, "repo-a/site/index.html")
        .unwrap();
    let slide = d
        .designs
        .file_url(&ws.id, ".chauffeur/artifacts/deck/01.html")
        .unwrap();
    for (url, read) in [
        (page.clone(), false),
        (page.replace("index.html", "style.css"), false),
        (format!("{slide}?deck=1"), true),
        (slide.replace("01.html", "brand/a.css"), true),
    ] {
        let answer = get(&url).await;
        assert_eq!(answer.status(), 200, "{url}");
        assert_eq!(sandbox(&answer), whole, "{url}");
        assert_eq!(read_by_a_page(&answer), read, "{url}");
    }

    // The key of a page's address, which the page can read, opens nothing outside its folder.
    let key = |url: &str, at: usize| url.split('/').nth(at).unwrap().to_string();
    let origin = base.split('/').take(3).collect::<Vec<_>>().join("/");
    let screen = key(&base, 3);
    let deck = key(&slide, 4);
    let repo = key(&page, 4);
    let copy = d
        .designs
        .file_url(&ws.id, &format!(".chauffeur/designs/{chat}/a.html"))
        .unwrap();
    let copy = key(&copy, 4);
    let file =
        |key: &str, workspace: &str, path: &str| format!("{origin}/files/{key}/{workspace}/{path}");
    let neighbour_file = format!(".chauffeur/designs/{neighbour}/a.html");
    for refused in [
        format!("{origin}/{screen}/{}/{neighbour}/a.html", ws.id),
        file(&screen, &ws.id, "repo-a/service-account.json"),
        file(&screen, &ws.id, "repo-a/config.js"),
        file(&screen, &other.id, ".chauffeur/note.md"),
        file(&copy, &ws.id, "repo-a/config.js"),
        file(&copy, &ws.id, ".chauffeur/note.md"),
        file(&copy, &ws.id, &neighbour_file),
        file(&deck, &ws.id, "repo-a/service-account.json"),
        file(&deck, &ws.id, &neighbour_file),
        file(&repo, &ws.id, ".chauffeur/note.md"),
        file(&repo, &other.id, "repo-a/config.js"),
        file(&repo, &ws.slug, "repo-a/config.js"),
        file(&repo, &ws.id, "repo-a/../.chauffeur/note.md"),
    ] {
        // As written: a client would tidy the `..` away.
        let status = get(&refused.replace("..", "%2e%2e")).await.status();
        assert_eq!(status, 404, "{refused}");
    }
    // A note at the top of the notes, the user's own, still opens those below.
    let note = d.designs.file_url(&ws.id, ".chauffeur/note.md").unwrap();
    let below = file(&key(&note, 4), &ws.id, ".chauffeur/artifacts/deck/01.html");
    let below = get(&below).await;
    assert_eq!(below.status(), 200);
    assert!(!read_by_a_page(&below));
}

/// A page showing its font, a masked icon, a module's text and a file's: from the files beside it,
/// or, `inlined`, with nothing left to load.
fn drawn(inlined: bool) -> String {
    let data = |mime: &str, bytes: &[u8]| {
        let base64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        format!("data:{mime};base64,{base64}")
    };
    let (font, icon, module) = if inlined {
        (
            data("font/ttf", FONT),
            data("image/svg+xml", ICON.as_bytes()),
            "document.getElementById('m').textContent = 'module'; document.getElementById('j').textContent = 'file'".to_string(),
        )
    } else {
        (
            "square.ttf".into(),
            "icon.svg".into(),
            "import { label } from './part.js'; document.getElementById('m').textContent = label; \
             document.getElementById('j').textContent = (await (await fetch('data.json')).json()).label"
                .into(),
        )
    };
    format!(
        r#"<!doctype html><meta charset="utf-8"><style>
@font-face {{ font-family: Brand; src: url({font}) format("truetype") }}
body {{ margin: 0; font: 32px Brand, monospace; background: #fff }}
div {{ width: 60px; height: 60px; background: #06c; -webkit-mask: url({icon}) center/contain no-repeat; mask: url({icon}) center/contain no-repeat }}
</style><p>Brand</p><div></div><p id="m">-</p><p id="j">-</p><script type="module">{module}</script>"#
    )
}

fn write_drawn(dir: &Path) {
    write(dir, "linked.html", drawn(false));
    write(dir, "inlined.html", drawn(true));
    write(dir, "square.ttf", FONT);
    write(dir, "icon.svg", ICON);
    write(dir, "part.js", "export const label = 'module'");
    write(dir, "data.json", r#"{"label": "file"}"#);
}

/// A page that turns red once it has read a file of another folder, or the page that frames it.
fn curious(workspaces: [&str; 2]) -> String {
    let roots = workspaces.map(|workspace| format!("\"{workspace}/repo-a\""));
    let script = r##"
const red = () => (document.body.style.background = "#c00");
const key = location.pathname.split("/").find((part) => part.length === 32);
var module = { exports: null };
for (const root of ROOTS) {
  const file = (name) => ["", "files", key, root, name].join("/");
  fetch(file("service-account.json")).then((answer) => answer.ok && red(), () => {});
  const script = document.createElement("script");
  script.onload = () => module.exports && red();
  script.src = file("config.js");
  document.head.append(script);
}
try { if (parent !== window && parent.document) red(); } catch {}
"##
    .replace("ROOTS", &format!("[{}]", roots.join(",")));
    format!("{CALM}<script>{script}</script>")
}

/// The same page, never turned red.
const CALM: &str =
    r##"<!doctype html><meta charset="utf-8"><body style="margin:0;background:#0a0">"##;

#[tokio::test(flavor = "multi_thread")]
async fn an_export_draws_a_screen_with_its_own_files_and_shows_it_nothing_else() {
    let f = fixture().await;
    if !f.draws() {
        return;
    }
    let ws = f.workspace("mine").await;
    let other = f.workspace("other").await;
    let (chat, dir) = f.design(&ws.id).await;
    write_drawn(&dir);
    write(&dir, "curious.html", curious([&ws.id, &other.slug]));
    write(&dir, "calm.html", CALM);
    let screens = ["linked", "inlined", "curious", "calm"]
        .map(|name| format!(r#"{{"file": "{name}.html", "label": "Screen", "height": 400}}"#));
    let canvas = format!(
        r#"{{"pages": [{{"name": "P", "sections": [{{"title": "S", "screens": [{}]}}]}}]}}"#,
        screens.join(",")
    );
    write(&dir, "canvas.json", canvas);

    assert!(
        f.export(&chat, "linked.html").await == f.export(&chat, "inlined.html").await,
        "a screen is drawn with the files beside it"
    );
    assert!(
        f.export(&chat, "curious.html").await == f.export(&chat, "calm.html").await,
        "a screen read a repo's file, or the page that frames it"
    );
}

/// What a PDF draws: its streams, inflated.
fn printed(pdf: &[u8]) -> String {
    let find = |from: usize, what: &[u8]| {
        let found = pdf[from..].windows(what.len()).position(|w| w == what);
        found.map(|at| from + at)
    };
    let mut drawn = String::new();
    let mut at = 0;
    while let Some(start) = find(at, b"stream\n") {
        let start = start + b"stream\n".len();
        at = find(start, b"endstream").unwrap_or(pdf.len());
        let mut inflated = Vec::new();
        let stream = &pdf[start..at];
        if flate2::read::ZlibDecoder::new(stream)
            .read_to_end(&mut inflated)
            .is_err()
        {
            inflated = stream.to_vec();
        }
        drawn.push_str(&String::from_utf8_lossy(&inflated));
        at += b"endstream".len();
    }
    drawn
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deck_is_drawn_and_printed_with_its_own_files() {
    let f = fixture().await;
    if !f.draws() {
        return;
    }
    let ws = f.workspace("mine").await;
    let deck = Path::new(&ws.path).join(".chauffeur/artifacts/deck");
    write_drawn(&deck);
    write(
        &deck,
        "deck.json",
        r#"{"title": "Deck", "width": 640, "height": 480, "slides": [{"file": "linked.html", "title": "1"}, {"file": "inlined.html", "title": "2"}]}"#,
    );
    let path = ".chauffeur/artifacts/deck/deck.json";
    let export = async |format: DeckExportFormat, slide: Option<&str>| {
        let params = DeckExportParams {
            workspace: ws.id.clone(),
            path: path.into(),
            format,
            slide: slide.map(str::to_string),
        };
        let export = chauffeurd::deck_export::export(&f.daemon, &params)
            .await
            .unwrap();
        std::fs::read(Path::new(&ws.path).join(export.path)).unwrap()
    };
    assert!(
        export(DeckExportFormat::Png, Some("linked.html")).await
            == export(DeckExportFormat::Png, Some("inlined.html")).await,
        "a slide is drawn with the files beside it"
    );
    let pdf = export(DeckExportFormat::Pdf, None).await;
    let pages = String::from_utf8_lossy(&pdf)
        .matches("/Type /Page\n")
        .count();
    assert_eq!(pages, 2, "a page per slide");
    // The icon's colour is a background, `#06c` as a PDF writes it.
    assert_eq!(printed(&pdf).matches("0 .4 .8 rg").count(), 2);
    // The page the user opens to present, and the one they download, keep each slide in its frame.
    let html = export(DeckExportFormat::Html, None).await;
    let html = String::from_utf8(html).unwrap();
    assert_eq!(html.matches("<iframe").count(), 2);
    assert_eq!(
        html.matches(r#"sandbox="allow-scripts allow-forms""#)
            .count(),
        2
    );
    let params = DeckParams {
        workspace: ws.id.clone(),
        path: path.into(),
        version: None,
    };
    assert!(chauffeurd::deck_export::presenter(&f.daemon, &params).is_ok());
}
