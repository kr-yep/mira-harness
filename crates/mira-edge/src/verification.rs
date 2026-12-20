//! A local proposal is never a final answer. Join evidence for the GPT verifier.
use crate::flow::terms;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn disallows_shifted_claims_and_recomputes_only_requested_arithmetic() {
        let docs = vec![vec![], vec![]];
        let q = "共 4 個值 #4=#1-#2+#3 #5=#1+#2";
        assert_eq!(
            final_check(q, "[10,4,1,8]"),
            json!({"aligned":true,"checked":1,"mismatches":[4],"fills":[[4,7]]})
        );
        assert_eq!(final_check(q, "[1,2]")["aligned"], false);
        assert_eq!(
            final_check("共 4 個值 #4=#1+#2+#3", "[206.952,14.404,99.631,320.987]")["checked"],
            1
        );
        let a = json!({"answer":[100,4],"citations":[[]]}).to_string();
        let b = json!({"answer":[10,4,1,8],"citations":[[]]}).to_string();
        let p = packet("batch", q, &docs, &[a, b]);
        assert_eq!(p["misaligned"], json!([1]));
        assert_eq!(p["merged"], json!([10, 4, 1, 8]));
        assert_eq!(
            p["arithmetic"],
            json!([{"field":4,"computed":7.0,"matches":false}])
        );
        let blocks = [
            json!({"answer":[10,4],"citations":[[],[]]}).to_string(),
            json!({"answer":[1,7],"citations":[[],[]]}).to_string(),
        ];
        assert_eq!(
            packet("blocks", q, &docs, &blocks)["arithmetic"][0]["matches"],
            true
        );
        assert_eq!(packet("dual", q, &docs, &blocks)["merged"], Value::Null);
        assert_eq!(splits("共 5 個值", 2)[2]["ranges"], json!([[1, 3], [4, 5]]));
    }
    #[test]
    fn exact_fills_recompute_chains_before_dependents() {
        let checked = final_check("共 4 個值 #4=#3-#2 #3=#1+#2", "[4,2,7,9]");
        assert_eq!(checked["fills"], json!([[3, 6], [4, 4]]));
        assert_eq!(checked["checked"], 2);
        assert!(
            final_check("共 4 個值 #4=#3-#2 #3=#1+#2", "[4,2,6,4]")
                .get("fills")
                .is_none()
        );
    }

    #[test]
    fn exact_fills_decline_ambiguous_unsupported_and_unsafe_inputs() {
        for expression in [
            "#3=#1+#2 #3=#1-#2 #4=#3+#1",
            "#3 = #1+#2 #3=#1+#2 #4=#3+#1",
            "#3=#1+#2 * #1 #4=#3+#1",
            "#3=#1+#2*#1 #4=#3+#1",
            "#3=#4+#2 #4=#3+#1",
            "#3=#9+#2 #4=#3+#1",
        ] {
            assert!(
                final_check(&format!("共 4 個值 {expression}"), "[4,2,7,9]")
                    .get("fills")
                    .is_none(),
                "{expression}"
            );
        }
        for operands in [
            "[9007199254740991,1,0]",
            "[9007199254740992,-1,0]",
            "[1.5,1,0]",
        ] {
            assert!(
                final_check("共 3 個值 #3=#1+#2", operands)
                    .get("fills")
                    .is_none(),
                "{operands}"
            );
        }
    }

    #[test]
    fn compares_independent_and_per_source_drafts_without_choosing_truth() {
        let docs = vec![
            vec![(2, "Count 15".into()), (3, "Exception: not final".into())],
            vec![(1, "Unit 3".into())],
        ];
        let a = json!({"answer":[15,null,7,null],"citations":[[2,99]]});
        let b = json!({"answer":[16,3,7,null],"citations":[[1]]});
        let batch = packet("batch", "Count", &docs, &[a.to_string(), b.to_string()]);
        assert_eq!(batch["merged"], json!([15, 3, 7, null]));
        assert_eq!(batch["conflicts"], json!([1]));
        assert_eq!(batch["gaps"], json!([4]));
        assert_eq!(batch["rejected"], 1);
        assert_eq!(
            batch["rows"][0],
            json!([[2, "Count 15"], [3, "Exception: not final"]])
        );
        let dual = packet("dual", "Count", &docs, &[a.to_string(), b.to_string()]);
        assert_eq!(dual["merged"], a["answer"]);
        assert_eq!(dual["conflicts"], json!([1]));
        assert_eq!(packet("dual", "a", &docs, &[])["state"], "invalid");
    }
}

