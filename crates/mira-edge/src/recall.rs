use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    io::{self, Read},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Turn {
    revision: u32,
    request_id: String,
    source: Option<String>,
    message: String,
    outcome: Option<Outcome>,
    recent: bool,
}
#[derive(Deserialize)]
struct Outcome {
    state: String,
}
#[derive(Deserialize)]
struct Input {
    question: String,
    #[serde(default)]
    turns: Vec<Turn>,
    #[serde(default)]
    project: Vec<String>,
    #[serde(default)]
    knowledge: Vec<String>,
}
#[derive(Serialize)]
struct Quote {
    source: String,
    text: String,
    score: usize,
    order: usize,
}
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Recall {
    decisions: Vec<Quote>,
    state: Vec<Quote>,
    knowledge: Vec<Quote>,
    history: Vec<Quote>,
    omitted: usize,
}

const DECISIONS: &[&str] = &[
    "更正",
    "改成",
    "改為",
    "改用",
    "決定",
    "保留",
    "沿用",
    "必須",
    "務必",
    "只能",
    "限用",
    "不可",
    "不要",
    "禁止",
    "不准",
    "不用",
    "仍要",
    "不可以",
    "以後",
    "不得",
    "才可以",
    "must ",
    "keep ",
    "only ",
    "never ",
    "do not ",
    "instead",
    "correction",
    "required",
];
const CONTINUATIONS: &[&str] = &[
    "接著",
    "接下來",
    "繼續",
    "接續",
    "前面",
    "剛才",
    "剛剛",
    "上一",
    "改成",
    "更正",
    "原本",
    "continue",
    "previous",
    "as before",
    "instead",
];

fn han(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x9fff | 0x20000..=0x323af)
}

// Word matches for English/path components and consecutive Han pairs for Chinese.
fn terms(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut previous = None;
    let mut word = String::new();
    for c in text.chars().chain(std::iter::once(' ')) {
        if han(c) {
            if let Some(p) = previous {
                out.insert([p, c].iter().collect());
            }
            previous = Some(c);
        } else {
            previous = None;
        }
        if c.is_ascii_alphanumeric() || c == '_' {
            word.push(c.to_ascii_lowercase());
        } else {
            if word.len() >= 2
                && !matches!(
                    word.as_str(),
                    "the" | "and" | "it" | "for" | "with" | "to" | "in" | "an"
                )
            {
                out.insert(std::mem::take(&mut word));
            }
            word.clear();
        }
    }
    out
}

fn contains_any(text: &str, needles: &[&str]) -> bool {
    let lower = text.to_ascii_lowercase();
    needles.iter().any(|needle| lower.contains(needle))
}

fn add(
    quotes: &mut Vec<Quote>,
    source: &str,
    text: &str,
    order: usize,
    score: usize,
    omitted: &mut usize,
) {
    // Preserve exact excerpts. Oversized entries remain available from the source.
    if text.len() > 1800 {
        *omitted += 1;
        return;
    }
    quotes.push(Quote {
        source: source.into(),
        text: text.into(),
        score,
        order,
    });
}

fn recall(i: Input) -> Recall {
    let mut out = Recall::default();
    let question = terms(&i.question);
    let overlap = |text: &str| terms(text).intersection(&question).count();
    let continuing = contains_any(&i.question, CONTINUATIONS);
    for (order, turn) in i.turns.iter().enumerate() {
        let source = turn
            .source
            .clone()
            .unwrap_or_else(|| format!("revision:{}:request:{}", turn.revision, turn.request_id));
        let recent = continuing && turn.recent;
        let mut relevant = 0;
        // Newlines and full Chinese sentence terminators keep the quotes small while preserving text.
        for (index, span) in turn
            .message
            .split_inclusive(['\n', '。', '！', '？', '；'])
            .enumerate()
        {
            let text = span.trim();
            if text.is_empty() {
                continue;
            }
            let score = overlap(text);
            relevant = relevant.max(score);
            let anchor = format!("{source}#span-{}", index + 1);
            if contains_any(text, DECISIONS) {
                add(
                    &mut out.decisions,
                    &anchor,
                    text,
                    order,
                    score,
                    &mut out.omitted,
                );
            } else if score > 0 || recent {
                add(
                    &mut out.history,
                    &anchor,
                    text,
                    order,
                    score,
                    &mut out.omitted,
                );
            }
        }
        if let Some(m) = &turn.outcome {
            // A receipt describes delivery only. The model's reply never enters decision recall.
            if (recent || relevant > 0)
                && matches!(m.state.as_str(), "answered" | "blocked" | "interrupted")
            {
                add(
                    &mut out.state,
                    &source,
                    &m.state,
                    order,
                    relevant,
                    &mut out.omitted,
                );
            }
        }
    }
    for (layer, items, result) in [
        ("project", i.project, &mut out.state),
        ("knowledge", i.knowledge, &mut out.knowledge),
    ] {
        for (index, item) in items.iter().enumerate() {
            for (line, text) in item.lines().enumerate() {
                let text = text.trim();
                let score = overlap(text);
                let recent_receipt =
                    continuing && index + 2 >= items.len() && text.starts_with("{\"requestId\":");
                if score > 0 || recent_receipt {
                    add(
                        result,
                        &format!("{layer}:{}#line-{}", index + 1, line + 1),
                        text,
                        index,
                        score,
                        &mut out.omitted,
                    );
                }
            }
        }
    }
    for entries in [
        &mut out.decisions,
        &mut out.state,
        &mut out.knowledge,
        &mut out.history,
    ] {
        entries.sort_by_key(|q| std::cmp::Reverse((q.score, q.order)));
        out.omitted += entries.len().saturating_sub(32);
        entries.truncate(32);
    }
    out
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let input = serde_json::from_reader(io::stdin().take(crate::MAX_INPUT_BYTES as u64))?;
    println!("{}", serde_json::to_string(&recall(input))?);
    Ok(())
}
