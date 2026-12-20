use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Output, Stdio};

fn request(input: Value) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mira-edge"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

fn response(input: Value) -> Value {
    let output = request(input);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn unicode_literal_search_merges_context_and_preserves_lines() {
    assert_eq!(
        response(json!({
            "sources": [{"path": "a.txt", "content": " Straße Straße\r\n備註\r\n需要 [資料]\r\n"}],
            "queries": ["STRASSE", "[資料]", "missing"]
        })),
        json!({
            "matches": [
                {"query": "STRASSE", "count": 1, "shown": 1},
                {"query": "[資料]", "count": 1, "shown": 1},
                {"query": "missing", "count": 0, "shown": 0}
            ],
            "excerpts": [{"path": "a.txt", "start": 1, "lines": [" Straße Straße", "備註", "需要 [資料]"]}],
            "totalLines": 3,
            "returnedLines": 3,
            "truncated": false
        })
    );
}

#[test]
fn counts_all_hits_and_includes_context_in_shown() {
    assert_eq!(
        response(json!({
            "sources": [
                {"path": "a.txt", "content": "x\nx\nblank\nX"},
                {"path": "b.txt", "content": "x"}
            ],
            "queries": ["x"],
            "limit": 1
        })),
        json!({
            "matches": [{"query": "x", "count": 4, "shown": 2}],
            "excerpts": [{"path": "a.txt", "start": 1, "lines": ["x", "x"]}],
            "totalLines": 5,
            "returnedLines": 2,
            "truncated": true
        })
    );
}

#[test]
fn misses_have_no_excerpts() {
    assert_eq!(
        response(json!({
            "sources": [{"path": "target.txt", "content": "hello\n\nworld"}],
            "queries": ["target"]
        })),
        json!({
            "matches": [{"query": "target", "count": 0, "shown": 0}],
            "excerpts": [],
            "totalLines": 3,
            "returnedLines": 0,
            "truncated": false
        })
    );
}

#[test]
fn selection_returns_inclusive_ranges_from_supplied_text() {
    assert_eq!(
        response(json!({
            "sources": [{"path": "a.txt", "content": "first\n\n last \n"}],
            "select": [
                {"path": "a.txt", "start": 2, "end": 3},
                {"path": "a.txt", "start": 1, "end": 2}
            ]
        })),
        json!({
            "matches": [],
            "excerpts": [{"path": "a.txt", "start": 1, "lines": ["first", "", " last "]}],
            "totalLines": 3,
            "returnedLines": 3,
            "truncated": false
        })
    );
}

#[test]
fn invalid_requests_fail_without_partial_output() {
    let sources = json!([{"path": "a.txt", "content": "first\nlast\n"}]);
    for input in [
        json!({"sources": sources, "queries": ["  "]}),
        json!({"sources": sources, "queries": ["first"], "radius": 11}),
        json!({"sources": sources, "queries": ["first"], "limit": 0}),
        json!({"sources": sources, "select": [{"path": "no.txt", "start": 1, "end": 1}]}),
        json!({"sources": sources, "select": [{"path": "a.txt", "start": 0, "end": 1}]}),
        json!({"sources": sources, "select": [{"path": "a.txt", "start": 1, "end": 3}]}),
        json!({"sources": sources, "queries": ["first"], "select": []}),
    ] {
        let output = request(input);
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.is_empty());
    }
}