// A public output contract is not an answer key.
pub fn width(question: &str) -> Option<usize> {
    let (prefix, _) = question.rsplit_once("個值")?;
    prefix
        .rsplit_once('共')?
        .1
        .trim()
        .parse::<usize>()
        .ok()
        .filter(|&n| n > 0)
}

// Shadow jobs split by field range without sending any reference values.
pub fn splits(question: &str, files: usize) -> Value {
    let Some(n) = width(question) else {
        return json!([]);
    };
    let mut plans = vec![json!({"arm":"complete","jobs":jobs("complete",files)})];
    if files > 1 {
        plans.push(json!({"arm":"batch","jobs":jobs("batch",files)}));
    }
    if n > 1 {
        let mid = n.div_ceil(2);
        plans.push(json!({"arm":"blocks","jobs":jobs("dual",files),"ranges":[[1,mid],[mid+1,n]]}));
    }
    json!(plans)
}

// Keep computed corrections separate from the original check result.
pub fn final_check(question: &str, reply: &str) -> Value {
    let expected = width(question);
    let Ok(Value::Array(values)) = serde_json::from_str(reply) else {
        return json!({"aligned":false});
    };
    if expected != Some(values.len()) || values.iter().any(|v| v.is_array() || v.is_object()) {
        return json!({"aligned":false});
    }
    let checks = arithmetic(question, &values);
    let mismatches = checks
        .iter()
        .filter(|v| v["matches"] == false)
        .map(|v| &v["field"])
        .collect::<Vec<_>>();
    let mut report = json!({"aligned":true,"checked":checks.len(),"mismatches":mismatches});
    let fills = exact_fills(question, &values);
    if !fills.is_empty() {
        report["fills"] = json!(fills);
    }
    report
}

fn field_index(text: &str) -> Option<usize> {
    let digits = text.strip_prefix('#')?;
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<usize>().ok()?.checked_sub(1)
}

// Compact, whitespace-delimited assignments match the existing arithmetic check.
// An unsupported or duplicate assignment still blocks using that slot as an input.
fn exact_terms(rhs: &str, width: usize) -> Option<Vec<(usize, i128)>> {
    if rhs.starts_with(char::is_whitespace) {
        return None;
    }
    let expression = rhs.split_whitespace().next()?;
    let tail = rhs[expression.len()..].trim_start();
    if tail.starts_with(['+', '-', '*', '/', '^', '%', '=']) || expression.ends_with(['+', '-']) {
        return None;
    }
    let mut sign = 1;
    let mut terms = Vec::new();
    for part in expression.split_inclusive(['+', '-']) {
        let index = field_index(part.strip_suffix(['+', '-']).unwrap_or(part))?;
        if index >= width {
            return None;
        }
        terms.push((index, sign));
        sign = if part.ends_with('-') { -1 } else { 1 };
    }
    (terms.len() >= 2).then_some(terms)
}

