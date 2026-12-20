use crate::MAX_INPUT_BYTES;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Read},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    kind: String,
    room: BTreeMap<String, f64>,
    models: BTreeMap<String, String>,
    #[serde(default)]
    history: Vec<Value>,
    #[serde(default)]
    dream: bool,
    #[serde(default)]
    paper: bool,
    #[serde(default)]
    mode: String,
    #[serde(default)]
    complex: bool,
    #[serde(default)]
    review: bool,
    #[serde(default)]
    reset_ms: BTreeMap<String, u64>,
    #[serde(default = "sources_by_default")]
    has_sources: bool,
    #[serde(default)]
    write: bool,
    case_id: Option<String>,
    lead: Option<String>,
    saved: Option<Value>,
    execution: Option<Execution>,
}
fn sources_by_default() -> bool {
    true
}

fn paper_kind(kind: &str) -> bool {
    kind.starts_with("paper-") || matches!(kind.trim_end_matches("-long"), "paper" | "research")
}

fn classify(row: &Value) -> Value {
    let message = row["message"].as_str().unwrap_or("").to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| message.contains(w));
    let words = message
        .split(|c: char| !c.is_ascii_alphanumeric())
        .collect::<Vec<_>>();
    let academic = has(&[
        "論文",
        "论文",
        "投稿",
        "文獻回顧",
        "文献综述",
        "消融",
        "實驗",
        "实验",
        "研究假設",
        "研究方法",
        "研究設計",
        "預訓練",
        "模型訓練",
        "模型架構研究",
        "重現研究",
        "同儕審查",
        "arxiv",
        "pretrain",
        "peer review",
        "literature review",
        "fine-tuning",
        "training loop",
        "training script",
        "scaling law",
    ]) || [
        "paper",
        "papers",
        "thesis",
        "dissertation",
        "manuscript",
        "preprint",
        "ablation",
        "ablations",
        "experiment",
        "experiments",
        "experimental",
    ]
    .iter()
    .any(|w| words.contains(w));
    let explicit = row["kind"].as_str().unwrap_or("");
    let paper = row["inherited"] == true || paper_kind(explicit) || academic;
    let planning = has(&[
        "規劃",
        "規画",
        "架構設計",
        "設計架構",
        "計畫",
        "roadmap",
        "architecture",
        "plan ",
    ]);
    let review = has(&[
        "審查",
        "審核",
        "複核",
        "交叉驗證",
        "驗收",
        "review",
        "cross-check",
    ]);
    let code = has(&[
        "程式",
        "實作",
        "修正",
        "重構",
        "修改",
        "implement",
        "refactor",
        "bug",
        "patch",
    ]);
    let complex = review
        || has(&[
            "跨檔",
            "多檔",
            "端到端",
            "整套",
            "多階段",
            "先規劃再",
            "multi-file",
            "end-to-end",
            "實驗設計",
            "消融",
            "研究設計",
            "experiment design",
            "ablation",
        ])
        || planning && code;
    let kind = if !explicit.is_empty() {
        explicit
    } else if paper {
        "paper"
    } else if code {
        "code"
    } else if planning {
        "plan"
    } else {
        "general"
    };
    json!({"kind":kind,"paper":paper,"complex":complex||explicit=="code"||explicit=="research",
        "review":review,"planning":planning,"inbox":words.contains(&"inbox")})
}
pub fn scope() -> Result<(), Box<dyn std::error::Error>> {
    let row: Value = serde_json::from_reader(io::stdin().take(MAX_INPUT_BYTES as u64))?;
    let scope = classify(&row);
    println!("{}", crate::orchestrate::route(&row, scope));
    Ok(())
}

#[derive(Clone, Copy)]
struct Metrics {
    requirements: f64,
    quality: f64,
    coverage: f64,
    fresh: f64,
    elapsed: f64,
    interventions: f64,
}

fn metrics(row: &Value) -> Option<Metrics> {
    if row["status"] != "answered" {
        return None;
    }
    let score = |key: &str| row[key].as_f64().filter(|x| (0. ..=100.).contains(x));
    let ms = |key: &str| row[key].as_f64().filter(|x| *x >= 0.);
    let elapsed = ms("activeMs")?
        + if row["boundary"]["verifyMs"].is_number() {
            0.
        } else {
            ms("verifyMs")?
        };
    if !elapsed.is_finite() {
        return None;
    }
    Some(Metrics {
        requirements: score("requirements")?,
        quality: score("quality")?,
        coverage: score("coverage")?,
        fresh: row["fresh"].as_u64()? as f64,
        elapsed,
        interventions: row["interventions"].as_u64()? as f64,
    })
}

