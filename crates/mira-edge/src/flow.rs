use crate::{Source, MAX_INPUT_BYTES};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Read},
};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Gpu {
    pub ready: bool,
    #[serde(default)]
    paused: bool,
    free_vram_mi_b: u64,
    free_ram_mi_b: u64,
    gpu_busy_percent: u64,
}

impl Gpu {
    pub fn available(&self) -> bool {
        !self.paused
            && self.gpu_busy_percent < 35
            && (self.ready || (self.free_vram_mi_b >= 18500 && self.free_ram_mi_b >= 24576))
    }
}

#[derive(Deserialize, serde::Serialize, Copy, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Forecast {
    wall_ms: f64,
    fresh: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Trial {
    case_id: String,
    class: String,
    route: String,
    quality: u32,
    wall_ms: u64,
    fresh: Option<u64>,
    forecast: Option<Forecast>,
    warm: Option<bool>,
    bytes: Option<usize>,
    #[serde(default)]
    partial: bool,
    #[serde(default)]
    cost_micros: u64,
}

#[derive(Deserialize)]
struct Input {
    message: String,
    sources: Vec<Source>,
    #[serde(default)]
    gpu: Option<Gpu>,
    #[serde(default)]
    free: bool,
    #[serde(default)]
    paid: bool,
    #[serde(default)]
    trials: Vec<Trial>,
    #[serde(default)]
    force: String,
    headroom: Option<f64>,
    band: Option<f64>,
    pace: Option<f64>,
    #[serde(default)]
    costs: Value,
    #[serde(default)]
    strategy: String,
    #[serde(default)]
    shared: Vec<Trial>,
}

// Use prior out-of-sample errors, not this turn's result. Shrink toward no correction
// with two neutral observations so one slow network call cannot double the estimate.
fn correction<'a>(samples: impl Iterator<Item = &'a Trial>) -> (f64, f64) {
    let mut ms = (2., 2.);
    let mut tokens = (2., 2.);
    for row in samples {
        if let Some(p) = row.forecast {
            if p.wall_ms > 0. {
                ms.0 += (row.wall_ms as f64 / p.wall_ms).clamp(0.5, 2.);
                ms.1 += 1.;
            }
            if let (Some(actual), Some(predicted)) = (row.fresh, p.fresh.filter(|n| *n > 0.)) {
                tokens.0 += (actual as f64 / predicted).clamp(0.5, 2.);
                tokens.1 += 1.;
            }
        }
    }
    (ms.0 / ms.1, tokens.0 / tokens.1)
}

