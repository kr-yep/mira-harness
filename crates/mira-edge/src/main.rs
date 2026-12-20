use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::ops::Range;
use std::process::ExitCode;
use unicode_casefold::UnicodeCaseFold;

mod batch;
mod delegates;
mod dream;
mod fields;
mod methods;
mod recipes;
mod center;
mod recall;
mod orchestrate;
mod discover;
mod explore;
mod flow;
mod prompt;
mod verification;
mod review;
mod records;
mod table;
mod workflow;

const MAX_INPUT_BYTES: usize = 8 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
struct Request {
    sources: Vec<Source>,
    queries: Option<Vec<String>>,
    radius: Option<usize>,
    limit: Option<usize>,
    select: Option<Vec<Selection>>,
}

#[derive(Deserialize)]
struct Source {
    path: String,
    content: String,
}

#[derive(Deserialize)]
struct Selection {
    path: String,
    start: usize,
    end: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Response<'a> {
    matches: Vec<QueryMatch<'a>>,
    excerpts: Vec<Excerpt<'a>>,
    total_lines: usize,
    returned_lines: usize,
    truncated: bool,
}

#[derive(Debug, Serialize)]
struct QueryMatch<'a> {
    query: &'a str,
    count: usize,
    shown: usize,
}

#[derive(Debug, Serialize)]
struct Excerpt<'a> {
    path: &'a str,
    start: usize,
    lines: Vec<&'a str>,
}

fn merge_windows(mut windows: Vec<Range<usize>>) -> Vec<Range<usize>> {
    windows.sort_unstable_by_key(|window| window.start);
    let mut merged: Vec<Range<usize>> = Vec::new();
    for window in windows {
        if let Some(previous) = merged
            .last_mut()
            .filter(|previous| window.start < previous.end)
        {
            previous.end = previous.end.max(window.end);
        } else {
            merged.push(window);
        }
    }
    merged
}

fn search<'a>(
    queries: &'a [String],
    radius: usize,
    limit: usize,
    source_lines: &[Vec<&str>],
    windows: &mut [Vec<Range<usize>>],
) -> Result<Vec<QueryMatch<'a>>, String> {
    if !(1..=32).contains(&queries.len()) || queries.iter().any(|query| query.trim().is_empty()) {
        return Err("provide 1 to 32 non-blank queries".into());
    }
    if radius > 10 || !(1..=100).contains(&limit) {
        return Err("radius must be between 0 and 10, and limit between 1 and 100".into());
    }

    let needles: Vec<String> = queries
        .iter()
        .map(|query| query.case_fold().collect())
        .collect();
    let mut matches: Vec<_> = queries
        .iter()
        .map(|query| QueryMatch {
            query,
            count: 0,
            shown: 0,
        })
        .collect();
    for (lines, windows) in source_lines.iter().zip(windows.iter_mut()) {
        for (index, line) in lines.iter().enumerate() {
            let folded: String = line.case_fold().collect();
            let mut include = false;
            for (needle, hit) in needles.iter().zip(&mut matches) {
                if folded.contains(needle) {
                    hit.count += 1;
                    include |= hit.count <= limit;
                }
            }
            if include {
                windows.push(index.saturating_sub(radius)..(index + radius + 1).min(lines.len()));
            }
        }
        *windows = merge_windows(std::mem::take(windows));
    }

    let mut clipped: Vec<_> = needles
        .iter()
        .zip(&mut matches)
        .filter_map(|(needle, hit)| {
            if hit.count > limit {
                Some((needle, hit))
            } else {
                hit.shown = hit.count;
                None
            }
        })
        .collect();
    if !clipped.is_empty() {
        for (lines, windows) in source_lines.iter().zip(windows.iter()) {
            for window in windows {
                for line in &lines[window.clone()] {
                    let folded: String = line.case_fold().collect();
                    for (needle, hit) in &mut clipped {
                        hit.shown += usize::from(folded.contains(*needle));
                    }
                }
            }
        }
    }
    Ok(matches)
}

