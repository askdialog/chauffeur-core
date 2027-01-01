//! The words a dictation is listened to with: those of the trade, which the model hears as everyday
//! ones, and the names of the user's repos. The model leans towards them and nothing more: leaned
//! harder, it writes them in silences (docs/adr/dictation-on-this-computer.md).

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;

/// Those the model does better with. It writes "workspace", "token" or "review" well on its own.
const TRADE: [&str; 30] = [
    "PR",
    "PRs",
    "pull request",
    "CI",
    "commit",
    "commits",
    "merge",
    "rebase",
    "squash",
    "staging",
    "worktree",
    "backend",
    "frontend",
    "endpoint",
    "payload",
    "webhook",
    "hotfix",
    "build",
    "linter",
    "prompt",
    "feature",
    "feature flag",
    "README",
    "JSON",
    "TypeScript",
    "Postgres",
    "GitHub",
    "GitLab",
    "Linear",
    "Slack",
];
/// How many names are taken, and how long: a list of 62 words was tried, and wrote nothing that was
/// not said.
const MOST_NAMES: usize = 30;
const LONGEST_NAME: usize = 40;

/// The list as the program takes it, `names` by order of preference: a word per line, in the pieces
/// the model writes with. `tokens` is the model's own file of them.
pub fn favoured(tokens: &str, names: &[String]) -> String {
    let vocabulary = vocabulary(tokens);
    let names = names
        .iter()
        .filter(|name| name.len() <= LONGEST_NAME)
        .filter_map(|name| split(&vocabulary, name))
        .take(MOST_NAMES);
    let trade = TRADE.iter().filter_map(|word| split(&vocabulary, word));
    let mut lines: Vec<String> = Vec::new();
    for line in trade.chain(names) {
        if !lines.contains(&line) {
            lines.push(line);
        }
    }
    lines.iter().map(|line| format!("{line}\n")).collect()
}

/// `text` with "la CI" where it has "la scie", as the model still hears it one time out of three:
/// nobody speaks to an agent of a saw.
pub fn mended(text: &str) -> Cow<'_, str> {
    static SAW: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b([Ll]a) scie\b").expect("a valid pattern"));
    SAW.replace_all(text, "$1 CI")
}

/// Each piece the model writes with, and its number.
fn vocabulary(tokens: &str) -> HashMap<&str, u32> {
    let pieces = tokens.lines().filter_map(|line| {
        let (piece, number) = line.rsplit_once(' ')?;
        Some((piece, number.parse().ok()?))
    });
    pieces.collect()
}

/// `text` in the pieces the model itself would write it with: from its letters, two neighbours that
/// make a piece are joined, the lowest number first. None when a part of it is no piece at all.
fn split(vocabulary: &HashMap<&str, u32>, text: &str) -> Option<String> {
    let mut pieces = Vec::new();
    for word in text.split_whitespace() {
        // A word starts with the mark of the space before it.
        let mut parts: Vec<String> = format!("\u{2581}{word}")
            .chars()
            .map(String::from)
            .collect();
        let joined = |parts: &[String], at: usize| -> Option<(u32, usize)> {
            let number = vocabulary.get(parts[at..at + 2].concat().as_str())?;
            Some((*number, at))
        };
        while let Some((_, at)) = (1..parts.len())
            .filter_map(|next| joined(&parts, next - 1))
            .min()
        {
            let next = parts.remove(at + 1);
            parts[at].push_str(&next);
        }
        if parts
            .iter()
            .any(|part| !vocabulary.contains_key(part.as_str()))
        {
            return None;
        }
        pieces.append(&mut parts);
    }
    Some(pieces.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The pieces of the model's own file that are in the words below, with their numbers there.
    const TOKENS: &str = "er 277\net 291\nor 294\nat 296\n▁c 298\nit 301\nre 306\n▁f 309\nch 310\n\
        ur 344\nag 370\nla 403\n▁H 425\nne 432\n▁G 497\ntu 554\nau 620\n▁ch 627\nff 651\nha 712\n\
        ore 916\nco 923\nzn 1176\n▁fl 1592\nure 1630\nner 1742\n▁He 1876\nfe 1958\n▁Het 2082\n\
        ▁fe 2425\ncha 2490\nub 2543\nea 3001\nlag 3219\natu 4215\natur 4707\nture 5459\nuf 6213\n\
        fl 6276\n▁cha 6693\n▁ 7863\ne 7864\na 7865\ni 7866\nn 7867\nt 7868\no 7869\nr 7871\nl 7872\n\
        u 7873\nc 7880\ng 7881\nh 7882\nb 7886\nz 7888\nf 7894\n- 7918\nH 7964\nG 7990\n";

    fn letters() -> String {
        let letters = ('a'..='z').chain(['\u{2581}', '-']).enumerate();
        letters
            .map(|(number, letter)| format!("{letter} {number}\n"))
            .collect()
    }

    fn names(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn a_word_is_split_as_the_model_s_own_tokenizer_splits_it() {
        let vocabulary = vocabulary(TOKENS);
        for (word, pieces) in [
            ("Hetzner", "▁Het zn er"),
            ("GitHub", "▁G it H ub"),
            ("feature flag", "▁fe at ure ▁fl ag"),
            ("chauffeur-core", "▁ch au ff e ur - c ore"),
        ] {
            assert_eq!(split(&vocabulary, word).as_deref(), Some(pieces));
        }
    }

    #[test]
    fn la_ci_is_not_written_as_a_saw_and_every_other_saw_stays() {
        for (heard, written) in [
            (
                "Attends que la scie soit verte.",
                "Attends que la CI soit verte.",
            ),
            (
                "La scie est rouge, relance la scie.",
                "La CI est rouge, relance la CI.",
            ),
        ] {
            assert_eq!(mended(heard), written);
        }
        let others = "Une scie, la scierie, la science, les scies et Paola scie.";
        assert_eq!(mended(others), others);
    }

    #[test]
    fn a_name_the_model_has_no_letters_for_is_left_out() {
        let list = favoured(&letters(), &names(&["shop_front", "shop-front"]));
        assert!(list.ends_with("▁ s h o p - f r o n t\n"), "{list}");
        assert!(!list.contains('_'), "{list}");
    }

    #[test]
    fn the_names_are_bounded_and_none_is_there_twice() {
        let bounds = [&"a".repeat(LONGEST_NAME), &"b".repeat(LONGEST_NAME + 1)];
        let list = favoured(&letters(), &names(&[bounds[0], bounds[1], "merge"]));
        assert_eq!(list.matches("▁ m e r g e\n").count(), 1, "{list}");
        assert!(list.contains(&"a ".repeat(LONGEST_NAME - 1)), "{list}");
        assert!(!list.contains("b b"), "{list}");
        let alone = favoured(&letters(), &[]).lines().count();
        let many: Vec<String> = ('a'..='z')
            .flat_map(|one| ('a'..='z').map(move |two| format!("{one}-{two}")))
            .collect();
        let most = favoured(&letters(), &many).lines().count();
        assert_eq!(most, alone + MOST_NAMES);
    }
}
