//! Claude Code's allow rules, `permissions.allow` in its `settings.json`, added and removed by
//! splicing the file's text: every other byte stays as it was. A file that is not strict JSON, or
//! whose `permissions` or `allow` is not what Claude Code reads, is refused rather than repaired.
use crate::{Error, Result};
use serde_json::Value;

/// Whether `rule` reads as a Claude Code permission rule: a tool's name, with what it applies
/// to in parentheses (`Bash(npm test:*)`, `WebFetch(domain:docs.rs)`, `mcp__server__tool`).
pub(super) fn valid(rule: &str) -> bool {
    let (tool, rest) = match rule.find('(') {
        Some(open) => (&rule[..open], Some(&rule[open..])),
        None => (rule, None),
    };
    let mut chars = tool.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && rest.is_none_or(|rest| rest.len() > 2 && rest.ends_with(')'))
        && !rule.chars().any(char::is_control)
}

/// The text of a settings file holding only `rule`.
fn fresh(rule: &str) -> String {
    let rule = quoted(rule);
    format!("{{\n  \"permissions\": {{\n    \"allow\": [\n      {rule}\n    ]\n  }}\n}}\n")
}

fn quoted(rule: &str) -> String {
    serde_json::to_string(rule).expect("a string serializes")
}

/// `text` (None for no file) with `rule` added at the end of `permissions.allow`, the object and
/// the list made when missing, and the bytes inserted; None when the list holds it already.
pub(super) fn add(path: &str, text: Option<&str>, rule: &str) -> Result<Option<(String, String)>> {
    let Some(text) = text else {
        let made = fresh(rule);
        return Ok(Some((made.clone(), made)));
    };
    let (mut expected, root) = read(path, text)?;
    // Keys held twice are refused before anything else: readers take them differently.
    let permissions = member(path, &root, "permissions")?;
    let allow_node = permissions
        .map(|permissions| member(path, permissions, "allow"))
        .transpose()?
        .flatten();
    let allow = expected
        .as_object_mut()
        .expect("checked an object")
        .entry("permissions")
        .or_insert_with(|| Value::Object(Default::default()))
        .as_object_mut()
        .ok_or_else(|| not_what(path, "permissions"))?
        .entry("allow")
        .or_insert_with(|| Value::Array(Vec::new()))
        .as_array_mut()
        .ok_or_else(|| not_what(path, "permissions.allow"))?;
    if allow.iter().any(|v| v.as_str() == Some(rule)) {
        return Ok(None);
    }
    allow.push(Value::String(rule.into()));
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let rule = quoted(rule);
    let (new, inserted) = match permissions {
        None => append(text, &root, eol, |l| match &l.indent {
            Some(at) => {
                let (u, e) = (&l.unit, eol);
                format!(
                    "\"permissions\": {{{e}{at}{u}\"allow\": [{e}{at}{u}{u}{rule}{e}{at}{u}]{e}{at}}}"
                )
            }
            None => format!("\"permissions\": {{\"allow\": [{rule}]}}"),
        }),
        Some(permissions) => match allow_node {
            None => append(text, permissions, eol, |l| match &l.indent {
                Some(at) => {
                    let (u, e) = (&l.unit, eol);
                    format!("\"allow\": [{e}{at}{u}{rule}{e}{at}]")
                }
                None => format!("\"allow\": [{rule}]"),
            }),
            Some(allow) => append(text, allow, eol, |_| rule.clone()),
        },
    };
    checked(path, &new, &expected).map(|new| Some((new, inserted)))
}

