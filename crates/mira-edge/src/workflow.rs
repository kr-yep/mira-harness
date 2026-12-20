//! Independent sources share a budget. Join in source order, never completion order.
use crate::Source;
use serde_json::{json, Value};
use std::time::Instant;

fn blocks(item: &mut Value) {
    let Some(lines) = item["lines"].as_array() else {
        return;
    };
    let mut ranges: Vec<(u64, Vec<&Value>)> = Vec::new();
    for pair in lines {
        let n = pair[0].as_u64().unwrap();
        if let Some((start, rows)) = ranges.last_mut() {
            if *start + rows.len() as u64 == n {
                rows.push(&pair[1]);
                continue;
            }
        }
        ranges.push((n, vec![&pair[1]]));
    }
    let packed = json!(ranges);
    if packed.to_string().len() + 16 < item["lines"].to_string().len() {
        item.as_object_mut().unwrap().remove("lines");
        item["blocksFromLine"] = packed;
    }
}

pub fn execute<'a>(
    sources: &'a [Source],
    sizes: Vec<usize>,
    strategy: &str,
    extract: impl Fn((&'a Source, usize)) -> Value + Sync,
) -> (Value, Value) {
    let epoch = Instant::now();
    let compact = matches!(strategy, "blocks" | "focused");
    let width = if strategy == "serial" {
        1
    } else {
        sources.len().min(4).max(1)
    };
    let run = |i: usize| {
        let start = epoch.elapsed();
        let s = &sources[i];
        let mut item = extract((s, sizes[i]));
        let kind = if item.get("wholeFile").is_some() {
            "csv-stats"
        } else if s.path.ends_with(".json") {
            "json"
        } else {
            "select"
        };
        if compact {
            blocks(&mut item);
        }
        let elapsed = epoch.elapsed() - start;
        let trace = json!({"id":format!("source-{i}"),"deps":[],"state":"done","kind":kind,
            "offsetMs":start.as_secs_f64()*1000.,"ms":elapsed.as_secs_f64()*1000.,
            "bytes":s.content.len(),"partial":item["partial"]});
        (item, trace)
    };
    let mut results = Vec::new();
    for start in (0..sources.len()).step_by(width) {
        let end = (start + width).min(sources.len());
        std::thread::scope(|scope| {
            let jobs: Vec<_> = (start + 1..end)
                .map(|i| scope.spawn(move || run(i)))
                .collect();
            results.push(run(start));
            for job in jobs {
                results.push(job.join().unwrap());
            }
        });
    }
    let start = epoch.elapsed();
    let (items, mut nodes): (Vec<_>, Vec<_>) = results.into_iter().unzip();
    let deps: Vec<_> = nodes.iter().map(|n| n["id"].clone()).collect();
    nodes.push(
        json!({"id":"merge","kind":"merge","deps":deps,"state":"done",
        "offsetMs":start.as_secs_f64()*1000.,"ms":(epoch.elapsed()-start).as_secs_f64()*1000.}),
    );
    (Value::Array(items), Value::Array(nodes))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn leaves_gaps_in_source_numbers() {
        let mut item = json!({"lines":(1..=24).filter(|n|*n!=11).map(|n|json!([n,"row"])).collect::<Vec<_>>()});
        blocks(&mut item);
        assert_eq!(item["blocksFromLine"][1][0], 12);
        assert_eq!(item["blocksFromLine"][0][1].as_array().unwrap().len(), 10);
    }
}