fn exact_fills(question: &str, values: &[Value]) -> Vec<(usize, i64)> {
    const MAX_SAFE: i128 = (1 << 53) - 1;
    let mut assigned = BTreeMap::new();
    for (eq, _) in question.match_indices('=') {
        let left = question[..eq].trim_end();
        let digits = left
            .as_bytes()
            .iter()
            .rev()
            .take_while(|b| b.is_ascii_digit())
            .count();
        let Some(hash) = left.len().checked_sub(digits + 1) else {
            continue;
        };
        let Some(target) = left
            .get(hash..)
            .and_then(field_index)
            .filter(|&index| index < values.len())
        else {
            continue;
        };
        let standalone =
            question[..hash].is_empty() || question[..hash].ends_with(char::is_whitespace);
        let terms = (standalone && left.len() == eq)
            .then(|| exact_terms(&question[eq + 1..], values.len()))
            .flatten();
        assigned
            .entry(target)
            .and_modify(|entry| *entry = None)
            .or_insert(terms);
    }

    let safe_integer = |value: &Value| {
        value
            .as_i64()
            .map(i128::from)
            .filter(|n| n.abs() <= MAX_SAFE)
    };
    let mut computed = values.iter().map(safe_integer).collect::<Vec<_>>();
    // Dependents can proceed only after their declared inputs have resolved.
    let mut dependents = vec![Vec::new(); values.len()];
    let mut remaining = vec![0; values.len()];
    let mut ready = VecDeque::new();
    for (&slot, terms) in &assigned {
        computed[slot] = None;
        let Some(terms) = terms else { continue };
        for &(source, _) in terms {
            if assigned.contains_key(&source) {
                dependents[source].push(slot);
                remaining[slot] += 1;
            }
        }
        if remaining[slot] == 0 {
            ready.push_back(slot);
        }
    }
    let mut fills = Vec::new();
    while let Some(slot) = ready.pop_front() {
        let Some(terms) = &assigned[&slot] else {
            continue;
        };
        let sum = terms.iter().try_fold(0, |sum, &(source, sign)| {
            Some(sum + computed[source]? * sign)
        });
        let Some(sum) = sum.filter(|n| n.abs() <= MAX_SAFE) else {
            continue;
        };
        computed[slot] = Some(sum);
        if safe_integer(&values[slot]) != Some(sum) {
            fills.push((slot + 1, sum as i64));
        }
        for &dependent in &dependents[slot] {
            remaining[dependent] -= 1;
            if remaining[dependent] == 0 {
                ready.push_back(dependent);
            }
        }
    }
    fills
}

// Only verify explicit 1-based relations such as #3=#1-#2. Agreement
// checks arithmetic, never whether the operands were read correctly.
pub(crate) fn arithmetic(question: &str, values: &[Value]) -> Vec<Value> {
    let index = |s: &str| s.strip_prefix('#')?.parse::<usize>().ok()?.checked_sub(1);
    question.split_whitespace().filter_map(|expr|{
        let (target,rhs)=expr.split_once('=')?;
        let i=index(target)?;
        let actual=values.get(i)?;
        let terms=rhs.split_inclusive(['+','-']);
        let mut sign=1.;
        let mut sum=0.;
        let mut count=0;
        for term in terms{
            let j=index(term.strip_suffix(['+','-']).unwrap_or(term))?;
            if i==j{return None}
            sum+=sign*values.get(j)?.as_f64()?;
            count+=1;
            sign=if term.ends_with('-'){-1.}else{1.};
        }
        if count<2 || rhs.ends_with(['+','-']) || !sum.is_finite(){return None}
        Some(json!({"field":i+1,"computed":sum,"matches":actual.as_f64().is_some_and(|v|(v-sum).abs()<1e-9)}))
    }).collect()
}