/// `text` without the rule Chauffeur wrote as the bytes `inserted`, found as the same bytes in
/// `permissions.allow` (a rule the user rewrote, escapes included, is theirs): those very bytes
/// when all are still there around it, which takes back a list or an object they made; else the
/// rule alone with one comma, every blank staying. When the list does not hold it, or holds it
/// several times none of which is the bytes inserted, the file stays: `Ok(Err(why))`.
pub(super) fn remove(
    path: &str,
    text: &str,
    rule: &str,
    inserted: &str,
) -> Result<std::result::Result<String, String>> {
    let gone = || {
        Ok(Err(format!(
            "{path} no longer allows “{rule}” as Chauffeur wrote it: you changed or removed it"
        )))
    };
    let (mut expected, root) = read(path, text)?;
    let Some(allow) = member(path, &root, "permissions")?
        .map(|permissions| member(path, permissions, "allow"))
        .transpose()?
        .flatten()
    else {
        return gone();
    };
    let Kind::Array(items) = &allow.kind else {
        return Err(not_what(path, "permissions.allow"));
    };
    let written = quoted(rule);
    let same: Vec<usize> = (0..items.len())
        .filter(|&k| text[items[k].start..items[k].end] == written)
        .collect();
    // Where the bytes inserted are all still around it, that copy is Chauffeur's.
    let exact = |k: usize| {
        // The rule is what `inserted` ends with, past any key it made.
        inserted
            .rfind(&written)
            .and_then(|before| items[k].start.checked_sub(before))
            .filter(|&from| text.get(from..from + inserted.len()) == Some(inserted))
    };
    let k = match (
        same.iter().rev().find(|&&k| exact(k).is_some()),
        same.as_slice(),
    ) {
        (Some(&k), _) => k,
        (None, []) => return gone(),
        (None, [k]) => *k,
        (None, _) => {
            return Ok(Err(format!(
                "{path} allows “{rule}” {} times now, none as Chauffeur wrote it: remove the copy you do not want there",
                same.len()
            )));
        }
    };
    expected["permissions"]["allow"]
        .as_array_mut()
        .expect("read as a list")
        .remove(k);
    let item = &items[k];
    if let Some(from) = exact(k) {
        let new = format!("{}{}", &text[..from], &text[from + inserted.len()..]);
        // What it made goes with it, once empty.
        let mut emptied = expected.clone();
        let permissions = emptied["permissions"]
            .as_object_mut()
            .expect("read as an object");
        if permissions["allow"].as_array().is_some_and(Vec::is_empty) {
            permissions.remove("allow");
        }
        let mut none = emptied.clone();
        if none["permissions"]
            .as_object()
            .is_some_and(|p| p.is_empty())
        {
            none.as_object_mut()
                .expect("an object")
                .remove("permissions");
        }
        if let Ok(value) = serde_json::from_str::<Value>(&new)
            && [&expected, &emptied, &none].contains(&&value)
        {
            return Ok(Ok(new));
        }
    }
    // The rule's bytes and one comma, as two spans: the blanks between them stay.
    let comma = |from: usize, to: usize| text[from..to].find(',').map(|c| from + c);
    let comma = match items.len() {
        1 => None,
        _ if k > 0 => comma(items[k - 1].end, item.start),
        _ => comma(item.end, items[1].start),
    };
    let mut spans = vec![(item.start, item.end)];
    spans.extend(comma.map(|c| (c, c + 1)));
    spans.sort();
    let mut new = String::new();
    let mut at = 0;
    for (from, to) in spans {
        new.push_str(&text[at..from]);
        at = to;
    }
    new.push_str(&text[at..]);
    checked(path, &new, &expected).map(Ok)
}

fn not_what(path: &str, key: &str) -> Error {
    Error::Conflict(format!(
        "{key} in {path} is not what Claude Code reads (an object of lists): fix it in your editor"
    ))
}

/// The file's value and its layout, when it is a JSON object.
fn read(path: &str, text: &str) -> Result<(Value, Node)> {
    let value: Value = serde_json::from_str(text).map_err(|error| {
        Error::Conflict(format!(
            "{path} is not valid JSON ({error}): Chauffeur leaves it to your editor"
        ))
    })?;
    match (Parser { text, at: 0 }).value() {
        Some(root) if matches!(root.kind, Kind::Object(_)) && value.is_object() => {
            Ok((value, root))
        }
        _ => Err(Error::Conflict(format!(
            "{path} does not hold a JSON object: Chauffeur leaves it to your editor"
        ))),
    }
}

