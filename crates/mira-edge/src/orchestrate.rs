//! Decide from owner input only. Model text can request bounded, read-only work,
//! never a new grant, path, external send or executable.
use crate::MAX_INPUT_BYTES;
use serde_json::{json, Value};
use std::io::{self, Read};

fn arithmetic(text: &str) -> Option<String> {
    let expr = text.trim_end_matches(['?', '？', '。', '=']).trim();
    let expr = expr
        .strip_prefix("請計算")
        .or_else(|| expr.strip_prefix("計算"))
        .or_else(|| expr.strip_prefix("/算 "))
        .unwrap_or(expr)
        .trim();
    for op in ['+', '-', '*', '×', '/', '÷', '加', '減', '乘', '除'] {
        if let Some((l, r)) = expr.split_once(op) {
            let (Ok(a), Ok(b)) = (l.trim().parse::<i128>(), r.trim().parse::<i128>()) else {
                continue;
            };
            let n = match op {
                '+' | '加' => a.checked_add(b),
                '-' | '減' => a.checked_sub(b),
                '*' | '×' | '乘' => a.checked_mul(b),
                _ if a.checked_rem(b) == Some(0) => a.checked_div(b),
                _ => None,
            };
            return n.map(|v| v.to_string());
        }
    }
    None
}
fn direct(s: &str) -> Option<String> {
    if let Some(list) = s.strip_prefix("/排序 ") {
        let mut values: Vec<i64> = serde_json::from_str(list).ok()?;
        values.sort();
        return Some(json!(values).to_string());
    }
    if let Some(pair) = s.strip_prefix("/比對 ") {
        let [a, b]: [Vec<Value>; 2] = serde_json::from_str(pair).ok()?;
        let positions = (0..a.len().max(b.len()))
            .filter(|&n| a.get(n) != b.get(n))
            .map(|n| n + 1)
            .collect::<Vec<_>>();
        return Some(json!(positions).to_string());
    }
    arithmetic(s)
}
pub fn route(row: &Value, mut scope: Value) -> Value {
    let text = row["message"].as_str().unwrap_or("").trim();
    let lower = text.to_lowercase();
    let has = |patterns: &[&str]| patterns.iter().any(|s| lower.contains(s));
    let prefix = text.strip_prefix("請").unwrap_or(text);
    let write = ["/寫回 ", "寫回 ", "修改檔案 ", "更新檔案 "]
        .iter()
        .find_map(|p| prefix.strip_prefix(p))
        .and_then(|r| r.split_once(char::is_whitespace))
        .filter(|(path, task)| {
            !task.trim().is_empty()
                && path.starts_with("documents/")
                && !path.contains("..")
                && !path.contains('\\')
        });
    let answer = direct(text);
    let action = if answer.is_some() {
        "answer"
    } else if matches!(prefix, "/檢查" | "執行測試" | "跑測試" | "執行工作區測試") {
        "checks"
    } else if matches!(prefix, "/變更" | "列出最近變更") {
        "diff"
    } else if matches!(prefix, "/檔案" | "列出工作區檔案") {
        "list"
    } else if write.is_some() {
        "write"
    } else if text.starts_with("/寫回")
        || text.starts_with("/排序")
        || text.starts_with("/比對")
        || text.starts_with("/算 ")
    {
        "invalid"
    } else if text.starts_with('/') {
        "command"
    } else if has(&[
        "上網",
        "網路搜尋",
        "瀏覽網頁",
        "下載",
        "發送",
        "寄出",
        "執行指令",
        "寫回",
        "執行測試",
        "跑測試",
        "跑實驗",
        "執行實驗",
        "實際執行",
        "修改檔案",
        "修改程式",
        "幫我改",
        "套用修改",
        "直接改",
        "run tests",
        "edit files",
        "run the experiment",
        "git commit",
        "git push",
        "mcp ",
    ]) {
        "host"
    } else if has(&["git diff"]) {
        if scope["inbox"] == true || has(&["documents/"]) {
            "sources"
        } else {
            "host"
        }
    } else if has(&["最近變更", "上次修改", "改動紀錄"]) {
        "changes"
    } else if has(&[
        "專案裡",
        "專案內",
        "工作區",
        "尋找檔案",
        "搜尋專案",
        "project files",
        "workspace",
        "執行紀錄",
        "錯誤日誌",
    ]) {
        "project"
    } else if scope["inbox"] == true || has(&["documents/"]) {
        "sources"
    } else {
        "expert"
    };
    scope["action"] = json!(action);
    scope["answer"] = json!(answer);
    scope["target"] = json!(write.map(|x| x.0));
    scope["follow"] = json!(has(&[
        "上次",
        "剛才",
        "前面",
        "上一",
        "之前",
        "接續",
        "接著",
        "繼續",
        "剛剛",
        "改成",
        "接下來",
        "照這",
        "照剛",
        "依照",
        "更正",
        "previous",
        "continue",
        "earlier",
        "記得",
        "決策",
        "進度"
    ]));
    scope["astra"] = json!(
        has(&[
            "指定 astra",
            "請 astra",
            "讓 astra",
            "由 astra",
            "諮詢 astra",
            "use astra",
            "/astra ",
            "指定astra",
            "請astra",
            "讓astra",
            "由astra",
            "諮詢astra"
        ]) && !has(&[
            "不用",
            "不要",
            "禁止",
            "不准",
            "不使用",
            "別用",
            "do not",
            "don't"
        ])
    );
    scope
}
// Resolve selected lines against the immutable host snapshot, not generated text.
fn evidence(row: &Value) -> Value {
    let query = row["query"].as_str().unwrap_or("").trim().to_lowercase();
    let mut hits = vec![];
    let mut bytes = 0;
    for file in row["files"].as_array().into_iter().flatten() {
        let path = &file["path"];
        for (n, line) in file["content"].as_str().unwrap_or("").lines().enumerate() {
            if query.is_empty() || !line.to_lowercase().contains(&query) {
                continue;
            }
            bytes += line.len();
            if bytes > 30000 {
                return json!({"error":"narrow-evidence-query"});
            }
            hits.push(json!({"path":path,"line":n+1,"text":line}));
        }
    }
    json!({"hits":hits})
}
fn validate_plan(row: &Value) -> Result<Value, &'static str> {
    let plan = &row["plan"];
    let Some(jobs) = plan["jobs"].as_array() else {
        return Err("invalid-work-plan");
    };
    if jobs.len() > 32 {
        return Err("plan-too-large");
    }
    let mut nodes = vec![];
    for job in jobs {
        let id = job["id"].as_str().ok_or("missing-job-id")?;
        if id.is_empty()
            || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            || job["task"].as_str().is_none_or(|x| x.trim().is_empty())
        {
            return Err("invalid-job");
        }
        let kind = job["kind"].as_str().ok_or("missing-job-kind")?;
        if !matches!(
            kind,
            "evidence" | "analyze" | "calculate" | "compare" | "sort"
        ) {
            return Err("unknown-job-kind");
        }
        let deps = job["deps"].as_array().ok_or("missing-deps")?;
        if deps.iter().any(|d| !d.is_string()) {
            return Err("invalid-dependency");
        }
        nodes.push(json!({"id":id,"kind":kind,"task":job["task"],"deps":deps}));
    }
    Ok(json!({"goal":plan["goal"],"acceptance":plan["acceptance"],"jobs":nodes}))
}
fn resolve(row: &Value) -> Value {
    match row["op"].as_str() {
        Some("feedback") => {
            let raw = row["text"].as_str().unwrap_or("").trim();
            let mut lines = Vec::new();
            let mut seen = std::collections::BTreeSet::new();
            for line in raw.lines().map(str::trim).filter(|l| !l.is_empty()) {
                if seen.insert(line) {
                    lines.push(line);
                }
            }
            let label = raw
                .split_whitespace()
                .nth(1)
                .unwrap_or("")
                .to_ascii_uppercase();
            let target = match label.as_str() {
                "EVIDENCE" => "lookup",
                "PLAN" | "ARCHITECTURE" => "planner",
                _ => "author",
            };
            json!({"target":target,"issues":lines})
        }
        Some("evidence") => evidence(row),
        Some("plan") => validate_plan(row).unwrap_or_else(|e| json!({"error":e})),
        Some("direct") => json!({"answer":direct(row["text"].as_str().unwrap_or(""))}),
        _ => json!({"error":"unknown-operation"}),
    }
}
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let v: Value = serde_json::from_reader(io::stdin().take(MAX_INPUT_BYTES as u64))?;
    println!("{}", resolve(&v));
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_tools() {
        assert_eq!(direct("請計算 283 × 12？").as_deref(), Some("3396"));
        assert_eq!(direct("/排序 [4,2,2,-7]").as_deref(), Some("[-7,2,2,4]"));
        assert_eq!(direct("/比對 [[1,null,4],[1,0]]").as_deref(), Some("[2,3]"));
        assert_eq!(direct("7/0"), None);
        assert_eq!(direct("3/2"), None);
    }
    #[test]
    fn only_owner_can_target_workspace() {
        for text in [
            "不要寫回 documents/x.md abc",
            "/寫回 documents/../x.md abc",
            "/寫回 inbox/a.md abc",
        ] {
            assert_ne!(
                route(&json!({"message":text}), json!({}))["action"],
                "write"
            );
        }
        let job = json!({"id":"a","kind":"shell","task":"echo","deps":[]});
        assert!(validate_plan(&json!({"plan":{"jobs":[job]}})).is_err());
        assert_eq!(
            evidence(&json!({"query":"b","files":[{"path":"a","content":"a\nB 37\nc"}]}))["hits"]
                [0]["line"],
            2
        );
    }
}