impl Metrics {
    fn preserves(&self, baseline: &Self) -> bool {
        self.requirements >= baseline.requirements
            && self.quality >= baseline.quality
            && self.coverage >= baseline.coverage
    }
}

fn quota_pressure(i: &Input, family: &str) -> f64 {
    let Some(room) = i.room.get(family) else {
        return 0.;
    };
    let hours = i
        .reset_ms
        .get(family)
        .map_or(24., |ms| *ms as f64 / 3_600_000.);
    (1. - room / 20.).clamp(0., 1.) * hours.min(24.)
}

fn arm_pressure(i: &Input, arm: &Value) -> f64 {
    ["planner", "author", "reviewer"]
        .iter()
        .map(|role| {
            let pressure = quota_pressure(i, arm[role].as_str().unwrap_or(""));
            if *role == "reviewer" {
                pressure * arm["reviews"].as_u64().unwrap_or(0) as f64
            } else {
                pressure
            }
        })
        .sum()
}

fn steps(arm: &Value) -> String {
    let mut key = arm.clone();
    if let Some(fields) = key.as_object_mut() {
        fields.remove("mode");
    }
    key.to_string()
}

#[derive(Deserialize)]
struct Execution {
    strategy: String,
    local: bool,
    router: bool,
    units: usize,
    bucket: String,
    #[serde(default)]
    independent: bool,
}