/// `new`, once it reads as `expected`: the splice changed the rule and nothing else.
fn checked(path: &str, new: &str, expected: &Value) -> Result<String> {
    match serde_json::from_str::<Value>(new) {
        Ok(value) if value == *expected => Ok(new.to_string()),
        _ => Err(Error::Conflict(format!(
            "Chauffeur could not change the allow rules of {path} without changing more of it: \
             add or remove the rule in your editor"
        ))),
    }
}

/// The value of `key` in the object `node`; refused when the object holds it twice, which
/// readers take differently.
fn member<'a>(path: &str, node: &'a Node, key: &str) -> Result<Option<&'a Node>> {
    let Kind::Object(members) = &node.kind else {
        return Err(not_what(path, key));
    };
    let mut found = members.iter().filter(|m| m.name == key);
    let first = found.next().map(|m| &m.value);
    if found.next().is_some() {
        return Err(Error::Conflict(format!(
            "{path} holds “{key}” twice: keep one in your editor"
        )));
    }
    Ok(first)
}

/// How the elements of a list or an object are laid out.
struct Layout {
    /// The indentation of an element on its own line; None when they share one line.
    indent: Option<String>,
    /// One level of indentation.
    unit: String,
}

/// The indentation of the line `at` is on.
fn line_indent(text: &str, at: usize) -> &str {
    let start = text[..at].rfind('\n').map_or(0, |n| n + 1);
    let line = &text[start..at];
    &line[..line.len() - line.trim_start_matches([' ', '\t']).len()]
}

/// `text` with `piece` as the last element of the list or object `node`, laid out as the
/// elements before it are; in an empty one, on a line of its own.
fn append(
    text: &str,
    node: &Node,
    eol: &str,
    piece: impl FnOnce(&Layout) -> String,
) -> (String, String) {
    let spans: Vec<(usize, usize)> = match &node.kind {
        Kind::Object(members) => members.iter().map(|m| (m.key, m.value.end)).collect(),
        Kind::Array(items) => items.iter().map(|item| (item.start, item.end)).collect(),
        _ => unreachable!("only lists and objects get elements"),
    };
    let (open, close) = (node.start, node.end - 1);
    let list = matches!(node.kind, Kind::Array(_));
    let outer = line_indent(text, open);
    let Some(&(last_start, last_end)) = spans.last() else {
        // An empty list or object keeps the blanks it holds: the element goes before them, on
        // a line of its own when they end one; an empty list holds it on one line.
        let inner = &text[open + 1..close];
        let unit = "  ".to_string();
        let indent = format!("{outer}{unit}");
        let (before, layout) = if inner.contains('\n') || (inner.is_empty() && !list) {
            (format!("{eol}{indent}"), Some(indent))
        } else {
            (String::new(), None)
        };
        let after = if inner.is_empty() && !list {
            format!("{eol}{outer}")
        } else {
            String::new()
        };
        let piece = piece(&Layout {
            indent: layout,
            unit,
        });
        let inserted = format!("{before}{piece}{after}");
        return (
            format!("{}{inserted}{}", &text[..=open], &text[open + 1..]),
            inserted,
        );
    };
    let sep = match spans.len() {
        1 => &text[open + 1..last_start],
        n => {
            let between = &text[spans[n - 2].1..last_start];
            &between[between.find(',').map_or(0, |c| c + 1)..]
        }
    };
    let layout = match sep.rfind('\n') {
        Some(n) => {
            let indent = &sep[n + 1..];
            let unit = indent
                .strip_prefix(outer)
                .filter(|unit| !unit.is_empty())
                .unwrap_or("  ");
            Layout {
                indent: Some(indent.to_string()),
                unit: unit.to_string(),
            }
        }
        None => Layout {
            indent: None,
            unit: String::new(),
        },
    };
    let sep = if sep.is_empty() { " " } else { sep };
    let inserted = format!(",{sep}{}", piece(&layout));
    (
        format!("{}{inserted}{}", &text[..last_end], &text[last_end..]),
        inserted,
    )
}

/// A JSON value and its bytes `start..end` in the text.
struct Node {
    start: usize,
    end: usize,
    kind: Kind,
}

