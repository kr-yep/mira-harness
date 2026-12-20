//! Compare review policies on the same work, never on reviewer self-scores.
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{self, Read};

pub fn choose(
    history: &[Value],
    case: Option<&str>,
    class: &str,
    policy: &Value,
    dream: bool,
) -> Value {
    let mut review = paired(history, case, class, policy, dream, false);
    review["design"] = paired(history, case, class, policy, dream, true);
    review
}

fn paired(
    history: &[Value],
    case: Option<&str>,
    class: &str,
    policy: &Value,
    dream: bool,
    design: bool,
) -> Value {
    let (key, base, trial) = if design {
        ("designMode", "plain", "methods")
    } else {
        ("reviewMode", "full", "compact")
    };
    let mut pairs = BTreeMap::new();
    let mut seen = BTreeMap::new();
    let mut rejected = false;
    for row in history {
        if row["class"] != class
            || row["center"]["bucket"] != policy["bucket"]
            || row["center"]["worker"] != policy["worker"]
            || row["center"]["models"] != policy["models"]
        {
            continue;
        }
        let (Some(id), Some(arm)) = (row["caseId"].as_str(), row["boundary"][key].as_str()) else {
            continue;
        };
        if arm != base && arm != trial {
            continue;
        }
        let index = usize::from(arm == trial);
        seen.entry(id).or_insert([false; 2])[index] = true;
        if row["status"] == "answered" && row["quality"].is_null() {
            continue;
        }
        if index == 1 && design && row["status"] != "answered" && method_unobserved(row) {
            // This attempt counts as exploration exposure but says nothing about the solver.
            continue;
        }
        if index == 1
            && (row["status"] != "answered"
                || row["quality"] != 100
                || row["requirements"].as_u64().is_some_and(|q| q < 100)
                || row["coverage"].as_u64().is_some_and(|q| q < 100))
        {
            rejected = true;
        }
        pairs.entry(id).or_insert([None, None])[index] = Some(row);
    }
    let mut count = 0;
    let (mut full, mut compact) = (0u128, 0u128);
    let mut total = (0u128, 0u128);
    let explore = match case.and_then(|id| seen.get(id)) {
        Some([true, false]) => true,
        Some([false, true]) => false,
        _ => seen.values().filter(|p| p[1]).count() <= seen.values().filter(|p| p[0]).count(),
    };
    let perfect = |r: &Value| {
        r["status"] == "answered"
            && r["quality"] == 100
            && r["requirements"] == 100
            && r["coverage"] == 100
    };
    for [a, b] in pairs.values() {
        let (Some(a), Some(b)) = (a, b) else { continue };
        // A valid delivery after a cloud takeover is not evidence of local implementation quality.
        if design && !method_win(b) {
            continue;
        }
        if !perfect(a) || !perfect(b) {
            continue;
        }
        if let (Some(x), Some(y)) = (
            a["subscriptionFresh"].as_u64(),
            b["subscriptionFresh"].as_u64(),
        ) {
            let (base, treatment) = if design {
                (x, y)
            } else {
                let Some(costs) = review_cost(a, b, (x, y)) else {
                    continue;
                };
                costs
            };
            if b["interventions"].as_u64().unwrap_or(0) > a["interventions"].as_u64().unwrap_or(0) {
                rejected = true;
            }
            count += 1;
            full += base as u128;
            compact += treatment as u128;
            total.0 += x as u128;
            total.1 += y as u128;
        }
    }
    let promote = count >= 2 && compact < full && total.1 <= total.0;
    let arm = if !rejected && (if dream { explore } else { promote }) {
        trial
    } else {
        base
    };
    json!({"mode":arm,"pairs":count,"rejected":rejected,"dream":dream})
}

fn review_cost(a: &Value, b: &Value, legacy: (u64, u64)) -> Option<(u64, u64)> {
    let base = &a["boundary"];
    let trial = &b["boundary"];
    if base["reviewRounds"].is_null() && trial["reviewRounds"].is_null() {
        return Some(legacy);
    }
    let confirmed = |rounds: &Value| rounds.as_array().is_some_and(|items| !items.is_empty());
    if base["reviewOutcome"] != "match"
        || trial["reviewOutcome"] != "match"
        || !confirmed(&base["reviewRounds"])
        || !confirmed(&trial["reviewRounds"])
    {
        return None;
    }
    Some((
        base["verifyFresh"].as_u64()?,
        trial["verifyFresh"].as_u64()?,
    ))
}