// A verifier can authorize a delivery, but only a separate grade can qualify a
// strategy for promotion. Count distinct work items, not retries.
fn execution(i: &Input, e: &Execution, seats: &[&str]) -> Value {
    let Some(&planner) = seats
        .iter()
        .find(|s| i.lead.as_deref().is_none_or(|lead| lead == **s))
    else {
        return json!({"blocked":"cloud-expert-unavailable"});
    };
    let Some(&reviewer) = seats.iter().find(|s| **s != planner) else {
        return json!({"blocked":"independent-review-unavailable"});
    };
    let mut choices = vec![];
    if e.local {
        choices.push("local");
        if e.units > 1 {
            choices.push("split");
        }
        if e.router && e.units > 1 {
            choices.push("mixed");
        }
    }
    if e.router {
        choices.push("router");
    }
    if !i.dream {
        choices.push("cloud");
    }
    let scarce = quota_pressure(i, planner) > 0. || quota_pressure(i, reviewer) > 0.;
    let mut trials = BTreeMap::new();
    for row in &i.history {
        let policy = &row["center"];
        if policy["bucket"] != e.bucket
            || row["class"] != i.kind
            || policy["models"][0] != i.models[planner]
            || policy["models"][2] != i.models[reviewer]
        {
            continue;
        }
        if let (Some(id), Some(strategy)) = (row["caseId"].as_str(), policy["worker"].as_str()) {
            trials.insert((id, strategy), row);
        }
    }
    let mut candidates = Vec::new();
    let local_failures = trials
        .iter()
        .filter(|((_, s), row)| *s == "local" && failed_local_draft(row, e.units as u64))
        .count();
    for &strategy in &choices {
        if e.strategy != "adaptive" && e.strategy != strategy {
            continue;
        }
        let mut count = 0u64;
        let mut bad = 0;
        let mut observed = 0;
        let mut repairs = 0;
        let mut costs = (0u64, 0u64, 0u64, 0u64);
        let mut paired = 0;
        for ((id, s), row) in &trials {
            if *s != strategy {
                continue;
            }
            observed += 1;
            repairs += row["replaced"].as_u64().unwrap_or(0);
            if row["status"] == "answered" && row["quality"].is_null() {
                continue;
            }
            count += 1;
            if row["status"] != "answered"
                || row["quality"] != 100
                || row["coverage"] != 100
                || row["requirements"] != 100
            {
                bad += 1;
                continue;
            }
            let (Some(tokens), Some(fee), Some(ms)) = (
                row["subscriptionFresh"].as_u64(),
                row["costMicros"].as_u64(),
                row["activeMs"].as_u64(),
            ) else {
                bad += 1;
                continue;
            };
            if let Some(base) = trials.get(&(*id, "local")) {
                if base["status"] == "answered"
                    && base["quality"] == 100
                    && base["coverage"] == 100
                    && base["requirements"] == 100
                    && base["subscriptionFresh"]
                        .as_u64()
                        .is_some_and(|t| tokens < t)
                {
                    paired += 1;
                }
            }
            costs.0 += tokens;
            costs.1 += fee;
            costs.2 += row["replaced"].as_u64().unwrap_or(0);
            costs.3 += ms;
        }
        let partition = matches!(strategy, "split" | "mixed");
        if partition
            && e.strategy == "adaptive"
            && !e.independent
            && paired < 2
            && i.saved.as_ref().is_none_or(|p| p["worker"] != strategy)
        {
            continue;
        }
        let n = count.max(1);
        // Without evidence prefer local work. Failed routes yield to untried
        // alternatives. Dream deliberately explores the least observed next.
        let tier = if bad > 0 {
            2
        } else if count >= 2 {
            0
        } else {
            1
        };
        // A failed slice is not evidence against a whole local draft.
        let prefer_api = e.router && (scarce || local_failures >= 2 || !e.local);
        let key = if i.dream {
            (observed, 0, 0, 0, 0)
        } else if tier == 0 {
            (tier, costs.0 / n, costs.1 / n, costs.2 / n, costs.3 / n)
        } else {
            let rank = match strategy {
                "router" if prefer_api => 0,
                "local" => 1,
                "split" if e.independent && repairs == 0 => 1,
                "router" => 2,
                "cloud" => 3,
                _ => 4,
            };
            (tier, rank, repairs, observed, 0)
        };
        candidates.push((key, strategy, observed));
    }
    candidates.sort_by_key(|c| c.0);
    let Some(&(_, mut worker, count)) = candidates.first() else {
        return json!({"blocked":"execution-route-unavailable"});
    };
    if let Some(saved) = &i.saved {
        let route = saved["worker"].as_str().unwrap_or("");
        if !candidates.iter().any(|c| c.1 == route) {
            return json!({"blocked":"saved-policy-ineligible"});
        }
        worker = route;
    }
    let split = if worker == "split" || worker == "mixed" {
        e.units.div_ceil(2)
    } else {
        e.units
    };
    let choice = json!({"mode":"E","worker":worker,"split":split,"bucket":e.bucket,
        "planner":planner,"author":planner,"reviewer":reviewer,"paper":false,"prep":"read",
        "repair":"author","reviews":1,"models":[i.models[planner],i.models[planner],i.models[reviewer]]});
    if i.saved.as_ref().is_some_and(|s| s != &choice) {
        return json!({"blocked":"saved-policy-ineligible"});
    }
    let verification =
        crate::review::choose(&i.history, i.case_id.as_deref(), &i.kind, &choice, i.dream);
    json!({"choice":choice,"verification":verification,"matched":count,"next":candidates.iter().filter(|c|c.1!=worker).min_by_key(|c|c.2).map(|c|c.1)})
}