// Compare each candidate with Rust on matching tasks. Never treat cached or local tokens as
// paid subscription use. The owner’s reserve is enforced separately by the host.
fn choose<'a>(
    input: &Input,
    class: &str,
    bytes: usize,
    allowed: &[&'a str],
) -> (&'a str, usize, Value) {
    let mut rows = BTreeMap::new();
    for t in &input.trials {
        if t.class == class
            && t.quality <= 100
            && t.bytes
                .is_none_or(|b| b.max(bytes) <= 3 * b.min(bytes).max(1))
        {
            rows.insert((t.route.as_str(), t.case_id.as_str()), t);
        }
    }
    // Percentage points per hour until the limiting window resets. An elapsed
    // reset is not a fresh observation and never overrides the host admission gate.
    let pace = input.pace;
    let scarce = input
        .headroom
        .is_some_and(|h| h <= input.band.unwrap_or(20.))
        || pace.is_some_and(|p| p < 0.5);
    let warm = input.gpu.as_ref().is_some_and(|g| g.ready);
    let baseline: Vec<_> = rows
        .values()
        .copied()
        .filter(|r| r.route == "rust")
        .collect();
    let (rust_ms, rust_tokens) = correction(baseline.iter().copied());
    let known: Vec<_> = baseline.iter().filter_map(|r| r.fresh).collect();
    let mut forecast = (!baseline.is_empty()).then(|| Forecast {
        wall_ms: (baseline.iter().map(|r| r.wall_ms as f64).sum::<f64>() * rust_ms
            / baseline.len() as f64)
            .round(),
        fresh: (!known.is_empty()).then(|| {
            (known.iter().map(|&n| n as f64).sum::<f64>() * rust_tokens / known.len() as f64)
                .round()
        }),
    });
    let mut best = "rust";
    let mut support = 0;
    let mut best_score = 0.;
    let mut estimates = BTreeMap::new();
    for &route in allowed.iter().filter(|r| **r != "rust") {
        let mut pairs: Vec<_> = rows
            .iter()
            .filter(|((r, _), _)| *r == route)
            .filter_map(|((_, id), &a)| rows.get(&("rust", *id)).map(|&b| (a, b)))
            .collect();
        let matched = pairs.len();
        let mut borrowed = false;
        // Borrow paired relative savings only from clearly separated profiles.
        // Never spend money or initiate a cold load on transferred evidence alone.
        if matched < 2
            && route == "local"
            && warm
            && scarce
            && pairs.iter().all(|(a, b)| a.quality >= b.quality)
        {
            let mut common = BTreeMap::new();
            for row in &input.shared {
                if row.class == class
                    && row
                        .bytes
                        .is_some_and(|b| b.max(bytes) <= 3 * b.min(bytes).max(1))
                {
                    common.insert((row.route.as_str(), row.case_id.as_str()), row);
                }
            }
            let transfers: Vec<_> = common
                .iter()
                .filter(|((r, _), _)| *r == "local")
                .filter_map(|((_, id), &a)| common.get(&("rust", *id)).map(|&b| (a, b)))
                .collect();
            if transfers.len() >= 2
                && transfers
                    .iter()
                    .all(|(a, b)| a.quality >= b.quality && !a.partial)
            {
                pairs.extend(transfers);
                borrowed = true;
            }
        }
        if pairs.len() < 2 || pairs.iter().any(|(a, b)| a.quality < b.quality) {
            estimates.insert(route,json!({"matched":matched,"reason":if matched<2 {"insufficient"}else{"quality-loss"}}));
            continue;
        }
        if route == "local" {
            pairs.retain(|(a, _)| a.warm == Some(warm));
        }
        if pairs.is_empty() {
            estimates.insert(
                route,
                json!({"matched":matched,"reason":"different-gpu-state"}),
            );
            continue;
        }
        let mut base_ms = 0.;
        let mut saved_ms = 0.;
        let mut base_tokens = 0.;
        let mut saved_tokens = 0.;
        let mut fresh_pairs = 0;
        let mut cost = 0.;
        let mut gain = 0.;
        let mut partial = 0;
        let (ms_factor, token_factor) = correction(pairs.iter().map(|&(a, _)| a));
        for (a, b) in &pairs {
            base_ms += b.wall_ms as f64 * rust_ms;
            saved_ms += b.wall_ms as f64 * rust_ms - a.wall_ms as f64 * ms_factor;
            if let (Some(x), Some(y)) = (a.fresh, b.fresh) {
                fresh_pairs += 1;
                base_tokens += y as f64 * rust_tokens;
                saved_tokens += y as f64 * rust_tokens - x as f64 * token_factor;
            }
            cost += a.cost_micros as f64 - b.cost_micros as f64;
            gain += (a.quality - b.quality) as f64;
            partial += usize::from(a.partial);
        }
        let n = pairs.len() as f64;
        // The selector alone is a lower bound on this route's latency, independent of the host model.
        let floor = input.costs[route]["ms"].as_f64().unwrap_or(0.);
        saved_ms = saved_ms.min(base_ms - floor * n);
        let time = saved_ms / base_ms.max(1.);
        let tokens = saved_tokens / base_tokens.max(1.);
        // Cold start is reported separately. Never infer savings from missing receipts.
        let useful = fresh_pairs == pairs.len() && tokens > 0.;
        let score = tokens * if scarce { 4.0 } else { 2.0 } + time.clamp(-1., 1.) * 0.1
            - cost / (20000. * n)
            - partial as f64 / n;
        let eligible = (!borrowed || (tokens >= 0.10 && cost <= 0.))
            && cost <= 20000. * n
            && pairs.iter().any(|(a, _)| a.quality > 0)
            && (gain > 0.
                || (partial == 0
                    && ((useful && cost <= 0.)
                        || (fresh_pairs == pairs.len()
                            && saved_tokens == 0.
                            && saved_ms > 0.
                            && cost <= 0.)
                        || (useful && score > 0. && (saved_ms >= 0. || scarce)))));
        estimates.insert(route,json!({"matched":matched,"transferred":borrowed,"comparable":pairs.len(),"savedMs":(saved_ms/n).round(),
          "freshPairs":fresh_pairs,"savedFresh":if fresh_pairs>0{Some((saved_tokens/fresh_pairs as f64).round())}else{None},"costMicros":(cost/n).ceil(),
          "partial":partial,"qualityGain":gain/n,"nodeCost":input.costs[route],"eligible":eligible}));
        let rank = if gain > 0. {
            10. + gain / n
        } else if useful {
            1. + score.max(0.)
        } else {
            score
        };
        let rank = if borrowed { rank * 0.5 } else { rank };
        if eligible && rank > best_score {
            best = route;
            support = pairs.len();
            best_score = rank;
            forecast = (!borrowed).then(|| Forecast {
                wall_ms: ((base_ms - saved_ms) / n).round(),
                fresh: (fresh_pairs > 0)
                    .then(|| ((base_tokens - saved_tokens) / fresh_pairs as f64).round()),
            });
        }
    }
    (
        best,
        support,
        json!({"conserve":scarce,"pointsPerHour":pace,"candidates":estimates,"forecast":forecast,"rustFactors":[rust_ms,rust_tokens]}),
    )
}