fn method_unobserved(row: &Value) -> bool {
    let boundary = &row["boundary"];
    let method_seen = boundary["methods"]
        .as_array()
        .is_some_and(|methods| !methods.is_empty());
    !method_seen
        && (boundary["failure"] == "implementation-format"
            || boundary["issues"].as_array().is_some_and(|issues| {
                issues.iter().any(|issue| {
                    matches!(
                        issue["cause"].as_str(),
                        Some(
                            "format"
                                | "planning"
                                | "missing"
                                | "conflict"
                                | "evidence"
                                | "unconfirmed"
                                | "interrupted"
                        )
                    ) && issue["stage"] != "methods"
                })
            }))
}

fn method_win(row: &Value) -> bool {
    let boundary = &row["boundary"];
    !boundary["failure"].is_string()
        && boundary["takeovers"].as_u64().unwrap_or(0) == 0
        && boundary["methods"].as_array().is_some_and(|methods| {
            !methods.is_empty()
                && methods
                    .iter()
                    .all(|method| method["diagnosis"] == "verified")
        })
        && boundary["issues"].as_array().is_none_or(|issues| {
            !issues
                .iter()
                .any(|issue| issue["stage"] == "methods" || issue["cause"] == "planning")
        })
}

// The second reader can locate evidence or flag disagreements, never approve delivery.
// Keep full source material for the first independent review.
fn audit(input: &Value) -> Option<Value> {
    let draft = input["candidate"].as_array()?;
    let other = input["answer"].as_array()?;
    let refs = input["citations"].as_array()?;
    let docs = input["documents"].as_u64()?;
    if draft.len() != other.len() || refs.len() != draft.len() {
        return None;
    }
    let mut disputed = vec![];
    let mut missing = vec![];
    for (i, (a, b)) in draft.iter().zip(other).enumerate() {
        let ids = refs[i].as_array()?;
        if !ids
            .iter()
            .all(|id| id.as_u64().is_some_and(|n| (1..=docs).contains(&n)))
        {
            return None;
        }
        if a != b {
            disputed.push(i + 1);
        }
        if ids.is_empty() {
            missing.push(i + 1);
        }
    }
    let question = input["question"].as_str()?;
    let checks = crate::verification::arithmetic(question, draft);
    // Only substitute an explicit integer total when the two readings agree on
    // every other field and the independently read total matches exact arithmetic.
    let mut repair = None;
    if let ([field], [check]) = (disputed.as_slice(), checks.as_slice()) {
        if check["field"] == *field
            && check["matches"] == false
            && missing.is_empty()
            && draft.iter().filter(|v| v.is_number()).all(|v| {
                v.as_i64()
                    .is_some_and(|n| n.unsigned_abs() < (1u64 << 53) / (1 + question.len() as u64))
            })
            && other[field - 1].as_i64().is_some_and(|n| {
                Some(n as f64) == check["computed"].as_f64() && n.unsigned_abs() < (1u64 << 53)
            })
        {
            repair = Some(json!([field, other[field - 1]]));
        }
    }
    Some(json!({"disputed":disputed,"missing":missing,"checks":checks,"repair":repair}))
}
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let input: Value = serde_json::from_reader(io::stdin().take(crate::MAX_INPUT_BYTES as u64))?;
    println!("{}", audit(&input).unwrap_or(Value::Null));
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn disagreement_and_uncited_are_not_proof() {
        let mut i = json!({"question":"#3=#1+#2","candidate":[2,3,6],"answer":[2,3,5],"citations":[[1],[2],[]],"documents":2});
        let a = audit(&i).unwrap();
        assert_eq!(a["checks"][0]["computed"], 5.0);
        assert_eq!(a["missing"], json!([3]));
        assert_eq!(a["disputed"], json!([3]));
        assert!(a["repair"].is_null());
        i["citations"][2] = json!([1, 2]);
        assert_eq!(audit(&i).unwrap()["repair"], json!([3, 5]));
        i["citations"][0] = json!([3]);
        assert!(audit(&i).is_none());
    }
    #[test]
    fn unrelated_failure_does_not_retire_solver_but_bad_grade_does() {
        let policy = json!({"worker":"local","bucket":"fields","models":["a","b","c"]});
        let mut row = json!({"class":"general","caseId":"x","center":policy,"status":"blocked",
            "boundary":{"designMode":"methods","issues":[{"stage":"execute-0","cause":"format","actor":"local"},
            {"stage":"deliver","cause":"not-delivered","actor":"workflow"}]}});
        assert_eq!(
            choose(&[row.clone()], Some("x"), "general", &policy, true)["design"]["rejected"],
            false
        );
        row["status"] = json!("answered");
        row["quality"] = json!(95);
        assert_eq!(
            choose(&[row.clone()], Some("x"), "general", &policy, true)["design"]["rejected"],
            true
        );
        row["status"] = json!("blocked");
        row["boundary"]["methods"] = json!([{"diagnosis":"design","state":"solved"}]);
        assert_eq!(
            choose(&[row], Some("x"), "general", &policy, true)["design"]["rejected"],
            true
        );
    }
    #[test]
    fn exact_pairs_required_and_regressions_retire() {
        let choose =
            |h: &[Value], c: &str, p: &Value, dream| super::choose(h, Some("x"), c, p, dream);
        let p = json!({"worker":"local","bucket":"small","models":["a","b","c"]});
        let mut rows = vec![];
        for id in ["x", "y"] {
            for (mode, tokens) in [("full", 100), ("compact", 80)] {
                rows.push(json!({"class":"general","center":p,"boundary":{"reviewMode":mode},"caseId":id,"quality":100,
                "requirements":100,"coverage":100,"subscriptionFresh":tokens,"status":"answered"}));
            }
        }
        assert_eq!(choose(&[], "general", &p, true)["mode"], "compact");
        assert_eq!(choose(&rows[..2], "general", &p, false)["mode"], "full");
        assert_eq!(choose(&rows, "general", &p, false)["mode"], "compact");
        let mut trial = rows[1].clone();
        trial["quality"] = Value::Null;
        assert_eq!(choose(&[trial], "general", &p, true)["mode"], "full");
        let mut methods = rows.clone();
        for (i, r) in methods.iter_mut().enumerate() {
            r["boundary"] = json!({"designMode":if i%2==0 {"plain"}else{"methods"},"methods":[{"diagnosis":"verified"}]});
        }
        assert_eq!(
            choose(&methods, "general", &p, false)["design"]["mode"],
            "methods"
        );
        methods[1]["boundary"]["failure"] = json!("implementation-format");
        assert_eq!(
            choose(&methods, "general", &p, false)["design"]["mode"],
            "plain"
        );
        rows[1]["quality"] = json!(99);
        assert_eq!(choose(&rows, "general", &p, true)["mode"], "full");
    }
    #[test]
    fn metered_review_needs_external_confirmation_and_no_total_regression() {
        let p = json!({"worker":"local","bucket":"small","models":["a","b","c"]});
        let mut rows = vec![];
        for id in ["x", "y"] {
            for (mode, tokens) in [("full", 80), ("compact", 50)] {
                rows.push(json!({"class":"general","center":p,"caseId":id,"quality":100,
                    "requirements":100,"coverage":100,"interventions":0,"subscriptionFresh":100,"status":"answered",
                    "boundary":{"reviewMode":mode,"reviewRounds":[{"fresh":tokens}],"verifyFresh":tokens,"reviewOutcome":"match"}}));
            }
        }
        let decide = |rows: &[Value]| choose(rows, Some("x"), "general", &p, false)["mode"].clone();
        assert_eq!(decide(&rows), "compact");
        rows[1]["subscriptionFresh"] = json!(101);
        assert_eq!(decide(&rows), "full");
        rows[1]["subscriptionFresh"] = json!(100);
        rows[1]["boundary"]["reviewOutcome"] = Value::Null;
        assert_eq!(decide(&rows), "full");
    }
}