enum Kind {
    Object(Vec<Member>),
    Array(Vec<Node>),
    Other,
}

struct Member {
    name: String,
    /// Where its key starts.
    key: usize,
    value: Node,
}

/// Reads the spans of a text serde_json already accepted: it checks nothing more.
struct Parser<'a> {
    text: &'a str,
    at: usize,
}

impl Parser<'_> {
    fn byte(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn blank(&mut self) {
        while matches!(self.byte(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn value(&mut self) -> Option<Node> {
        self.blank();
        let start = self.at;
        let kind = match self.byte()? {
            b'{' => {
                self.at += 1;
                let mut members = Vec::new();
                while self.next_element(b'}')? {
                    let key = self.at;
                    let name = self.string()?;
                    self.blank();
                    if self.byte()? != b':' {
                        return None;
                    }
                    self.at += 1;
                    let value = self.value()?;
                    members.push(Member { name, key, value });
                }
                Kind::Object(members)
            }
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                while self.next_element(b']')? {
                    items.push(self.value()?);
                }
                Kind::Array(items)
            }
            b'"' => {
                self.string()?;
                Kind::Other
            }
            _ => {
                while !matches!(
                    self.byte(),
                    None | Some(b',' | b']' | b'}' | b' ' | b'\t' | b'\n' | b'\r')
                ) {
                    self.at += 1;
                }
                Kind::Other
            }
        };
        Some(Node {
            start,
            end: self.at,
            kind,
        })
    }

    /// Whether another element follows, past its comma; false past the `close` that ends them.
    fn next_element(&mut self, close: u8) -> Option<bool> {
        self.blank();
        if self.byte()? == b',' {
            self.at += 1;
            self.blank();
        }
        if self.byte()? == close {
            self.at += 1;
            return Some(false);
        }
        Some(true)
    }

    /// The string at `at`, decoded.
    fn string(&mut self) -> Option<String> {
        let start = self.at;
        if self.byte()? != b'"' {
            return None;
        }
        self.at += 1;
        loop {
            match self.byte()? {
                b'\\' => self.at += 2,
                b'"' => break,
                _ => self.at += 1,
            }
        }
        self.at += 1;
        serde_json::from_str(&self.text[start..self.at]).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PATH: &str = "~/.claude/settings.json";

    fn added(text: &str, rule: &str) -> String {
        add(PATH, Some(text), rule).unwrap().unwrap().0
    }

    /// Without `rule`, as if Chauffeur had written it into a list it found holding others.
    fn removed(text: &str, rule: &str) -> String {
        remove(PATH, text, rule, &format!(", {}", quoted(rule)))
            .unwrap()
            .unwrap()
    }

    /// Added to `text`, then taken back.
    fn round_trip(text: &str, rule: &str) -> String {
        let (after, inserted) = add(PATH, Some(text), rule).unwrap().unwrap();
        remove(PATH, &after, rule, &inserted).unwrap().unwrap()
    }

    #[test]
    fn a_rule_goes_at_the_end_of_the_list_and_every_other_byte_stays() {
        let before = "{\n    \"model\": \"opus\",\n    \"permissions\": {\n        \"allow\": [\n            \"Bash(ls:*)\",\n            \"Read(~/é/**)\"\n        ],\n        \"deny\": []\n    },\n    \"env\": {\"A\": \"1\"}\n}";
        let after = added(before, "Bash(npm test:*)");
        assert_eq!(
            after,
            "{\n    \"model\": \"opus\",\n    \"permissions\": {\n        \"allow\": [\n            \"Bash(ls:*)\",\n            \"Read(~/é/**)\",\n            \"Bash(npm test:*)\"\n        ],\n        \"deny\": []\n    },\n    \"env\": {\"A\": \"1\"}\n}"
        );
        assert_eq!(round_trip(before, "Bash(npm test:*)"), before);
        let _ = after;
    }

    #[test]
    fn a_missing_list_or_object_is_made_as_the_file_lays_out_its_own() {
        assert_eq!(
            added("{\n  \"model\": \"opus\"\n}\n", "WebSearch"),
            "{\n  \"model\": \"opus\",\n  \"permissions\": {\n    \"allow\": [\n      \"WebSearch\"\n    ]\n  }\n}\n"
        );
        assert_eq!(
            added(
                "{\n\t\"permissions\": {\n\t\t\"deny\": []\n\t}\n}",
                "WebSearch"
            ),
            "{\n\t\"permissions\": {\n\t\t\"deny\": [],\n\t\t\"allow\": [\n\t\t\t\"WebSearch\"\n\t\t]\n\t}\n}"
        );
        assert_eq!(
            added("{\"permissions\":{\"allow\":[]}}", "WebSearch"),
            "{\"permissions\":{\"allow\":[\"WebSearch\"]}}"
        );
        for empty in ["[ \t]", "[\r\n    ]", "[]"] {
            let text = format!("{{\"permissions\": {{\"allow\": {empty}}}}}");
            assert_eq!(
                round_trip(&text, "WebSearch"),
                text,
                "the user's blanks stay"
            );
        }
        assert_eq!(
            added(
                "{\"a\": 1, \"permissions\": {\"allow\": [\"Read\"]}}",
                "WebSearch"
            ),
            "{\"a\": 1, \"permissions\": {\"allow\": [\"Read\", \"WebSearch\"]}}"
        );
        assert_eq!(
            added("{\"a\": 1}", "WebSearch"),
            "{\"a\": 1, \"permissions\": {\"allow\": [\"WebSearch\"]}}"
        );
        assert_eq!(
            added("{}\n", "WebSearch"),
            "{\n  \"permissions\": {\n    \"allow\": [\n      \"WebSearch\"\n    ]\n  }\n}\n"
        );
        assert_eq!(
            added("{\r\n  \"a\": 1\r\n}\r\n", "WebSearch"),
            "{\r\n  \"a\": 1,\r\n  \"permissions\": {\r\n    \"allow\": [\r\n      \"WebSearch\"\r\n    ]\r\n  }\r\n}\r\n"
        );
    }

    #[test]
    fn a_copy_the_user_added_stays_and_chauffeurs_goes() {
        let inserted = ", \"WebSearch\"";
        let text = "{\"permissions\": {\"allow\": [\"Read\", \"WebSearch\",\n\"WebSearch\"]}}";
        assert_eq!(
            remove(PATH, text, "WebSearch", inserted).unwrap().unwrap(),
            "{\"permissions\": {\"allow\": [\"Read\",\n\"WebSearch\"]}}"
        );
        let text = "{\"permissions\": {\"allow\": [\"WebSearch\",\n\"WebSearch\"]}}";
        assert!(
            remove(PATH, text, "WebSearch", inserted)
                .unwrap()
                .is_err_and(|why| why.contains("2 times"))
        );
    }

    #[test]
    fn a_rule_the_user_moved_goes_with_one_comma_and_no_blank() {
        let inserted = ", \"WebSearch\"";
        let text = "{\"permissions\": {\"allow\": [\"Read\",\r\n\t\"WebSearch\"]}}";
        assert_eq!(
            remove(PATH, text, "WebSearch", inserted).unwrap().unwrap(),
            "{\"permissions\": {\"allow\": [\"Read\"\r\n\t]}}"
        );
        let text = "{\"permissions\": {\"allow\": [\"WebSearch\" ,\n \"Read\"]}}";
        assert_eq!(
            remove(PATH, text, "WebSearch", inserted).unwrap().unwrap(),
            "{\"permissions\": {\"allow\": [ \n \"Read\"]}}"
        );
    }

    #[test]
    fn what_chauffeur_made_goes_with_its_rule_when_untouched() {
        for text in [
            "{\n  \"model\": \"opus\"\n}\n",
            "{\"a\": 1}",
            "{\"permissions\": {\"deny\": []}}",
            "{\"permissions\": {\"allow\": []}}",
        ] {
            assert_eq!(round_trip(text, "WebSearch"), text);
        }
        let made = add(PATH, None, "WebSearch").unwrap().unwrap().0;
        let back = remove(PATH, &made, "WebSearch", &made).unwrap().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&back).unwrap(),
            serde_json::json!({"permissions": {"allow": []}}),
            "a file it made stays valid JSON"
        );
    }

    #[test]
    fn no_file_gets_one_holding_the_rule_and_a_rule_allowed_already_is_not_added_again() {
        let made = add(PATH, None, "Bash(git status)").unwrap().unwrap().0;
        let value: Value = serde_json::from_str(&made).unwrap();
        assert_eq!(
            value,
            serde_json::json!({"permissions": {"allow": ["Bash(git status)"]}})
        );
        assert_eq!(add(PATH, Some(&made), "Bash(git status)").unwrap(), None);
    }

    #[test]
    fn removing_takes_the_rule_and_its_separator_only() {
        let list = "{\"permissions\": {\"allow\": [\"A\", \"B\", \"C\"]}}";
        assert_eq!(
            removed(list, "A"),
            "{\"permissions\": {\"allow\": [ \"B\", \"C\"]}}",
            "a first rule goes with its comma, the blank after it staying"
        );
        assert_eq!(
            removed(list, "B"),
            "{\"permissions\": {\"allow\": [\"A\", \"C\"]}}"
        );
        assert_eq!(
            removed(list, "C"),
            "{\"permissions\": {\"allow\": [\"A\", \"B\"]}}"
        );
        assert_eq!(
            removed("{\"permissions\": {\"allow\": [\n  \"A\"\n]}}", "A"),
            "{\"permissions\": {\"allow\": [\n  \n]}}"
        );
        assert!(
            remove(
                PATH,
                "{\"permissions\": {\"allow\": [\"B\\u0061sh\"]}}",
                "Bash",
                ""
            )
            .unwrap()
            .is_err(),
            "a rule the user wrote otherwise is theirs"
        );
        assert_eq!(
            removed("{\"permissions\": {\"allow\": [\"A\", \"B\", \"A\"]}}", "A"),
            "{\"permissions\": {\"allow\": [\"A\", \"B\"]}}",
            "a copy the user had stays"
        );
        assert!(remove(PATH, list, "D", "").unwrap().is_err());
        let mine = added(
            "{\"allow\": 0, \"permissions\": {\"allow\": [\"Read\"]}}",
            "WebSearch",
        )
        .replace("]}}", ",\r\n\t\"Write\"]}}");
        assert_eq!(
            removed(&mine, "WebSearch"),
            "{\"allow\": 0, \"permissions\": {\"allow\": [\"Read\",\r\n\t\"Write\"]}}",
            "what the user typed after it stays"
        );
        assert!(remove(PATH, "{}", "A", "").unwrap().is_err());
    }

    #[test]
    fn a_file_claude_code_would_not_read_as_meant_is_refused() {
        for text in [
            "{\"permissions\": {\"allow\": [\"A\",]}}",
            "// a comment\n{}",
            "[]",
            "{\"permissions\": []}",
            "{\"permissions\": {\"allow\": \"A\"}}",
            "{\"permissions\": {\"allow\": []}, \"permissions\": {}}",
            "{\"permissions\": {\"allow\": [], \"allow\": [\"A\"]}}",
            "{\"permissions\": {\"allow\": []}, \"permissions\": {\"allow\": [\"B\"]}}",
        ] {
            assert!(
                matches!(add(PATH, Some(text), "B"), Err(Error::Conflict(_))),
                "{text}"
            );
        }
        assert!(matches!(
            remove(PATH, "{\"permissions\": {\"allow\": \"A\"}}", "A", ""),
            Err(Error::Conflict(_))
        ));
    }

    #[test]
    fn only_a_tool_with_what_it_applies_to_reads_as_a_rule() {
        for rule in [
            "Bash(npm test:*)",
            "WebSearch",
            "mcp__chauffeur__delegate",
            "Read(~/.zshrc)",
        ] {
            assert!(valid(rule), "{rule}");
        }
        for rule in [
            "",
            "npm test",
            "Bash(",
            "Bash()",
            "(x)",
            "Bash(a)\n",
            "1Tool",
        ] {
            assert!(!valid(rule), "{rule}");
        }
    }
}
