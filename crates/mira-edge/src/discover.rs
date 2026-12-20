use crate::{flow::terms, Source, MAX_INPUT_BYTES};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::io::{self, Read};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    message: String,
    sources: Vec<Source>,
    target: String,
    #[serde(default)]
    work: bool,
    #[serde(default)]
    history: Vec<Value>,
    case_id: Option<String>,
    arm: Option<String>,
    scout: Option<String>,
    report: Option<String>,
}
const ARMS: [&str; 3] = ["read", "focused", "scout"];
// Compare alternatives on the same graded work only. New cases can fill missing pairs.
fn choose(rows: &[Value], current: Option<&str>) -> (&'static str, &'static str) {
    let mut scores: HashMap<_, HashMap<_, _>> = HashMap::new();
    for r in rows {
        if let (Some(id), Some(arm), Some(q), Some(f), Some(ms)) = (
            r["caseId"].as_str(),
            r["arm"].as_str(),
            r["quality"].as_f64(),
            r["fresh"].as_f64(),
            r["activeMs"].as_f64(),
        ) {
            if ARMS.contains(&arm) {
                scores
                    .entry(id)
                    .or_default()
                    .insert(arm, (if r["applied"] == true { q } else { -1. }, f, ms));
            }
        }
    }
    let mut candidates = vec![];
    for a in ARMS {
        let mut count = 0;
        let mut pairs = 0;
        let mut tokens = 0.;
        let mut time = 0.;
        let mut worse = false;
        for row in scores.values() {
            if let Some(&(q, f, t)) = row.get(a) {
                count += 1;
                worse |= q < 0.;
                if let Some(&(base, bf, bt)) = row.get("read") {
                    worse |= q < base;
                    pairs += 1;
                    tokens += f - bf;
                    time += t - bt;
                }
            }
        }
        if a != "read" && worse {
            continue;
        }
        if current
            .and_then(|key| scores.get(key))
            .is_some_and(|old| !old.contains_key(a))
        {
            return (a, "pair");
        }
        if count == 0 {
            return (a, "explore");
        }
        if pairs > 0 {
            candidates.push((a, tokens / pairs as f64, time / pairs as f64));
        }
    }
    candidates
        .into_iter()
        .min_by(|a, b| a.1.total_cmp(&b.1).then(a.2.total_cmp(&b.2)))
        .map(|s| (s.0, "paired"))
        .unwrap_or(("read", "unpaired"))
}
fn parse(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or(Value::Null)
}
// Only arithmetic is certified. The expert still verifies the operands and their units.
fn calculate(request: &Value) -> Option<Value> {
    let label = request["label"].as_str()?;
    let op = request["op"].as_str()?;
    let values = request["values"]
        .as_array()?
        .iter()
        .map(Value::as_f64)
        .collect::<Option<Vec<_>>>()?;
    let (&first, rest) = values.split_first()?;
    let result = match op {
        "sum" => values.iter().sum(),
        "mul" => values.iter().product(),
        "sub" if !rest.is_empty() => rest.iter().fold(first, |a, b| a - b),
        "div" if rest.len() == 1 => first / rest[0],
        "mean" => values.iter().sum::<f64>() / values.len() as f64,
        "min" => rest.iter().copied().fold(first, f64::min),
        "max" => rest.iter().copied().fold(first, f64::max),
        _ => return None,
    };
    result
        .is_finite()
        .then(|| json!([label, op, request["values"], result]))
}
fn numbers(text: &str) -> BTreeSet<&str> {
    text.split(|c: char| !c.is_ascii_digit() && c != '.')
        .map(|v| v.trim_matches('.'))
        .filter(|v| !v.is_empty())
        .collect()
}
fn plan(i: &Input) -> Value {
    let (choice, reason) = choose(&i.history, i.case_id.as_deref());
    let arm = i.arm.as_deref().unwrap_or(choice);
    let keys = terms(&i.message);
    let relevance = |s: &str| {
        let lower = s.to_lowercase();
        keys.iter().filter(|k| lower.contains(k.as_str())).count()
    };
    let Some(raw) = &i.scout else {
        let catalog: Vec<_> = i
            .sources
            .iter()
            .enumerate()
            .map(|(n, s)| {
                let best = s.content.lines().max_by_key(|l| relevance(l)).unwrap_or("");
                json!([
                    n + 1,
                    s.path,
                    s.content.chars().take(150).collect::<String>(),
                    best.chars().take(160).collect::<String>()
                ])
            })
            .collect();
        return json!({"step":"search","arm":arm,"reason":reason,"catalog":catalog});
    };
    let scout = parse(raw);
    let selected: BTreeSet<_> = scout["citations"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|a| a.as_array().into_iter().flatten())
        .filter_map(Value::as_u64)
        .filter(|&n| n > 0 && n <= i.sources.len() as u64)
        .map(|n| n as usize)
        .collect();
    if selected.is_empty() {
        return json!({"step":"fallback"});
    }
    let report = i.report.as_deref().map(parse);
    let read = (i.work || arm != "scout") && report.is_none();
    let mut cited = 0;
    let mut documents = vec![];
    let mut evidence = vec![];
    let mut support_text = String::new();
    for (j, &id) in selected.iter().enumerate() {
        let src = &i.sources[id - 1];
        let lines: Vec<_> = src.content.lines().collect();
        let mut ids = BTreeSet::new();
        if let Some(r) = &report {
            for n in r["citations"][j]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_u64)
            {
                if n > 0 && n <= lines.len() as u64 {
                    ids.insert(n as usize);
                }
            }
            cited += ids.len();
        }
        if i.work && !read {
            // A worker may split one document into many facts. Never zip facts with sources.
            let mut anchors = vec![];
            for n in &ids {
                let line = lines[n - 1].trim();
                support_text.push_str(line);
                support_text.push('\n');
                for part in line.split([';', '；', '。']).map(str::trim) {
                    let value = part.trim_end_matches(',');
                    if value.is_empty()
                        || value == src.content.trim()
                        || value.chars().count() > 220
                    {
                        continue;
                    }
                    let lower = value.to_lowercase();
                    if value.chars().any(|c| c.is_ascii_digit())
                        || ["true", "false", "null"].iter().any(|s| lower.contains(s))
                    {
                        anchors.push(json!([n, value]));
                    }
                }
            }
            evidence.push(json!({"source":id,"lines":ids,"values":anchors}));
            continue;
        }
        let partial = src.content.len() > 40000 / selected.len()
            || (arm == "scout" && read && lines.len() > 12)
            || (arm == "focused" && !ids.is_empty() && lines.len() > 12);
        let mut rows = vec![];
        for (idx, line) in lines.iter().enumerate() {
            let n = idx + 1;
            if !partial || n == 1 || ids.contains(&n) || relevance(line) > 0 {
                rows.push(if read {
                    format!("{n} {line}")
                } else {
                    line.to_string()
                });
            }
        }
        documents.push(
            json!({"path":src.path,"partial":rows.len()!=lines.len(),"text":rows.join("\n")}),
        );
    }
    if read {
        return json!({"step":"prepare","selected":selected,"documents":documents});
    }
    let worker = report.as_ref().unwrap_or(&scout);
    let hint = if i.work {
        &worker["focus"]
    } else {
        &worker["answer"]
    }
    .as_str()
    .unwrap_or("")
    .trim();
    if (!i.work && hint.is_empty()) || report.is_some() && cited == 0 {
        return json!({"step":"fallback","selected":selected});
    }
    let mut packet = json!({"checklist":hint.chars().take(600).collect::<String>()});
    if i.work {
        let calculations: Vec<_> = report
            .as_ref()
            .and_then(|r| r["calculations"].as_array())
            .into_iter()
            .flatten()
            .filter_map(calculate)
            .collect();
        packet["calculations"] = json!(calculations);
        let facts = worker["facts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>();
        let text = facts.join("\n");
        let support = numbers(&support_text);
        let unconfirmed: Vec<_> = numbers(&text).difference(&support).copied().collect();
        packet["facts"] = json!(facts);
        packet["unconfirmedNumbers"] = json!(unconfirmed);
        packet["evidence"] = json!(evidence);
        if arm != "focused" {
            packet["draft"] = worker["answer"].clone();
        }
    } else {
        packet["documents"] = json!(documents);
    }
    json!({"step":"handoff","target":i.target,"selected":selected,"citations":cited,"packet":packet})
}
// Respect explicitly repeated measures. Only transpose a contiguous rectangle
// with the same uniquely named subjects in the same order in every column.
fn align_groups(question: &str, labels: &[Value], items: &mut [&Value]) {
    let compact = |s: &str| s.split_whitespace().collect::<String>().to_lowercase();
    let labels: Vec<_> = labels
        .iter()
        .map(|s| compact(s.as_str().unwrap_or("")))
        .collect();
    let parts: Vec<_> = question
        .split(['、', '，', ',', '。', '；'])
        .map(|s| {
            let (_, name) = s.rsplit_once("各自").or_else(|| s.rsplit_once("各項的"))?;
            let key = compact(name.trim().trim_start_matches('的'));
            (!key.is_empty()).then_some(key)
        })
        .collect();
    for group in parts.split(Option::is_none).filter(|g| g.len() > 1) {
        let mut subjects = Vec::new();
        let mut indices = Vec::new();
        for measure in group.iter().flatten() {
            let mut names = Vec::new();
            for (pos, label) in labels.iter().enumerate() {
                if let Some(subject) = label.strip_suffix(measure) {
                    names.push(subject);
                    indices.push(pos);
                }
            }
            if names.len() < 2
                || names.contains(&"")
                || names.iter().collect::<BTreeSet<_>>().len() != names.len()
                || (!subjects.is_empty() && names != subjects)
            {
                indices.clear();
                break;
            }
            subjects = names;
        }
        let Some(&first) = indices.iter().min() else {
            continue;
        };
        if indices
            .iter()
            .copied()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .eq(first..first + indices.len())
        {
            let ordered: Vec<_> = indices.iter().map(|&n| items[n]).collect();
            items[first..first + ordered.len()].copy_from_slice(&ordered);
        }
    }
}
fn reorder(reply: &str, report: &str, question: &str) -> Option<Value> {
    let items = parse(reply);
    let values = items.as_array()?;
    let raw = parse(report);
    let order = raw["answer"].as_array()?;
    if order.len() != values.len() || raw["labels"].as_array()?.len() != values.len() {
        return None;
    }
    // Assemble only from the expert's original typed values, consuming each once.
    let mut available = values.iter().collect::<Vec<_>>();
    let mut final_values = Vec::new();
    for item in order {
        let pos = available.iter().position(|v| *v == item)?;
        final_values.push(available.swap_remove(pos));
    }
    align_groups(question, raw["labels"].as_array()?, &mut final_values);
    let same = final_values.iter().copied().eq(values.iter());
    let answer = if same {
        reply.to_string()
    } else {
        serde_json::to_string(&final_values).ok()?
    };
    Some(json!({"state":if same {"unchanged"}else{"reordered"},"answer":answer}))
}
pub fn deliver() -> Result<(), Box<dyn std::error::Error>> {
    #[derive(Deserialize)]
    struct Delivery {
        question: String,
        reply: String,
        report: String,
    }
    let d: Delivery = serde_json::from_reader(io::stdin().take(MAX_INPUT_BYTES as u64))?;
    let result = reorder(&d.reply, &d.report, &d.question)
        .unwrap_or_else(|| json!({"state":"invalid","answer":d.reply}));
    println!("{}", result);
    Ok(())
}
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let input: Input = serde_json::from_reader(io::stdin().take(MAX_INPUT_BYTES as u64))?;
    println!("{}", plan(&input));
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explore_then_prefer_quality_and_fresh_cost() {
        let mut h = vec![];
        for (arm, q, f) in [("read", 100, 300), ("focused", 99, 10), ("scout", 100, 200)] {
            assert_eq!(choose(&h, None).0, arm);
            h.push(
                json!({"caseId":"x","quality":q,"applied":true,"activeMs":900,"fresh":f,"arm":arm}),
            );
        }
        assert_eq!(choose(&h, None), ("scout", "paired"));
        h[2]["caseId"] = json!("other");
        assert_eq!(choose(&h, None).0, "read");
        assert_eq!(choose(&h, Some("x")), ("scout", "pair"));
    }
    #[test]
    fn repeated_measures_follow_explicit_order_only_for_matching_subjects() {
        let report = json!({"labels":["甲溫度","甲濕度","乙溫度","乙濕度","日期"],"answer":[21,60,24,55,"today"]});
        let reply = r#"[21,60,24,55,"today"]"#;
        let q = "列出兩地各自的溫度、各自濕度、日期";
        assert_eq!(
            reorder(reply, &report.to_string(), q).unwrap()["answer"],
            r#"[21,24,60,55,"today"]"#
        );
        assert_eq!(
            reorder(reply, &report.to_string(), "列出每地溫度與濕度").unwrap()["answer"],
            reply
        );
        let mut other = report;
        other["labels"][3] = json!("丙濕度");
        assert_eq!(
            reorder(reply, &other.to_string(), q).unwrap()["answer"],
            reply
        );
    }
    #[test]
    fn delivery_preserves_types_counts_and_duplicates() {
        let a = r#"[1,"02",false]"#;
        let proposal =
            |answer: Value| json!({"labels":["value","flag","code"],"answer":answer}).to_string();
        assert_eq!(
            reorder(a, &proposal(json!([1, false, "02"])), "").unwrap()["answer"],
            r#"[1,false,"02"]"#
        );
        for bad in [
            json!([1, "02"]),
            json!([1, 1, "02"]),
            json!([1, 2, false]),
            json!([1, "02", 0]),
        ] {
            assert!(reorder(a, &proposal(bad), "").is_none());
        }
        assert_eq!(
            reorder("[1,1,2]", &proposal(json!([2, 1, 1])), "").unwrap()["answer"],
            "[2,1,1]"
        );
    }
    #[test]
    fn recompute_operations_without_trusting_worker_results() {
        for (op, expected) in [
            ("sum", 10.),
            ("mul", 16.),
            ("sub", 6.),
            ("div", 4.),
            ("mean", 5.),
            ("min", 2.),
            ("max", 8.),
        ] {
            let expr = json!({"label":"units","op":op,"values":[8,2],"result":999});
            assert_eq!(calculate(&expr).unwrap()[3], expected);
        }
        for op in ["eval", "div"] {
            assert!(calculate(&json!({"label":"reject","op":op,"values":[4,0]})).is_none());
        }
    }
    #[test]
    fn handoff_drops_documents_and_flags_unsupported_numbers() {
        let i:Input=serde_json::from_value(json!({"message":"compare","target":"allowed","work":true,
            "sources":[{"path":"a","content":"internal only 9\nactual 24"}],
            "scout":r#"{"citations":[[1]]}"#,
            "report":r#"{"focus":"verify","facts":["cost 24","count 9"],"citations":[[2,90]],"answer":[24,9]}"#})).unwrap();
        let p = plan(&i);
        let packet = &p["packet"];
        assert!(packet.get("documents").is_none());
        assert_eq!(packet["evidence"][0]["lines"], json!([2]));
        assert_eq!(packet["unconfirmedNumbers"], json!(["9"]));
        assert_eq!(packet["facts"], json!(["cost 24", "count 9"]));
        assert_eq!(packet["evidence"][0]["values"], json!([[2, "actual 24"]]));
        assert!(!packet.to_string().contains("internal only"));
    }
    #[test]
    fn only_host_ids_and_original_lines() {
        let mut i: Input = serde_json::from_value(json!({"message":"check","target":"allowed",
            "sources":[{"path":"a","content":"actual"},{"path":"b","content":"irrelevant"}],
            "scout":r#"{"citations":[[1,1,9,0]]}"#}))
        .unwrap();
        assert_eq!(plan(&i)["selected"], json!([1]));
        i.report = Some(r#"{"citations":[[1,88]],"answer":"verify units"}"#.into());
        let p = plan(&i);
        assert_eq!(p["citations"], 1);
        assert_eq!(p["packet"]["documents"][0]["text"], "actual");
        assert_eq!(p["target"], "allowed");
    }
}