pub(crate) fn terms(text: &str) -> BTreeSet<String> {
    let lower = text.to_lowercase();
    let mut keys: BTreeSet<_> = lower
        .split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-' | '.'))
        .map(|s| s.trim_matches(&['.', '-', '_'][..]))
        .filter(|s| s.len() >= 2 && s.len() <= 96)
        .take(48)
        .map(String::from)
        .collect();
    for word in lower.split(|c: char| !('\u{3400}'..='\u{9fff}').contains(&c)) {
        let chars: Vec<_> = word.chars().collect();
        for pair in chars.windows(2).chain(chars.windows(4)) {
            if keys.len() >= 256 {
                break;
            }
            keys.insert(pair.iter().collect());
        }
    }
    keys
}

// Include short files intact. For a long document keep headings and the highest
// scoring original lines with stable one-based references, never model summaries.
fn packet(sources: &[Source], text: &str, literal: bool, strategy: &str) -> (Value, Value) {
    let keys = terms(text);
    // Let small files donate unused space. Include table boundaries even when a row has no keywords.
    let budget = if strategy == "focused" { 8000 } else { 12000 };
    let share = budget / sources.len().max(1);
    let sizes: Vec<_> = sources
        .iter()
        .map(|s| s.content.len() + 12 * s.content.lines().count())
        .collect();
    let large = sizes.iter().filter(|&&len| len > share).count();
    let spare: usize = sizes.iter().map(|&len| share.saturating_sub(len)).sum();
    let end_requested = [
        "最後",
        "末筆",
        "末行",
        "末列",
        "latest",
        "last row",
        "final row",
    ]
    .iter()
    .any(|k| text.contains(k));
    let extract = |(s, len): (&Source, usize)| -> Value {
        let cap = if literal || len <= share {
            share
        } else {
            share + spare / large.max(1)
        };
        let csv = s.path.ends_with(".csv");
        let json_plan = if !literal && s.path.ends_with(".json") {
            crate::records::explore(&s.content, text, cap)
        } else {
            None
        };
        if let Some((ref facts, ref trace)) = json_plan {
            if facts["complete"] == true {
                let mut item = facts.clone();
                item["_representation"] = trace.clone();
                item["path"] = json!(s.path);
                item["partial"] = json!(false);
                return item;
            }
        }
        let code = s.path.ends_with(".txt") && s.content.contains("def ");
        let all: Vec<_> = s.content.lines().collect();
        let mut hits = Vec::new();
        let total = all.len();
        let mut matching = 0;
        let needle = text.to_lowercase();
        for (n, &line) in all.iter().enumerate() {
            let l = line.to_lowercase();
            let score = if literal {
                usize::from(l.contains(&needle))
            } else {
                let mut value: usize = keys
                    .iter()
                    .filter(|k| l.contains(k.as_str()))
                    .filter(|k| {
                        !csv || !k.bytes().all(|b| b.is_ascii_digit())
                            || l.split(',').any(|v| v.trim() == k.as_str())
                    })
                    .map(|k| {
                        if !k.is_ascii() && k.len() >= 12 {
                            36
                        } else if k.is_ascii() && !k.bytes().all(|b| b.is_ascii_digit()) {
                            k.len().min(20) * 3
                        } else {
                            k.len().min(20)
                        }
                    })
                    .sum();
                if csv && n > 0 {
                    if l.split(',').any(|v| v.len() >= 3 && keys.contains(v)) {
                        value += 100;
                    }
                    if end_requested && n + 1 == all.len() {
                        value += 200;
                    }
                }
                if l.starts_with('|') && value >= 12 {
                    value += 20;
                }
                // Short, dense evidence such as list entries and table rows competes
                // with paragraphs that contain many generic terms.
                if !csv && value >= 12 && l.len() < 240 {
                    value += 12;
                }
                if code
                    && !l.trim().is_empty()
                    && (n < 24 || line.contains(" = ") || l.starts_with("def "))
                {
                    value += 3;
                }
                value
            };
            if score > 0 {
                matching += 1
            }
            if !literal && !csv && score >= 16 {
                // Nearby headings and adjacent table values often carry units and qualifiers.
                for i in n.saturating_sub(2)..=(n + 2).min(all.len() - 1) {
                    if i != n && !all[i].trim().is_empty() {
                        let table = line.starts_with('|') && all[i].starts_with('|');
                        hits.push((if table { score - 1 } else { score / 2 }, i + 1, all[i]));
                    }
                }
            }
            if score > 0 || (!literal && (n == 0 || len <= cap)) {
                hits.push((
                    if n == 0 && !literal {
                        usize::MAX
                    } else {
                        score
                    },
                    n + 1,
                    line,
                ));
            }
        }
        if !literal && csv && len > cap && hits.iter().any(|&(score, n, _)| n > 1 && score >= 100) {
            // Suppress incidental bare numbers when there is a stronger match in a large table.
            hits.retain(|&(score, _, _)| score >= 5);
        }
        hits.sort_by_key(|&(score, n, _)| (std::cmp::Reverse(score), n));
        let mut size = 0;
        let mut lines = BTreeMap::new();
        for (_, n, line) in hits {
            if lines.contains_key(&n) || size + line.len() + 12 > cap {
                continue;
            }
            size += line.len() + 12;
            lines.insert(n, line);
        }
        let count = lines.len();
        let lines: Vec<_> = lines.into_iter().map(|(n, t)| json!([n, t])).collect();
        let mut item = json!({"path":s.path,"lines":lines,"total":total,"matches":matching,
                          "partial":count<if literal {matching}else{total}});
        if csv
            && !literal
            && [
                "平均", "合計", "最大", "最小", "最高", "最低", "統計", "mean", "average", "total",
                "sum ",
            ]
            .iter()
            .any(|k| text.contains(k))
        {
            if let Some(stats) = crate::table::automatic(&s.content, text) {
                item["wholeFile"] = stats;
            }
        }
        if let Some((facts, trace)) = json_plan {
            item["_representation"] = trace;
            item["wholeArrays"] = facts["wholeArrays"].clone();
        }
        item
    };
    crate::workflow::execute(sources, sizes, strategy, extract)
}