fn plan(i: &Input) -> Value {
    let paper = i.paper || paper_kind(&i.kind);
    let mut seats = if paper {
        vec!["openai"]
    } else if i.kind.starts_with("plan") && !i.complex && !i.review {
        vec!["anthropic", "openai", "google"]
    } else {
        vec!["openai", "google", "anthropic"]
    };
    seats.retain(|s| {
        i.room.get(*s).is_some_and(|n| *n > 0.)
            && i.models.get(*s).is_some_and(|model| {
                let id = model.to_lowercase();
                !id.contains("astra")
                    && !id.contains("fable")
                    && !id.starts_with("openrouter/")
                    && (!paper || id.starts_with("openai-codex/"))
            })
    });
    if seats.is_empty() {
        return json!({"blocked":if paper{"paper-gpt-unavailable"}else{"cloud-expert-unavailable"}});
    }
    // A required reviewer cannot disappear when quota gets low.
    seats.sort_by(|a, b| {
        let low = |s: &str| i.room[s] < 5.;
        low(a).cmp(&low(b)).then_with(|| {
            if low(a) && low(b) {
                quota_pressure(i, a).total_cmp(&quota_pressure(i, b))
            } else {
                std::cmp::Ordering::Equal
            }
        })
    });
    if let Some(e) = &i.execution {
        if paper {
            return json!({"blocked":"paper-gpt-only"});
        }
        return execution(i, e, &seats);
    }
    let mut arms = vec![];
    let staged =
        i.complex || i.kind.starts_with("code") || i.kind.starts_with("research") || i.review;
    for mode in if staged { ["F", "E"] } else { ["E", "F"] } {
        if matches!(i.mode.as_str(), "E" | "F") && i.mode != mode {
            continue;
        }
        for &author in &seats {
            if i.lead.as_ref().is_some_and(|s| s != author) {
                continue;
            }
            let reviewed =
                !i.write && (paper || mode == "F" || i.review || i.kind.starts_with("code"));
            let reviewers = if !reviewed {
                vec![""]
            } else if paper {
                vec!["openai"]
            } else {
                seats.iter().copied().filter(|&s| s != author).collect()
            };
            for reviewer in reviewers {
                let mut planners = vec![""];
                if mode == "F" && staged {
                    if paper {
                        planners = vec!["openai"];
                    } else if author != "anthropic"
                        && reviewer != "anthropic"
                        && seats.contains(&"anthropic")
                    {
                        planners.push("anthropic");
                        if i.room["anthropic"] >= 5. {
                            planners.reverse();
                        }
                    }
                }
                for planner in planners {
                    for prep in ["read", "focused"] {
                        if (!i.has_sources || i.kind.ends_with("-long")) && prep == "focused" {
                            continue;
                        }
                        for reviews in if reviewed { 1..=2 } else { 0..=0 } {
                            let mut arm = json!({"mode":mode,"paper":paper,"planner":planner,"author":author,"reviewer":reviewer,"prep":prep,
                                "repair":"author","reviews":reviews,"models":[i.models.get(planner),i.models.get(author),i.models.get(reviewer)]});
                            if i.write {
                                arm["write"] = json!(true);
                            }
                            arms.push(arm.clone());
                            if reviewed && !planner.is_empty() {
                                arm["repair"] = json!("planner");
                                arms.push(arm);
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(saved) = &i.saved {
        return if arms.contains(saved) {
            json!({"choice":saved,"resumed":true})
        } else {
            json!({"blocked":"saved-policy-ineligible"})
        };
    }
    if arms.is_empty() {
        return json!({"blocked":"independent-review-unavailable"});
    }
    // A mode label alone does not change the executed work, so it cannot justify another run.
    // A staged baseline stays first. Label a cheaper, planner-free alternative E
    // when both modes would perform the very same steps.
    if !arms[0]["planner"].as_str().unwrap_or("").is_empty() && i.mode != "F" {
        let single: BTreeSet<_> = arms
            .iter()
            .filter(|a| a["mode"] == "E")
            .map(steps)
            .collect();
        arms.retain(|arm| arm["mode"] == "E" || !single.contains(&steps(arm)));
    }
    let mut equivalents = BTreeSet::new();
    arms.retain(|arm| equivalents.insert(steps(arm)));
    let base = &arms[0];
    let mut best = base;
    let mut gain = (0., 0., 0., 0., 0., 0., 0.);
    let mut pending = vec![];
    let mut seen = BTreeMap::new();
    for row in &i.history {
        if row["class"] == i.kind && row["status"].is_string() {
            if let Some(case) = row["caseId"].as_str() {
                // Latest status is authoritative. Unknown or incomplete receipts cannot win.
                let measured = metrics(row);
                if measured.is_some() || row["status"] != "answered" {
                    seen.insert((case, steps(&row["center"])), measured);
                }
            }
        }
    }
    let key = steps(base);
    let mut matched = 0;
    for arm in &arms[1..] {
        let candidate_key = steps(arm);
        let mut pairs = Vec::new();
        let mut failed = false;
        for ((case, baseline), control) in &seen {
            if baseline != &key {
                continue;
            }
            let Some(control) = control else { continue };
            if let Some(candidate) = seen.get(&(*case, candidate_key.clone())) {
                if let Some(candidate) = candidate {
                    pairs.push((*control, *candidate));
                } else {
                    failed = true;
                }
            }
        }
        if failed
            || pairs
                .iter()
                .any(|(x, y)| !y.preserves(x) || y.fresh > x.fresh)
        {
            continue;
        }
        if pairs.is_empty() {
            if !i
                .case_id
                .as_ref()
                .is_some_and(|case| seen.contains_key(&(case.as_str(), candidate_key)))
            {
                pending.push(arm);
            }
            continue;
        }
        let n = pairs.len() as f64;
        let mut saving = (
            0.,
            0.,
            0.,
            0.,
            arm_pressure(i, base) - arm_pressure(i, arm),
            0.,
            0.,
        );
        for (x, y) in &pairs {
            saving.0 += (y.requirements - x.requirements) / n;
            saving.1 += (y.quality - x.quality) / n;
            saving.2 += (y.coverage - x.coverage) / n;
            saving.3 += (x.fresh - y.fresh) / n;
            saving.5 += (x.elapsed - y.elapsed) / n;
            saving.6 += (x.interventions - y.interventions) / n;
        }
        if saving > gain {
            best = arm;
            gain = saving;
            matched = pairs.len();
        }
    }
    // Isolated Dream runs only. Change one dimension first, then try combinations.
    pending.sort_by_key(|a| {
        let differences = ["planner", "author", "reviewer", "prep", "repair", "reviews"]
            .iter()
            .filter(|&&k| a[k] != base[k])
            .count();
        let key = steps(a);
        let observed = seen
            .keys()
            .filter(|(_, candidate)| candidate == &key)
            .count();
        (observed, differences)
    });
    let challenger = pending
        .iter()
        .find(|a| a["mode"] != base["mode"])
        .or(pending.first());
    if i.dream && challenger.is_none() {
        return json!({"blocked":"exploration-complete"});
    }
    json!({"choice":if i.dream{*challenger.unwrap()}else{best},"next":challenger,"matched":matched,"untried":pending.len()})
}
// Positions are one-based. Never reconstruct an array from a model's paraphrase.
fn correct(input: &Value) -> Option<Value> {
    let mut values = input["candidate"].as_array()?.clone();
    let mut seen = std::collections::BTreeSet::new();
    for change in input["changes"].as_array()? {
        let [index, value] = change.as_array()?.as_slice() else {
            return None;
        };
        let at = usize::try_from(index.as_u64()?).ok()?.checked_sub(1)?;
        if !seen.insert(at) || value.is_array() || value.is_object() {
            return None;
        }
        *values.get_mut(at)? = value.clone();
    }
    if seen.is_empty() {
        return None;
    }
    Some(Value::Array(values))
}
// Include all operands and dependents of an edited field, even across chains.
// Unknown dependencies require reviewing the whole answer.
fn review_scope(input: &Value, len: usize) -> Option<BTreeSet<usize>> {
    let mut focus = BTreeSet::new();
    for n in input["related"]
        .as_array()?
        .iter()
        .chain(input["changes"].as_array()?.iter().map(|p| &p[0]))
    {
        let pos = usize::try_from(n.as_u64()?).ok()?;
        if !(1..=len).contains(&pos) {
            return None;
        }
        focus.insert(pos);
    }
    let mut groups = Vec::new();
    if let Some(links) = input["groups"].as_array() {
        for link in links {
            let mut positions = Vec::new();
            for value in link.as_array()? {
                let n = usize::try_from(value.as_u64()?).ok()?;
                if !(1..=len).contains(&n) {
                    return None;
                }
                positions.push(n);
            }
            groups.push(positions);
        }
    }
    for expr in input["question"]
        .as_str()?
        .split_whitespace()
        .filter(|s| s.contains('#') && s.contains('='))
    {
        let fields = expr
            .split(['=', '+', '-'])
            .map(|s| s.strip_prefix('#')?.parse::<usize>().ok())
            .collect::<Option<Vec<_>>>()?;
        if fields.iter().any(|n| !(1..=len).contains(n)) {
            return None;
        }
        groups.push(fields);
    }
    loop {
        let size = focus.len();
        for fields in &groups {
            if fields.iter().any(|n| focus.contains(n)) {
                focus.extend(fields);
            }
        }
        if size == focus.len() {
            return Some(focus);
        }
    }
}

pub fn fix() -> Result<(), Box<dyn std::error::Error>> {
    let input: Value = serde_json::from_reader(io::stdin().take(MAX_INPUT_BYTES as u64))?;
    let output = correct(&input).map(|values| {
        if input.get("question").is_none() {
            return values;
        }
        let scope = review_scope(&input, values.as_array().unwrap().len());
        json!({"values":values,"scope":scope})
    });
    println!("{}", output.unwrap_or(Value::Null));
    Ok(())
}
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let i: Input = serde_json::from_reader(io::stdin().take(MAX_INPUT_BYTES as u64))?;
    println!("{}", plan(&i));
    Ok(())
}
fn failed_local_draft(row: &Value, units: u64) -> bool {
    let boundary = &row["boundary"];
    let fields = boundary["units"].as_u64().unwrap_or(units).max(1);
    boundary["takeovers"].as_u64().is_some_and(|n| n >= fields)
        || boundary["issues"].as_array().is_some_and(|issues| {
            issues.iter().any(|issue| {
                issue["actor"] == "local"
                    && issue["cause"] == "content"
                    && issue["positions"]
                        .as_array()
                        .is_some_and(|p| p.len() as u64 >= fields)
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn execution_requires_review_and_learns_where_local_work_breaks() {
        let mut i = input();
        i.execution = Some(Execution {
            strategy: "adaptive".into(),
            units: 5,
            bucket: "fields".into(),
            local: true,
            router: true,
            independent: false,
        });
        i.complex = true;
        let base = plan(&i)["choice"].clone();
        assert_eq!(base["worker"], "local");
        assert_ne!(base["planner"], base["reviewer"]);
        i.history.push(
            json!({"class":"code","caseId":"one","center":base,"status":"answered","replaced":1}),
        );
        assert_eq!(plan(&i)["choice"]["worker"], "local");
        i.execution.as_mut().unwrap().independent = true;
        let split = plan(&i)["choice"].clone();
        assert_eq!(split["worker"], "split");
        assert_eq!(split["split"], 3);
        i.history
            .push(json!({"class":"code","caseId":"two","center":split,"status":"answered"}));
        i.dream = true;
        assert_eq!(plan(&i)["choice"]["worker"], "mixed");
        i.dream = false;
        for (strategy, quality, tokens) in
            [("local", 100, 500), ("router", 80, 10), ("mixed", 100, 300)]
        {
            for id in ["a", "b"] {
                let mut p = base.clone();
                p["worker"] = json!(strategy);
                i.history.push(json!({"class":"code","caseId":id,"center":p,"status":"answered","quality":quality,
                    "requirements":100,"coverage":100,"subscriptionFresh":tokens,"costMicros":50,"activeMs":8000}));
            }
        }
        assert_eq!(plan(&i)["choice"]["worker"], "mixed");
        i.execution.as_mut().unwrap().router = false;
        assert_eq!(plan(&i)["choice"]["worker"], "local");
        i.room.retain(|k, _| k == "openai");
        assert_eq!(plan(&i)["blocked"], "independent-review-unavailable");
        i.paper = true;
        i.models
            .insert("openai".into(), "openai-codex/sol:medium".into());
        assert_eq!(plan(&i)["blocked"], "paper-gpt-only");
    }
    #[test]
    fn review_covers_dependent_fields() {
        let mut row = json!({"question":"#5=#4-#3 #4=#1+#2","changes":[[1,6]],"related":[7]});
        assert_eq!(
            review_scope(&row, 7),
            Some(BTreeSet::from([1, 2, 3, 4, 5, 7]))
        );
        row["related"] = Value::Null;
        assert_eq!(review_scope(&row, 7), None);
    }
    #[test]
    fn partial_takeover_and_review_failure_do_not_count_as_failed_local_draft() {
        let mut row = json!({"status":"blocked","boundary":{"units":4,"takeovers":1,
            "issues":[{"stage":"review","cause":"unconfirmed","actor":"reviewer"}]}});
        assert!(!failed_local_draft(&row, 4));
        row["boundary"]["takeovers"] = json!(4);
        assert!(failed_local_draft(&row, 4));
        row["boundary"]["takeovers"] = json!(0);
        row["boundary"]["issues"] = json!([{"stage":"review",
            "cause":"content","actor":"local","positions":[1,2,3,4]}]);
        assert!(failed_local_draft(&row, 4));
    }
    #[test]
    fn routing_respects_capacity_and_repeated_takeovers() {
        let mut i = input();
        i.execution = Some(Execution {
            strategy: "adaptive".into(),
            units: 4,
            bucket: "fields".into(),
            local: true,
            router: true,
            independent: false,
        });
        let p = plan(&i)["choice"].clone();
        for id in ["a", "b"] {
            i.history.push(json!({"class":"code","caseId":id,"center":p,"status":"answered","boundary":{"takeovers":4}}));
        }
        assert_eq!(plan(&i)["choice"]["worker"], "router");
        i.history.clear();
        i.room.insert("openai".into(), 12.);
        assert_eq!(plan(&i)["choice"]["worker"], "router");
        i.execution.as_mut().unwrap().router = false;
        assert_eq!(plan(&i)["choice"]["worker"], "local");
        i.execution.as_mut().unwrap().local = false;
        assert_eq!(plan(&i)["choice"]["worker"], "cloud");
        i.execution.as_mut().unwrap().router = true;
        assert_eq!(plan(&i)["choice"]["worker"], "router");
    }
    #[test]
    fn positional_correction() {
        let row = json!({"candidate":[2,8,1,false],"changes":[[2,9],[3,0]]});
        assert_eq!(correct(&row), Some(json!([2, 9, 0, false])));
        for changes in [json!([[0, 0]]), json!([[5, 0]]), json!([[1, 0], [1, 1]])] {
            assert!(correct(&json!({"candidate":row["candidate"],"changes":changes})).is_none());
        }
    }
    fn input() -> Input {
        serde_json::from_value(json!({"kind":"code","room":{"openai":45,"google":40,"anthropic":10},"models":{"openai":"g","google":"j","anthropic":"c"}})).unwrap()
    }
    #[test]
    fn quotas_and_independence() {
        let mut i = input();
        assert_eq!(plan(&i)["choice"]["planner"], "anthropic");
        i.room.insert("anthropic".into(), 0.);
        assert_eq!(plan(&i)["choice"]["planner"], "");
        i.room.insert("openai".into(), 0.);
        assert!(plan(&i)["blocked"].is_string());
        i.room.insert("google".into(), 0.);
        assert!(plan(&i)["blocked"].is_string());
    }
    #[test]
    fn scoped_policy_survives_dream_resume_and_exhaustion() {
        assert_eq!(
            classify(&json!({"message":"修改消融實驗的程式"}))["paper"],
            true
        );
        assert_eq!(
            classify(&json!({"message":"繼續改","inherited":true}))["paper"],
            true
        );
        assert_eq!(classify(&json!({"message":"規劃旅程"}))["paper"], false);
        let mut i = input();
        i.models
            .insert("openai".into(), "openai-codex/sol@latest:medium".into());
        let old = plan(&i)["choice"].clone();
        i.paper = true;
        for dream in [false, true] {
            i.dream = dream;
            let p = plan(&i);
            assert_eq!(p["choice"]["author"], "openai");
            assert_eq!(p["choice"]["reviewer"], "openai");
            assert!(!p.to_string().contains("anthropic"));
            assert!(!p.to_string().contains("google"));
        }
        i.saved = Some(old);
        assert_eq!(plan(&i)["blocked"], "saved-policy-ineligible");
        i.saved = None;
        i.models
            .insert("openai".into(), "openai-codex/astra@latest:xhigh".into());
        assert_eq!(plan(&i)["blocked"], "paper-gpt-unavailable");
        i.models
            .insert("openai".into(), "openai-codex/sol@latest".into());
        i.room.insert("openai".into(), 0.);
        assert_eq!(plan(&i)["blocked"], "paper-gpt-unavailable");
    }
    #[test]
    fn simple_plan_uses_one_temporary_expert() {
        let mut i = input();
        i.kind = "plan".into();
        let p = plan(&i);
        assert_eq!(p["choice"]["mode"], "E");
        assert_eq!(p["choice"]["author"], "anthropic");
        assert_eq!(p["choice"]["reviews"], 0);
        assert_eq!(p["next"]["mode"], "F");
        i.mode = "F".into();
        assert_eq!(plan(&i)["choice"]["mode"], "F");
    }
    #[test]
    fn write_uses_host_review_and_no_source_preparation_branch() {
        let mut i = input();
        i.paper = true;
        i.write = true;
        i.has_sources = false;
        i.models
            .insert("openai".into(), "openai-codex/sol@latest:medium".into());
        let result = plan(&i);
        for choice in [&result["choice"], &result["next"]] {
            assert_eq!(choice["author"], "openai");
            assert_eq!(choice["reviewer"], "");
            assert_eq!(choice["reviews"], 0);
            assert_eq!(choice["prep"], "read");
            assert_eq!(choice["write"], true);
        }
        assert_eq!(result["untried"], 1);
    }

    #[test]
    fn a_mode_label_alone_does_not_create_another_arm() {
        let mut i = input();
        i.kind = "plan".into();
        i.review = true;
        i.has_sources = false;
        i.room.insert("google".into(), 0.);
        let result = plan(&i);
        assert_eq!(result["choice"]["mode"], "F");
        assert_eq!(result["untried"], 3);
    }

    #[test]
    fn chooses_quota_reset_and_manual_effort_with_equal_quality_and_tokens() {
        let mut i = input();
        i.kind = "plan".into();
        i.has_sources = false;
        i.room = [("openai".into(), 2.), ("anthropic".into(), 2.)].into();
        i.reset_ms = [("openai".into(), 1000), ("anthropic".into(), 900000)].into();
        // Both seats are near reserve. The one with the nearest reset is the baseline.
        let result = plan(&i);
        assert_eq!(result["choice"]["author"], "openai");

        i.room.insert("openai".into(), 45.);
        i.room.insert("anthropic".into(), 40.);
        i.mode = "E".into();
        let result = plan(&i);
        let b = &result["choice"];
        let a = &result["next"];
        i.history = vec![
            json!({"class":"plan","caseId":"one","center":b,"status":"answered","requirements":100,"quality":100,"coverage":100,"fresh":200,"activeMs":200,"verifyMs":0,"interventions":1,"loadMs":0}),
            json!({"class":"plan","caseId":"one","center":a,"status":"answered","requirements":100,"quality":100,"coverage":100,"fresh":200,"activeMs":200,"verifyMs":0,"interventions":0,"loadMs":9000}),
        ];
        assert_eq!(plan(&i)["choice"], *a);
    }

    #[test]
    fn quality_and_verification_cost() {
        let mut i = input();
        let p = plan(&i);
        let b = &p["choice"];
        let a = &p["next"];
        i.dream = true;
        assert_eq!(plan(&i)["choice"], *a);
        i.dream = false;
        i.history = vec![
            json!({"class":"code","caseId":"a","center":b,"status":"answered","requirements":100,"quality":100,"coverage":100,"fresh":200,"activeMs":200,"verifyMs":0,"interventions":0}),
            json!({"class":"code","caseId":"a","center":a,"status":"answered","requirements":100,"quality":90,"coverage":100,"fresh":100,"activeMs":200,"verifyMs":0,"interventions":0}),
        ];
        assert_eq!(plan(&i)["choice"], *b);
        i.history[1]["quality"] = json!(100);
        i.history[1]["requirements"] = json!(99);
        assert_eq!(plan(&i)["choice"], *b);
        i.history[1]["requirements"] = json!(100);
        i.history[1]["coverage"] = json!(99);
        assert_eq!(plan(&i)["choice"], *b);
        i.history[1]["coverage"] = Value::Null;
        assert_eq!(plan(&i)["choice"], *b);
        i.history[1]["coverage"] = json!(100);
        i.history[1]["status"] = json!("failed");
        assert_eq!(plan(&i)["choice"], *b);
        i.history[1]["status"] = json!("answered");
        assert_eq!(plan(&i)["choice"], *a);
        let mut old = i.history[1].clone();
        old.as_object_mut().unwrap().remove("coverage");
        i.history.push(old);
        assert_eq!(plan(&i)["choice"], *a);
        i.history.pop();
        i.history[1]["verifyMs"] = json!(12000);
        assert_eq!(plan(&i)["choice"], *a);
        i.history[1]["fresh"] = json!(200);
        // With token usage equal, saving a scarce planner seat precedes time.
        assert_eq!(plan(&i)["choice"], *a);
        i.room.insert("anthropic".into(), 45.);
        // When all quotas are plentiful the slower verification loses.
        assert_eq!(plan(&i)["choice"], *b);
        i.history[1]["fresh"] = json!(100);
        i.history[1]["caseId"] = json!("other");
        assert_eq!(plan(&i)["choice"], *b);
    }
}
