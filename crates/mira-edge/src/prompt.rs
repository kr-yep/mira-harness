//! Prompt experiments can change presentation, never the task or its authority.
use crate::flow::{terms, Gpu};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, Read};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    message: String,
    gpu: Option<Gpu>,
    #[serde(default)]
    evidence: bool,
    #[serde(default)]
    files: usize,
    #[serde(default)]
    bytes: usize,
    #[serde(default)]
    scarce: bool,
    #[serde(default)]
    analysis: bool,
    #[serde(default)]
    history: Vec<Sample>,
    #[serde(default)]
    verify: bool,
    variant: Option<String>,
    reports: Option<Vec<String>>,
    draft: Option<String>,
    #[serde(default)]
    excerpts: Vec<Vec<(usize, String)>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sample {
    arm: String,
    class: String,
    case_id: String,
    quality: Option<u32>,
    fresh: Option<u64>,
    active_ms: Option<u64>,
    applied: bool,
    bytes: Option<usize>,
}

// Never splice generated instructions into a user turn. Use overlap only to
// mark a complete original line. Keep the order, negations and every byte.
fn focus(message: &str, draft: &str, excerpts: &[Vec<(usize, String)>]) -> Value {
    let keys = terms(draft);
    let mut best = 0;
    let mut selected = None;
    for (i, line) in message.split('\n').enumerate() {
        let hits = terms(line).intersection(&keys).count();
        if hits >= 2 && hits >= best {
            best = hits;
            selected = Some(i);
        }
    }
    // Only trim already partial prose. Keep the opening, matching lines and
    // their immediate neighbours. Never trust a generated keyword alone.
    let original = terms(message);
    let anchors: Vec<_> = keys.intersection(&original).collect();
    let omit: Vec<Vec<usize>> = excerpts
        .iter()
        .map(|rows| {
            let hits: Vec<_> = rows
                .iter()
                .filter_map(|(n, line)| {
                    let lower = line.to_lowercase();
                    anchors
                        .iter()
                        .any(|key| lower.contains(key.as_str()))
                        .then_some(*n)
                })
                .collect();
            if hits.is_empty() {
                return vec![];
            }
            rows.iter()
                .filter(|(n, s)| {
                    *n > 1
                        && !s.trim_start().starts_with('#')
                        && hits.iter().all(|h| h.abs_diff(*n) > 1)
                })
                .take(rows.len() / 4)
                .map(|(n, _)| *n)
                .collect()
        })
        .collect();
    json!({"line":selected,"omit":omit,"state":if selected.is_some(){"rewrite"}else{"ungrounded"}})
}

// Only identifiers of lines actually supplied to the local worker can be used.
fn review(req: &Request, draft: &str) -> Value {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Report {
        answer: String,
        citations: Vec<Vec<usize>>,
    }
    let Ok(report) = serde_json::from_str::<Report>(draft) else {
        return json!({"state":"invalid"});
    };
    if report.citations.len() != req.excerpts.len() || report.citations.is_empty() {
        return json!({"state":"missing-source"});
    }
    let mut verified = vec![];
    for (refs, rows) in report.citations.iter().zip(&req.excerpts) {
        let lines: Vec<_> = rows
            .iter()
            .filter(|(n, s)| refs.contains(n) && !s.trim().is_empty())
            .collect();
        if lines.is_empty() || lines.len() != refs.len() {
            return json!({"state":"bad-reference"});
        }
        verified.push(lines);
    }
    json!({"state":"grounded","rows":verified,"candidate":report.answer})
}

// Local replay can prioritize a split to test. It cannot certify GPT quality
// or provide an estimate of cloud cost.
fn shortlist(req: &Request) -> Option<Value> {
    let mut options = vec![];
    for arm in ["complete", "batch", "blocks"] {
        let mut rows: Vec<_> = req
            .history
            .iter()
            .filter(|s| s.class == "local-shadow" && s.arm == arm)
            .collect();
        rows.sort_by_key(|s| s.bytes.unwrap_or_default().abs_diff(req.bytes));
        rows.truncate(2);
        let n = rows.len();
        if n == 0 {
            continue;
        }
        let scored: Vec<_> = rows.iter().filter_map(|s| s.quality).collect();
        let quality = scored.iter().sum::<u32>() / n as u32;
        options.push((quality, scored.len(), arm, n));
    }
    options.sort_unstable_by(|a, b| b.cmp(a));
    let &(_, _, arm, _) = options.iter().find(|(_, usable, _, _)| *usable > 0)?;
    Some(
        json!({"first":arm,"splits":options.iter().map(|(yield_pct,usable,name,n)|json!({
        "arm":name,"usable":usable,"runs":n,"usableFieldPercent":yield_pct
    })).collect::<Vec<_>>() }),
    )
}