fn plan(input: &Input) -> Value {
    let text = input.message.to_lowercase();
    let has = |list: &[&str]| list.iter().any(|s| text.contains(s));
    let local = input.gpu.as_ref().is_some_and(Gpu::available);
    if input.force == "admit" {
        return json!({"local":local});
    }
    if input.force == "find" {
        return json!({"class":"literal","route":"find","packet":packet(&input.sources,&text,true,"serial").0});
    }
    if input.sources.is_empty()
        || input.sources.len() > 12
        || (input.force.is_empty()
            && (has(&[
                "修改",
                "建立",
                "刪除",
                "寫入",
                "派工",
                "交給",
                "代理",
                "協作",
                "獨立審查",
                "mcp",
                "寫回",
                "寫到",
                "套用補丁",
                "start_agent",
                "run_agent_workflow",
                "/agent",
                "claude",
                "gemini",
                "gpt",
                "agy ",
                "delegate",
                "edit ",
                "write ",
            ]) || !has(&[
                "查",
                "找",
                "核對",
                "哪些",
                "何時",
                "分析",
                "摘要",
                "分類",
                "整理",
                "擷取",
                "比較",
                "列出",
                "是多少",
                "幾",
                "search",
                "extract",
                "compare",
                "summar",
                "find ",
                "look up",
                "classify",
            ])))
    {
        return json!({"class":"general","route":"full"});
    }
    let bytes: usize = input.sources.iter().map(|s| s.content.len()).sum();
    let semantic = has(&[
        "摘要",
        "歸納",
        "主題",
        "分類",
        "語意",
        "矛盾",
        "整理重點",
        "summar",
        "classify",
        "semantic",
    ]);
    let class = if semantic {
        "semantic"
    } else if input.sources.iter().any(|s| s.path.ends_with(".csv")) {
        "table"
    } else {
        "lookup"
    };
    let mut allowed = vec!["rust", "full"];
    if local {
        allowed.push("local")
    }
    if input.free {
        allowed.push("free")
    }
    if input.paid {
        allowed.push("paid")
    }
    let (route, n, estimates) = if input.force.is_empty() {
        choose(input, class, bytes, &allowed)
    } else if allowed.contains(&input.force.as_str()) {
        (input.force.as_str(), 0, Value::Null)
    } else {
        ("unavailable", 0, Value::Null)
    };
    let mut result = json!({"class":class,"route":route,"matched":n,"bytes":bytes,"local":local,"estimates":estimates});
    if route == "rust" {
        let (mut excerpts, nodes) = packet(&input.sources, &text, false, &input.strategy);
        result["nodes"] = nodes;
        let traces: Vec<_> = excerpts
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .filter_map(|v| v.as_object_mut()?.remove("_representation"))
            .collect();
        if !traces.is_empty() {
            result["representations"] = json!(traces);
        }
        result["packet"] = excerpts;
    }
    result
}
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut data = Vec::new();
    io::stdin()
        .take((MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut data)?;
    if data.len() > MAX_INPUT_BYTES {
        return Err("flow input too large".into());
    }
    let input: Input = serde_json::from_slice(&data)?;
    println!("{}", serde_json::to_string(&plan(&input))?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn input() -> Input {
        serde_json::from_value(json!({"sources":[{"path":"inbox/a.csv","content":"name,value\na,4\nb,8"}],"message":"查表 value",
            "gpu":{"ready":false,"freeVramMiB":22000,"freeRamMiB":32000,"gpuBusyPercent":10}})).unwrap()
    }
    #[test]
    fn load_and_resource_priority() {
        let mut f = input();
        assert_eq!(plan(&f)["local"], true);
        f.gpu.as_mut().unwrap().gpu_busy_percent = 80;
        f.force = "local".into();
        assert_eq!(plan(&f)["route"], "unavailable");
        f.force.clear();
        f.free = true;
        f.message = "摘要".into();
        f.sources[0].content = "a\n".repeat(8000);
        assert_eq!(plan(&f)["route"], "rust");
        f.force = "free".into();
        assert_eq!(plan(&f)["route"], "free");
        f.force.clear();
        f.free = false;
        f.paid = true;
        assert_eq!(plan(&f)["route"], "rust");
        f.force = "paid".into();
        assert_eq!(plan(&f)["route"], "paid");
        f.paid = false;
        f.force = "paid".into();
        assert_eq!(plan(&f)["route"], "unavailable");
        f.force.clear();
        f.message = "修改並摘要".into();
        assert_eq!(plan(&f)["route"], "full");
    }
    #[test]
    fn calibration_uses_prior_errors_without_inflating_support() {
        let mut f = input();
        f.message = "查 value 平均".into();
        assert_eq!(
            plan(&f)["packet"][0]["wholeFile"]["columns"]["value"]["mean"],
            6.
        );
        for id in ["a", "b", "b"] {
            for (route, ms) in [("rust", 100), ("full", 90)] {
                f.trials.push(
                    serde_json::from_value(json!({"class":"table","route":route,
                    "caseId":id,"wallMs":ms,"fresh":100,"quality":100}))
                    .unwrap(),
                );
            }
        }
        assert_eq!(plan(&f)["route"], "full");
        assert_eq!(plan(&f)["estimates"]["forecast"]["wallMs"], 90.);
        for t in f.trials.iter_mut().filter(|t| t.route == "full") {
            t.forecast = Some(Forecast {
                wall_ms: 45.,
                fresh: None,
            });
        }
        let p = plan(&f);
        assert_eq!(p["route"], "rust");
        assert_eq!(p["estimates"]["candidates"]["full"]["matched"], 2);
        assert_eq!(p["estimates"]["candidates"]["full"]["savedMs"], -35.);
        assert_eq!(p["estimates"]["forecast"]["fresh"], 100.);
    }
    #[test]
    fn paired_learning_and_regression() {
        let mut f = input();
        for id in ["a", "b"] {
            for (route, tokens) in [("rust", 200), ("local", 100)] {
                f.trials.push(Trial {
                    case_id: id.into(),
                    class: "table".into(),
                    route: route.into(),
                    quality: 100,
                    wall_ms: 40,
                    fresh: Some(tokens),
                    forecast: None,
                    warm: Some(false),
                    bytes: None,
                    partial: false,
                    cost_micros: 0,
                });
            }
        }
        assert_eq!(plan(&f)["route"], "local");
        f.trials.last_mut().unwrap().wall_ms = 60;
        assert_eq!(plan(&f)["route"], "local");
        f.headroom = Some(8.);
        assert_eq!(plan(&f)["route"], "local");
        f.gpu.as_mut().unwrap().ready = true;
        assert_eq!(plan(&f)["route"], "rust");
        f.gpu.as_mut().unwrap().ready = false;
        f.gpu.as_mut().unwrap().paused = true;
        assert_eq!(plan(&f)["route"], "rust");
        f.gpu.as_mut().unwrap().paused = false;
        f.trials.last_mut().unwrap().cost_micros = 50000;
        assert_eq!(plan(&f)["route"], "rust");
        f.trials.last_mut().unwrap().cost_micros = 0;
        f.trials.last_mut().unwrap().quality = 99;
        assert_eq!(plan(&f)["route"], "rust");
    }
    #[test]
    fn paid_savings_depend_on_pressure_and_quality() {
        let mut f = input();
        f.paid = true;
        for id in ["c", "d"] {
            for (route, fresh, ms, fee) in [("rust", 10000, 10000, 0), ("paid", 6000, 13000, 350)] {
                f.trials.push(Trial {
                    case_id: id.into(),
                    class: "table".into(),
                    route: route.into(),
                    quality: 100,
                    wall_ms: ms,
                    fresh: Some(fresh),
                    forecast: None,
                    warm: None,
                    bytes: None,
                    partial: false,
                    cost_micros: fee,
                });
            }
        }
        f.headroom = Some(60.);
        assert_eq!(plan(&f)["route"], "rust");
        f.headroom = Some(6.);
        assert_eq!(plan(&f)["route"], "paid");
        f.trials[0].fresh = None;
        assert_eq!(
            plan(&f)["estimates"]["candidates"]["paid"]["savedFresh"],
            4000.0
        );
        f.trials[0].fresh = Some(10000);
        f.trials.last_mut().unwrap().partial = true;
        assert_eq!(plan(&f)["route"], "rust");
        f.trials.last_mut().unwrap().partial = false;
        f.trials.last_mut().unwrap().quality = 70;
        assert_eq!(plan(&f)["route"], "rust");
        f.trials.last_mut().unwrap().quality = 100;
        f.paid = false;
        assert_eq!(plan(&f)["route"], "rust");
    }
    #[test]
    fn keeps_headers_and_whole_dates_ahead_of_repeated_numbers() {
        let mut f = input();
        f.sources[0].content = format!("day,bps\n{}2030-03-12,15\n", "2030-01-15,15\n".repeat(900));
        f.message = "查 2030-03-12 的 15 bps".into();
        let result = plan(&f);
        assert_eq!(
            result["packet"][0]["lines"],
            json!([[1, "day,bps"], [902, "2030-03-12,15"]])
        );
        assert_eq!(result["packet"][0]["partial"], true);
    }
    #[test]
    fn exact_lines() {
        let mut f = input();
        f.message = "b,8".into();
        f.force = "find".into();
        assert_eq!(plan(&f)["packet"][0]["lines"], json!([[3, "b,8"]]));
    }
}
