//! Dream's observe -> one legal action -> checked receipt loop. No model IO here.
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, Read};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Observation {
    legal_actions: Vec<String>,
    nodes: Vec<Receipt>,
    busy: bool,
    pending: bool,
    limit: usize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    action: String,
    load_ms: u64,
    wall_ms: u64,
    numeric: usize,
    fields: usize,
    requests: usize,
}

fn decide(o: &Observation) -> Value {
    if o.pending {
        return json!({"stop":true,"reason":"pending-receipt"});
    }
    let measured = |a: &str| o.nodes.iter().any(|n| n.action == a);
    let qualified = |n: &&Receipt| {
        n.numeric == n.fields
            && n.fields > 0
            && n.requests >= 3
            && n.wall_ms > 0
            && o.legal_actions.contains(&n.action)
    };
    let best = o.nodes.iter().filter(qualified).min_by_key(|n| n.wall_ms);
    // Compare steady-state batches on common fixtures. A single cold load is too noisy
    // to choose a kernel, but establishes the cost of discarding an idle lease.
    let winner = best.map(|n| {
        json!({"action":n.action,"batchMs":n.wall_ms,
        "idleMs":n.load_ms.clamp(30_000,180_000)})
    });
    let next = o.legal_actions.iter().find(|a| !measured(a));
    let reason = if o.nodes.len() >= o.limit {
        "budget"
    } else if next.is_none() {
        "complete"
    } else if o.busy {
        "busy"
    } else {
        return json!({"actions":[next],"winner":winner});
    };
    json!({"stop":true,"reason":reason,"winner":winner})
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let o: Observation =
        serde_json::from_reader(io::stdin().lock().take(crate::MAX_INPUT_BYTES as u64))?;
    println!("{}", decide(&o));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_legal_actions_only() {
        let mut o = Observation {
            legal_actions: vec!["plain".into(), "mtp".into()],
            nodes: vec![],
            pending: false,
            busy: false,
            limit: 2,
        };
        assert_eq!(decide(&o)["actions"], json!(["plain"]));
        o.pending = true;
        assert_eq!(decide(&o)["reason"], "pending-receipt");
        o.pending = false;
        o.busy = true;
        assert_eq!(decide(&o)["reason"], "busy");
        o.busy = false;
        o.nodes.push(Receipt {
            action: "plain".into(),
            load_ms: 110000,
            wall_ms: 80,
            numeric: 13,
            fields: 13,
            requests: 3,
        });
        assert_eq!(decide(&o)["actions"], json!(["mtp"]));
        o.nodes.push(Receipt {
            action: "mtp".into(),
            load_ms: 100000,
            wall_ms: 10,
            numeric: 12,
            fields: 13,
            requests: 3,
        });
        assert_eq!(decide(&o)["winner"]["action"], "plain");
        o.nodes[1].numeric = 13;
        assert_eq!(decide(&o)["winner"]["action"], "mtp");
    }
}