fn process(request: &Request) -> Result<Response<'_>, String> {
    let mut source_indices = HashMap::new();
    let mut source_lines = Vec::new();
    for (index, source) in request.sources.iter().enumerate() {
        if source.path.is_empty() || source.path.len() > 1024 {
            return Err("source paths must contain 1 to 1024 UTF-8 bytes".into());
        }
        if source_indices.insert(source.path.as_str(), index).is_some() {
            return Err(format!("duplicate source path: {}", source.path));
        }
        source_lines.push(source.content.lines().collect::<Vec<_>>());
    }
    let mut windows = vec![Vec::new(); source_lines.len()];
    let matches = match (&request.queries, &request.select) {
        (Some(queries), None) => search(
            queries,
            request.radius.unwrap_or(1),
            request.limit.unwrap_or(24),
            &source_lines,
            &mut windows,
        )?,
        (None, Some(selections)) => {
            if selections.len() > 64 {
                return Err("provide at most 64 selections".into());
            }
            for selection in selections {
                let &index = source_indices
                    .get(selection.path.as_str())
                    .ok_or_else(|| format!("unknown selection path: {}", selection.path))?;
                if selection.start == 0
                    || selection.start > selection.end
                    || selection.end > source_lines[index].len()
                {
                    return Err(format!(
                        "invalid selection range for {}: {}..={}",
                        selection.path, selection.start, selection.end
                    ));
                }
                windows[index].push(selection.start - 1..selection.end);
            }
            for windows in &mut windows {
                *windows = merge_windows(std::mem::take(windows));
            }
            Vec::new()
        }
        _ => return Err("provide either queries or select".into()),
    };

    let mut excerpts = Vec::new();
    for ((source, lines), windows) in request.sources.iter().zip(&source_lines).zip(windows) {
        for window in windows {
            excerpts.push(Excerpt {
                path: &source.path,
                start: window.start + 1,
                lines: lines[window].to_vec(),
            });
        }
    }
    Ok(Response {
        total_lines: source_lines.iter().map(Vec::len).sum(),
        returned_lines: excerpts.iter().map(|excerpt| excerpt.lines.len()).sum(),
        truncated: matches.iter().any(|hit| hit.count > hit.shown),
        matches,
        excerpts,
    })
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = Vec::new();
    io::stdin()
        .take((MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut input)?;
    if input.len() > MAX_INPUT_BYTES {
        return Err("request exceeds 8 MiB".into());
    }
    let request: Request = serde_json::from_slice(&input)?;
    let response = process(&request)?;
    let output = serde_json::to_vec(&response)?;
    if output.len() > MAX_OUTPUT_BYTES {
        return Err("response exceeds 2 MiB".into());
    }
    let mut stdout = io::stdout().lock();
    stdout.write_all(&output)?;
    stdout.write_all(b"\n")?;
    Ok(())
}

fn main() -> ExitCode {
    let result = match std::env::args().nth(1).as_deref() {
        Some("batch") => batch::run(),
        Some("delegates") => delegates::run(),
        Some("dream") => dream::run(),
        Some("fields") => fields::run(),
        Some("methods") => methods::run(),
        Some("recipe") => recipes::run(),
        Some("explore") => explore::run(),
        Some("flow") => flow::run(),
        Some("prompt") => prompt::run(),
        Some("orchestrate") => orchestrate::run(),
        Some("recall") => recall::run(),
        Some("center") => center::run(),
        Some("center-scope") => center::scope(),
        Some("review-audit") => review::run(),
        Some("center-fix") => center::fix(),
        Some("discover") => discover::run(),
        Some("deliver") => discover::deliver(),
        Some("table") => table::run(),
        None => run(),
        Some(_) => Err("unknown command".into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("mira-edge: {error}");
            ExitCode::FAILURE
        }
    }
}