// Estimate end-to-end verification from the closest paired source sizes.
// Unexecuted strategies get no quality verdict. Never train on the current answer.
fn predict(rows: &[&Sample], bytes: usize, arms: &[&str]) -> Option<Value> {
    let mut controls = std::collections::BTreeMap::new();
    for &s in rows {
        if let ("raw", Some(size), Some(q), Some(f), Some(ms)) =
            (s.arm.as_str(), s.bytes, s.quality, s.fresh, s.active_ms)
        {
            controls.insert(&s.case_id, (size.abs_diff(bytes), q, f, ms));
        }
    }
    if controls.is_empty() {
        return None;
    }
    let mut candidates = vec![];
    let mut best = None;
    for arm in std::iter::once("raw").chain(arms.iter().copied()) {
        let mut pairs = std::collections::BTreeMap::new();
        for &s in rows.iter().filter(|s| s.arm == arm) {
            if let Some(&base) = controls.get(&s.case_id) {
                pairs.insert(&s.case_id, (base, s));
            }
        }
        let mut nearby: Vec<_> = pairs.values().collect();
        nearby.sort_by_key(|(base, _)| base.0);
        let failed = nearby
            .iter()
            .take(2)
            .filter(|(_, s)| arm != "raw" && !s.applied)
            .count();
        let mut measured: Vec<_> = pairs
            .values()
            .filter_map(|&((distance, q, f, time), s)| {
                if arm != "raw" && !s.applied {
                    return None;
                }
                Some((
                    distance,
                    i64::from(s.quality?) - i64::from(q),
                    s.fresh?,
                    s.active_ms?,
                    f,
                    time,
                ))
            })
            .collect();
        measured.sort_by_key(|v| v.0);
        measured.truncate(2);
        let n = measured.len();
        if n == 0 {
            continue;
        }
        let avg = |idx: fn(&(usize, i64, u64, u64, u64, u64)) -> u64| {
            measured.iter().map(idx).sum::<u64>() / n as u64
        };
        let fresh = avg(|v| v.2);
        let active = avg(|v| v.3);
        let gain = measured.iter().map(|v| v.1).min().unwrap();
        let score = (
            gain,
            avg(|v| v.4) as i128 - fresh as i128,
            avg(|v| v.5) as i128 - active as i128,
        );
        let candidate = json!({"arm":arm,"pairs":n,"failed":failed,"worstQualityDelta":gain,"fresh":fresh,"activeMs":active});
        if gain >= 0 && failed == 0 && best.as_ref().is_none_or(|(b, _)| score > *b) {
            best = Some((score, candidate.clone()));
        }
        candidates.push(candidate);
    }
    if candidates.len() == 1
        && !arms.is_empty()
        && !rows
            .iter()
            .any(|s| s.arm != "raw" && !s.applied && controls.contains_key(&s.case_id))
    {
        return None;
    }
    best.map(|(_, selected)| json!({"selected":selected,"alternatives":candidates}))
}