pub fn jobs(arm: &str, n: usize) -> Value {
    let all: Vec<_> = (0..n).collect();
    match arm {
        "batch" => json!(all.iter().map(|i| vec![*i]).collect::<Vec<_>>()),
        "dual" => json!([all, all]),
        "complete" => json!([all]),
        _ => Value::Null,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    answer: Value,
    citations: Vec<Vec<usize>>,
}

pub fn packet(
    arm: &str,
    question: &str,
    docs: &[Vec<(usize, String)>],
    reports: &[String],
) -> Value {
    let jobs = jobs(if arm == "blocks" { "dual" } else { arm }, docs.len());
    let Some(plan) = jobs.as_array() else {
        return json!({"state":"invalid"});
    };
    if docs.is_empty() || plan.len() != reports.len() {
        return json!({"state":"invalid"});
    }
    let mut answers = vec![];
    let mut selected = vec![BTreeSet::new(); docs.len()];
    let mut rejected = 0;
    for (raw, job) in reports.iter().zip(plan) {
        let Ok(report) = serde_json::from_str::<Report>(raw) else {
            return json!({"state":"invalid"});
        };
        let indices = job.as_array().unwrap();
        if indices.len() != report.citations.len() {
            rejected += 1;
        }
        for (doc, ids) in indices.iter().zip(report.citations) {
            let i = doc.as_u64().unwrap() as usize;
            for id in ids {
                if docs[i]
                    .iter()
                    .any(|(n, s)| *n == id && !s.trim().is_empty())
                {
                    selected[i].insert(id);
                } else {
                    rejected += 1;
                }
            }
        }
        answers.push(report.answer);
    }
    let mut conflicts = vec![];
    let mut gaps = vec![];
    let expected = width(question);
    let mut misaligned = vec![];
    let mut checked = vec![];
    let merged = if answers.iter().all(Value::is_array) || expected.is_some() {
        let width = expected.unwrap_or_else(|| {
            answers
                .iter()
                .filter_map(Value::as_array)
                .map(Vec::len)
                .max()
                .unwrap_or(0)
        });
        // Allocate only for widths backed by a real answer.
        let mut aligned = vec![];
        for (i, v) in answers.iter().enumerate() {
            let (start, len) = if arm == "blocks" {
                let mid = width.div_ceil(2);
                if i == 0 { (0, mid) } else { (mid, width - mid) }
            } else {
                (0, width)
            };
            if expected.is_some() && v.as_array().map(Vec::len) != Some(len) {
                misaligned.push(i + 1);
            } else {
                aligned.push((start, v));
            }
        }
        if aligned.is_empty() || (arm == "blocks" && aligned.len() != 2) {
            Value::Null
        } else {
            let mut result = vec![];
            for i in 0usize..width {
                let mut values = aligned
                    .iter()
                    .filter_map(|(offset, v)| v.get(i.checked_sub(*offset)?))
                    .filter(|v| !v.is_null());
                let first = values.next().cloned().unwrap_or(Value::Null);
                if first.is_null() {
                    gaps.push(i + 1);
                }
                if values.any(|v| v != &first) {
                    conflicts.push(i + 1);
                }
                result.push(if arm == "dual" && !misaligned.contains(&1) {
                    answers[0][i].clone()
                } else {
                    first
                });
            }
            checked = arithmetic(question, &result);
            json!(result)
        }
    } else {
        Value::Null
    };
    let keys = terms(question);
    let mut coverage = vec![];
    let mut evidence = vec![];
    for (rows, ids) in docs.iter().zip(&mut selected) {
        let cited = ids.len();
        // Search independently of the drafts, including exceptions and negative evidence.
        let mut extra: Vec<_> = rows
            .iter()
            .filter(|(id, s)| !ids.contains(id) && !s.trim().is_empty())
            .map(|(id, s)| {
                let text = s.to_lowercase();
                let hits = terms(s).intersection(&keys).count();
                let exception = [
                    "not ", "invalid", "except", "only", "fail", "不", "未", "僅",
                ]
                .iter()
                .any(|w| text.contains(w));
                (
                    std::cmp::Reverse(
                        hits * 2
                            + usize::from(exception)
                            + usize::from(text.contains(|c: char| c.is_ascii_digit())),
                    ),
                    *id,
                )
            })
            .collect();
        extra.sort_unstable();
        ids.extend(
            extra
                .iter()
                .take(if arm == "complete" { rows.len() } else { 4 })
                .map(|r| r.1),
        );
        let lines: Vec<_> = rows.iter().filter(|(n, _)| ids.contains(n)).collect();
        coverage.push(json!({"provided":rows.len(),"local":cited,"included":lines.len()}));
        evidence.push(lines);
    }
    json!({"state":"grounded","answers":answers,"merged":merged,"misaligned":misaligned,"arithmetic":checked,"conflicts":conflicts,"gaps":gaps,"rejected":rejected,"coverage":coverage,"rows":evidence})
}
