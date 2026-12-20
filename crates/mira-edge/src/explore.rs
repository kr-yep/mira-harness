//! CPU-only policy search. Candidate execution and evidence labels stay in the
//! qualification host. This process sees observations, not the test answers.
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, Read};

#[derive(Deserialize)]
struct Trial {
    action: String,
    coverage: Vec<Vec<bool>>,
    bytes: u64,
    ms: f64,
    faithful: bool,
}
const CHOICES: [&str; 4] = ["parallel", "blocks", "focused", "serial"];
const CONTEXT_CHOICES: [&str; 2] = ["focused", "numbered"];

fn decide(rows: &[Trial], choices: &[&str]) -> Value {
    if let Some(action) = choices
        .iter()
        .find(|a| !rows.iter().any(|r| r.action == **a))
    {
        return json!({"next":action});
    }
    let baseline = rows.iter().find(|r| r.action == choices[0]).unwrap();
    let valid = |r: &&Trial| {
        r.faithful
            && r.coverage.len() == baseline.coverage.len()
            && r.coverage
                .iter()
                .zip(&baseline.coverage)
                .all(|(curr, old)| {
                    curr.len() == old.len() && curr.iter().zip(old).all(|(a, b)| !*b || *a)
                })
    };
    let best = rows
        .iter()
        .filter(|r| choices.contains(&r.action.as_str()))
        .filter(valid)
        .min_by(|a, b| a.bytes.cmp(&b.bytes).then_with(|| a.ms.total_cmp(&b.ms)));
    match best {
        Some(w) if baseline.faithful && w.bytes < baseline.bytes => {
            json!({"winner":w.action,"bytesSaved":baseline.bytes-w.bytes})
        }
        _ => json!({"winner":choices[0],"bytesSaved":0}),
    }
}
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Search {
        Extraction(Vec<Trial>),
        Context { context: Vec<Trial> },
    }
    let search: Search =
        serde_json::from_reader(io::stdin().lock().take(crate::MAX_INPUT_BYTES as u64))?;
    let result = match search {
        Search::Extraction(rows) => decide(&rows, &CHOICES),
        Search::Context { context } => decide(&context, &CONTEXT_CHOICES),
    };
    println!("{result}");
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn missing_evidence_disqualifies_shorter_plan() {
        let mut rows: Vec<_> = CHOICES
            .iter()
            .enumerate()
            .map(|(i, a)| Trial {
                action: a.to_string(),
                coverage: vec![vec![true, i != 2]],
                faithful: true,
                bytes: [100, 80, 25, 100][i],
                ms: 1.,
            })
            .collect();
        assert_eq!(decide(&rows[..1], &CHOICES)["next"], "blocks");
        assert_eq!(decide(&rows, &CHOICES)["winner"], "blocks");
        rows[1].faithful = false;
        assert_eq!(decide(&rows, &CHOICES)["winner"], "parallel");
    }

    #[test]
    fn context_search_preserves_focused_when_a_shorter_candidate_loses_evidence() {
        let mut rows = [
            Trial {
                action: "focused".into(),
                coverage: vec![vec![true]],
                bytes: 100,
                ms: 1.,
                faithful: true,
            },
            Trial {
                action: "numbered".into(),
                coverage: vec![vec![true]],
                bytes: 70,
                ms: 1.,
                faithful: true,
            },
        ];
        assert_eq!(decide(&rows[..1], &CONTEXT_CHOICES)["next"], "numbered");
        assert_eq!(decide(&rows, &CONTEXT_CHOICES)["winner"], "numbered");
        rows[1].faithful = false;
        assert_eq!(decide(&rows, &CONTEXT_CHOICES)["winner"], "focused");
    }
}
