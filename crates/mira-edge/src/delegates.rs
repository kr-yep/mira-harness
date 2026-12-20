use crate::MAX_INPUT_BYTES;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Read};

#[derive(Deserialize)]
struct Node {
    id: String,
    #[serde(default)]
    deps: Vec<String>,
    candidates: Vec<Candidate>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    agent: String,
    model: String,
    headroom: f64,
    reset_ms: Option<u64>,
    score: Option<f64>,
    preserves_success: Option<bool>,
    tokens: Option<f64>,
    wall_ms: Option<f64>,
}

#[derive(Deserialize)]
struct Input {
    nodes: Vec<Node>,
    states: BTreeMap<String, String>,
}

#[derive(Debug, Serialize)]
struct Ready<'a> {
    id: &'a str,
    agent: &'a str,
    model: &'a str,
}

fn priority(c: &Candidate) -> f64 {
    // In the conservation band, keep workers whose tight window resets soon competitive.
    // Outside the band, prioritize measured task-specific performance.
    let reserve = (c.headroom / 20.).min(1.);
    let reset = c
        .reset_ms
        .map(|ms| 1. / (1. + ms as f64 / 3_600_000.))
        .unwrap_or(0.);
    c.score.unwrap_or(0.) * reserve + reserve + (1. - reserve) * reset
}

fn compare(a: &Candidate, b: &Candidate) -> Ordering {
    let quality = |c: &Candidate| match c.preserves_success {
        Some(true) => 2,
        None => 1,
        Some(false) => 0,
    };
    let scarce_tokens = |c: &Candidate| {
        let stress = (1. - c.headroom / 20.).clamp(0., 1.);
        let hours = c.reset_ms.map_or(24., |ms| ms as f64 / 3_600_000.);
        c.tokens.unwrap_or(f64::INFINITY) * (1. + stress * hours.min(24.) / 8.)
    };
    quality(a).cmp(&quality(b))
        .then_with(|| scarce_tokens(b).total_cmp(&scarce_tokens(a)))
        .then_with(|| b.wall_ms.unwrap_or(f64::INFINITY).total_cmp(&a.wall_ms.unwrap_or(f64::INFINITY)))
        .then_with(|| priority(a).total_cmp(&priority(b)))
        .then_with(|| a.headroom.total_cmp(&b.headroom))
        .then_with(|| b.agent.cmp(&a.agent))
        .then_with(|| b.model.cmp(&a.model))
}

fn decide(input: &Input) -> Result<Vec<Ready<'_>>, &'static str> {
    let ids: BTreeSet<_> = input.nodes.iter().map(|node| node.id.as_str()).collect();
    if ids.len() != input.nodes.len()
        || input
            .nodes
            .iter()
            .flat_map(|node| &node.deps)
            .any(|dep| !ids.contains(dep.as_str()))
    {
        return Err("invalid workflow dependencies");
    }
    let mut visited = BTreeSet::new();
    while visited.len() < ids.len() {
        let next: Vec<_> = input
            .nodes
            .iter()
            .filter(|node| {
                !visited.contains(node.id.as_str())
                    && node.deps.iter().all(|dep| visited.contains(dep.as_str()))
            })
            .map(|node| node.id.as_str())
            .collect();
        if next.is_empty() {
            return Err("cyclic workflow dependencies");
        }
        visited.extend(next);
    }

    if input.states.values().any(|state| state != "completed") {
        return Ok(vec![]);
    }

    let mut ready: Vec<_> = input
        .nodes
        .iter()
        .filter(|node| {
            !input.states.contains_key(&node.id)
                && node.deps.iter().all(|dep| input.states.contains_key(dep))
        })
        .collect();
    // Shorter candidate lists go first so flexible work cannot displace a pinned route.
    ready.sort_by_key(|node| node.candidates.len());
    let mut active = BTreeSet::new();
    let mut frontier = Vec::new();
    for node in ready {
        let candidate = node
            .candidates
            .iter()
            .filter(|c| c.headroom > 0. && !active.contains(c.agent.as_str()))
            .max_by(|a, b| compare(a, b));
        if let Some(c) = candidate {
            active.insert(c.agent.as_str());
            frontier.push(Ready {
                id: &node.id,
                agent: &c.agent,
                model: &c.model,
            });
        }
    }
    Ok(frontier)
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let input: Input = serde_json::from_reader(io::stdin().lock().take(MAX_INPUT_BYTES as u64))?;
    match decide(&input) {
        Ok(frontier) => println!("{}", serde_json::json!({"frontier": frontier})),
        Err(issue) => println!("{}", serde_json::json!({"issue": issue})),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserves_explicit_provider_for_ready_dependency() {
        let mut input: Input = serde_json::from_value(serde_json::json!({
            "nodes": [
                {"id":"open", "candidates":[
                    {"agent":"openai","model":"g","headroom":81,"score":1},
                    {"agent":"claude","model":"c","headroom":65}
                ]},
                {"id":"pinned","candidates":[{"agent":"openai","model":"g","headroom":81}]},
                {"id":"merge","deps":["open","pinned"],"candidates":[{"agent":"gemini","model":"a","headroom":85}]}
            ],
            "states":{}
        })).unwrap();
        let first = decide(&input).unwrap();
        assert_eq!(
            first.iter().map(|x| (x.id, x.agent)).collect::<Vec<_>>(),
            vec![("pinned", "openai"), ("open", "claude")]
        );
        input.states.insert("open".into(), "unconfirmed".into());
        assert!(decide(&input).unwrap().is_empty());
        input.states.insert("open".into(), "completed".into());
        input.states.insert("pinned".into(), "completed".into());
        assert_eq!(decide(&input).unwrap()[0].id, "merge");
    }

    #[test]
    fn favors_near_reset_when_headroom_is_similarly_low() {
        let slow = Candidate {
            agent: "claude".into(),
            model: "c".into(),
            headroom: 10.,
            reset_ms: Some(172_800_000),
            score: None,
            preserves_success: None,
            tokens: None,
            wall_ms: None,
        };
        let soon = Candidate {
            reset_ms: Some(60_000),
            ..slow.clone()
        };
        assert!(priority(&soon) > priority(&slow));
    }

    #[test]
    fn treats_tokens_from_a_tight_slow_reset_window_as_scarcer() {
        let input: Input = serde_json::from_value(serde_json::json!({
            "nodes": [{"id":"repair","candidates":[
                {"agent":"claude","model":"c","headroom":4,"resetMs":86400000,"preservesSuccess":true,"tokens":1000,"wallMs":500},
                {"agent":"openai","model":"g","headroom":60,"resetMs":60000,"preservesSuccess":true,"tokens":1400,"wallMs":600}
            ]}],
            "states":{}
        })).unwrap();
        assert_eq!(decide(&input).unwrap()[0].agent, "openai");
    }
}