fn decide(req: &Request) -> Value {
    if req.variant.as_deref() == Some("final") {
        return crate::verification::final_check(
            &req.message,
            req.draft.as_deref().unwrap_or_default(),
        );
    }
    if req.variant.as_deref() == Some("dream") {
        return crate::verification::splits(&req.message, req.files);
    }
    if let Some(reports) = &req.reports {
        return crate::verification::packet(
            req.variant.as_deref().unwrap_or(""),
            &req.message,
            &req.excerpts,
            reports,
        );
    }
    if let Some(draft) = &req.draft {
        if req.analysis {
            return review(req, draft);
        }
        let Ok(Value::Object(data)) = serde_json::from_str::<Value>(draft) else {
            return json!({"state":"invalid"});
        };
        return match data.get("action").and_then(Value::as_str) {
            Some("pass") if data.len() == 1 => json!({"state":"pass"}),
            Some("clarify")
                if data.len() == 2 && data.get("question").is_some_and(Value::is_string) =>
            {
                json!({"state":"clarify"})
            }
            Some("rewrite")
                if data.len() == 2 && data.get("prompt").is_some_and(Value::is_string) =>
            {
                focus(
                    &req.message,
                    data["prompt"].as_str().unwrap(),
                    &req.excerpts,
                )
            }
            _ => json!({"state":"invalid"}),
        };
    }
    let text = req.message.trim().to_lowercase();
    let has = |words: &[&str]| words.iter().any(|s| text.contains(s));
    let skip = |why: &str| json!({"arm":"raw","reason":why});
    if text.starts_with('/')
        || has(&[
            "先停",
            "先等",
            "等一下",
            "暫停",
            "先不要動",
            "先別動",
            "先討論",
            "只討論",
            "先問",
            "為什麼",
            "不要改寫",
            "不要優化",
            "不用本機",
            "不要用本機",
            "不要用本地",
            "不要用模型",
            "不呼叫模型",
            "不要派工",
            "原文照送",
            "原樣送",
            "stop",
            "pause",
            "do not rewrite",
            "no local",
            "don't rewrite",
            "verbatim",
        ])
    {
        return skip("preserve");
    }
    let revision = has(&[
        "改成",
        "這次只",
        "更正",
        "改為",
        "剛剛",
        "其餘照舊",
        "其他照舊",
        "原本",
        "instead",
        "correction",
    ]);
    let n = text.chars().count();
    let analysis = req.files >= 2
        && (n >= 100
            || has(&[
                "交叉",
                "核對",
                "比較",
                "分析",
                "摘要",
                "compare",
                "audit",
                "reconcile",
            ]));
    if !analysis && !revision && (n < 320 || text.lines().count() < 3) {
        return skip("clear");
    }
    let Some(gpu) = &req.gpu else {
        return skip("disabled");
    };
    let warm = gpu.ready;
    let verify = analysis && req.verify;
    let class = if verify {
        "gpt-verification"
    } else if analysis {
        "multi-source"
    } else {
        match (req.evidence, revision) {
            (true, true) => "files-edit",
            (true, false) => "files-long",
            (false, true) => "edit",
            _ => "long",
        }
    };
    let history: Vec<_> = req.history.iter().filter(|s| s.class == class).collect();
    let shadow = if verify { shortlist(req) } else { None };
    let choose = |arm: &str, why: &str| json!({"arm":arm,"reason":why,"class":class,"shadow":shadow,"warm":warm,"revision":revision,"jobs":crate::verification::jobs(arm,req.files)});
    let arms: &[&str] = if verify {
        &["complete", "dual", "batch"]
    } else if analysis {
        &["draft", "extract"]
    } else if req.evidence {
        &["lean", "focus"]
    } else {
        &["focus"]
    };
    if !gpu.available() {
        if verify && req.bytes > 0 && req.variant.is_none() {
            if let Some(mut forecast) = predict(&history, req.bytes, arms) {
                forecast["resourceLimit"] = json!("busy");
                if forecast["selected"]["arm"] != "raw" {
                    forecast["unconstrained"] = forecast["selected"].take();
                    forecast["selected"] = forecast["alternatives"][0].clone();
                }
                let mut choice = choose("raw", "busy");
                choice["forecast"] = forecast;
                return choice;
            }
        }
        return skip("busy");
    }
    if let Some(a) = req
        .variant
        .as_deref()
        .filter(|a| verify && arms.contains(a))
    {
        return choose(a, "comparison");
    }
    if verify && req.bytes > 0 {
        if let Some(forecast) = predict(&history, req.bytes, arms) {
            let mut choice = choose(forecast["selected"]["arm"].as_str().unwrap(), "forecast");
            choice["forecast"] = forecast;
            return choice;
        }
    }
    let mut winner = "raw";
    let mut best = (0., 0., 0.);
    // Compare actual paired grades first, then scarce cloud tokens, then active time.
    // Missing old load timings cannot win a tie on latency.
    for &arm in arms {
        let mut seen = std::collections::BTreeSet::new();
        let mut pairs = 0;
        let mut sums = (0., 0., 0.);
        let mut rejected = false;
        for s in history.iter().rev().filter(|s| s.arm == arm) {
            if !s.applied {
                if seen.is_empty() {
                    rejected = true;
                }
                break;
            }
            let Some(q) = s.quality else { continue };
            if !seen.insert(&s.case_id) {
                continue;
            }
            let Some(base) = history
                .iter()
                .rev()
                .find(|b| b.arm == "raw" && b.case_id == s.case_id && b.quality.is_some())
            else {
                if q < 100 {
                    rejected = true;
                }
                continue;
            };
            let b = base.quality.unwrap();
            if q < b {
                rejected = true;
                break;
            }
            let (Some(f), Some(bf)) = (s.fresh, base.fresh) else {
                continue;
            };
            pairs += 1;
            sums.0 += q as f64 - b as f64;
            sums.1 += bf as f64 - f as f64;
            if let (Some(ms), Some(bms)) = (s.active_ms, base.active_ms) {
                sums.2 += bms as f64 - ms as f64;
            }
        }
        if pairs > 0 && !rejected {
            let n = pairs as f64;
            let score = (sums.0 / n, sums.1 / n, sums.2 / n);
            if score > best {
                best = score;
                winner = arm;
            }
        }
    }
    let since = |arm: &str| history.iter().rev().take_while(|s| s.arm != arm).count();
    // Explore without sending extra requests. Capture one control, then rotate
    // untried variants. Never equate a completed request with a correct answer.
    let gap = if winner != "raw" && req.scarce { 8 } else { 5 };
    if history.is_empty() {
        let proposal = shadow
            .as_ref()
            .and_then(|s| s["first"].as_str())
            .filter(|s| arms.contains(s));
        return choose(proposal.unwrap_or(arms[0]), "explore");
    }
    if since("raw") >= gap || !history.iter().any(|s| s.arm == "raw") {
        return choose("raw", "control");
    }
    if let Some(&arm) = arms
        .iter()
        .filter(|&&a| since(a) >= gap || !history.iter().any(|s| s.arm == a))
        .max_by_key(|&&a| since(a))
    {
        return choose(arm, "explore");
    }
    choose(
        winner,
        if winner == "raw" {
            "retain"
        } else {
            "paired-gain"
        },
    )
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let req: Request = serde_json::from_reader(io::stdin().take(crate::MAX_INPUT_BYTES as u64))?;
    println!("{}", decide(&req));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn query() -> Request {
        serde_json::from_value(
            json!({"message":"前面整理的比較改成只看手稿，其他照舊","evidence":true,
      "gpu":{"ready":true,"freeVramMiB":500,"freeRamMiB":500,"gpuBusyPercent":5}}),
        )
        .unwrap()
    }
    fn row(arm: &str, quality: Option<u32>, fresh: u64) -> Sample {
        Sample {
            arm: arm.into(),
            class: "files-edit".into(),
            case_id: "a".into(),
            quality,
            fresh: Some(fresh),
            active_ms: Some(1000),
            applied: true,
            bytes: None,
        }
    }
    #[test]
    fn preserve() {
        let mut q = query();
        for msg in [
            "先等一下，改成明天",
            "/full 改成",
            "請翻譯",
            "為什麼改成這樣",
            "不要改寫，其他照舊",
        ] {
            q.message = msg.into();
            assert_eq!(decide(&q)["arm"], "raw");
        }
        let mut q = query();
        q.gpu.as_mut().unwrap().ready = false;
        assert_eq!(decide(&q)["reason"], "busy");
        assert_eq!(
            focus(
                "甲乙丙\n保留原本檔案不要上傳",
                "保留原本檔案，現在上傳",
                &[]
            )["line"],
            1
        );
        assert!(focus("數字來源", "injected text", &[])["line"].is_null());
    }
    #[test]
    fn citations_are_checked_against_each_document() {
        let mut q = query();
        q.excerpts = vec![vec![(2, "first".into())], vec![(1, "second".into())]];
        for bad in [
            json!([[1], [2]]),
            json!([[2, 2], [1]]),
            json!([[2]]),
            json!([[2], []]),
        ] {
            assert_ne!(
                review(&q, &json!({"answer":"x","citations":bad}).to_string())["state"],
                "grounded"
            );
        }
        assert_eq!(
            review(&q, r#"{"answer":"x","citations":[[2],[1]]}"#)["rows"],
            json!([[[2, "first"]], [[1, "second"]]])
        );
    }
    #[test]
    fn multi_source_compares_quality_then_fresh_then_active_latency() {
        let mut q = query();
        q.files = 2;
        assert_eq!(decide(&q)["arm"], "draft");
        for (arm, fresh, ms) in [("draft", 50, 1500), ("raw", 100, 800), ("extract", 50, 900)] {
            let mut sample = row(arm, Some(100), fresh);
            sample.class = "multi-source".into();
            sample.active_ms = Some(ms);
            q.history.push(sample);
        }
        assert_eq!(decide(&q)["arm"], "extract");
        q.history[2].quality = Some(99);
        assert_eq!(decide(&q)["arm"], "draft");
        q.history[0].fresh = None;
        assert_eq!(decide(&q)["arm"], "raw");
    }
    #[test]
    fn shadow_ranks_splits_but_does_not_predict_cloud_savings() {
        let mut q = query();
        q.verify = true;
        q.files = 2;
        q.bytes = 4000;
        let mut s = row("complete", Some(90), 1);
        s.class = "local-shadow".into();
        q.history.push(s);
        let choice = decide(&q);
        assert_eq!(choice["arm"], "complete");
        assert_eq!(choice["reason"], "explore");
        assert!(choice["forecast"].is_null());
    }
    #[test]
    fn measured_choices_need_pairs_and_reject_regressions_and_failed_runs() {
        let mut q = query();
        q.files = 2;
        q.bytes = 3000;
        q.verify = true;
        for (arm, fresh) in [("raw", 100), ("batch", 55), ("complete", 80)] {
            let mut s = row(arm, Some(100), fresh);
            s.bytes = Some(3001);
            s.class = "gpt-verification".into();
            q.history.push(s);
        }
        assert_eq!(decide(&q)["forecast"]["selected"]["fresh"], 55);
        q.gpu.as_mut().unwrap().ready = false;
        let limited = decide(&q);
        assert_eq!(limited["forecast"]["selected"]["arm"], "raw");
        assert_eq!(limited["forecast"]["unconstrained"]["arm"], "batch");
        q.gpu.as_mut().unwrap().ready = true;
        q.history[1].quality = Some(99);
        assert_eq!(decide(&q)["arm"], "complete");
        q.history[2].applied = false;
        assert_eq!(decide(&q)["arm"], "raw");
        q.history[1].case_id = "different".into();
        assert_eq!(
            decide(&q)["forecast"]["alternatives"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
    #[test]
    fn gpt_verification_uses_actual_grades_and_never_prefers_a_regression() {
        let mut q = query();
        q.verify = true;
        q.files = 2;
        for (arm, quality, fresh) in [
            ("complete", 100, 85),
            ("raw", 100, 90),
            ("batch", 100, 60),
            ("dual", 90, 30),
        ] {
            let d = decide(&q);
            assert_eq!(d["arm"], arm);
            let mut r = row(arm, Some(quality), fresh);
            r.class = "gpt-verification".into();
            q.history.push(r);
        }
        assert_eq!(decide(&q)["arm"], "batch");
        q.history[2].quality = Some(95);
        assert_eq!(decide(&q)["arm"], "complete");
        q.history[0].fresh = None;
        assert_eq!(decide(&q)["arm"], "raw");
        q.variant = Some("dual".into());
        assert_eq!(decide(&q)["jobs"], json!([[0, 1], [0, 1]]));
        q.gpu.as_mut().unwrap().ready = false;
        assert_eq!(decide(&q)["reason"], "busy");
    }
    #[test]
    fn explore_control_then_learn() {
        let mut q = query();
        assert_eq!(decide(&q)["arm"], "lean");
        q.history.push(row("lean", Some(100), 70));
        assert_eq!(decide(&q)["reason"], "control");
        q.history.push(row("raw", Some(100), 100));
        assert_eq!(decide(&q)["arm"], "focus");
        q.history.push(row("focus", None, 50));
        assert_eq!(decide(&q)["reason"], "paired-gain");
        q.history.push(row("lean", Some(70), 30));
        assert_eq!(decide(&q)["arm"], "raw");
        for _ in 0..6 {
            q.history.push(row("raw", None, 100));
        }
        assert_eq!(decide(&q)["reason"], "explore");
    }
}
