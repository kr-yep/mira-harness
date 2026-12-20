use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

struct Exchange {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Exchange {
    fn begin(body: Value) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_mira-edge"))
            .arg("batch")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        let mut exchange = Self {
            child,
            input,
            output,
        };
        exchange.send(body);
        exchange
    }

    fn send(&mut self, body: Value) {
        writeln!(self.input, "{body}").unwrap();
        self.input.flush().unwrap();
    }

    fn next(&mut self) -> Value {
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        serde_json::from_str(&line).unwrap()
    }

    fn done(mut self) -> Value {
        let receipt = self.next();
        assert_eq!(receipt["kind"], "done");
        let mut extra = String::new();
        assert_eq!(self.output.read_line(&mut extra).unwrap(), 0);
        assert!(self.child.wait().unwrap().success());
        receipt
    }
}

#[test]
fn schedules_sources_in_order_and_returns_only_exact_selected_lines() {
    let mut batch = Exchange::begin(json!({
        "brief": "Find decisions",
        "sources": [
            {"path":"A.txt","content":"Start\r\n核定 A\r\nStop\r\nUNRELATED"},
            {"path":"B.txt","content":"核定 B\n"},
            {"path":"C.txt","content":"omitted by search"}
        ],
        "queries":["核定"]
    }));
    let first = batch.next();
    assert_eq!(first["kind"], "infer");
    assert_eq!(first["index"], 0);
    assert_eq!(first["source"], 0);
    let prompt = first["brief"].as_str().unwrap();
    assert!(prompt.contains("核定 A"));
    assert!(!prompt.contains("UNRELATED"));
    batch.send(json!({"state":"completed","response":"```json\n[3,2,2]\n```"}));
    let second = batch.next();
    assert_eq!(second["index"], 1);
    assert_eq!(second["source"], 1);
    batch.send(json!({"state":"completed","response":"[1]"}));

    let receipt = batch.done();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(receipt["scope"], "literal-matches-and-context");
    assert_eq!(receipt["calls"], 2);
    assert_eq!(receipt["planned"], 2);
    assert_eq!(receipt["pending"], 0);
    assert_eq!(
        receipt["results"],
        json!([
            {"path":"A.txt","lines":[{"line":2,"text":"核定 A"},{"line":3,"text":"Stop"}]},
            {"path":"B.txt","lines":[{"line":1,"text":"核定 B"}]},
            {"path":"C.txt","lines":[]}
        ])
    );
}

#[test]
fn abstention_keeps_small_literal_candidates_and_labels_their_origin() {
    let mut batch = Exchange::begin(json!({
        "brief":"Find changes", "queries":["delta"],
        "sources":[{"path":"a","content":"label\ndelta\ncontext\nunrelated"}]
    }));
    assert_eq!(batch.next()["index"], 0);
    batch.send(json!({"state":"completed","response":"[0]"}));
    let receipt = batch.done();
    assert_eq!(receipt["results"][0]["literalFallback"], true);
    assert_eq!(receipt["results"][0]["lines"].as_array().unwrap().len(), 3);
    assert!(!receipt.to_string().contains("unrelated"));
}

#[test]
fn rejects_model_prose_and_out_of_scope_line_references() {
    let mut batch = Exchange::begin(json!({
        "brief":"Lookup",
        "sources":[{"path":"a","content":"a\nkey\nc\nd"},{"path":"b","content":"key"}],
        "queries":["key"]
    }));
    assert_eq!(batch.next()["index"], 0);
    batch.send(json!({"state":"completed","response":"[2,4]"}));
    assert_eq!(batch.next()["index"], 1);
    batch.send(json!({"state":"completed","response":"[1] fabricated claim"}));
    let receipt = batch.done();
    assert_eq!(receipt["state"], "partial");
    assert_eq!(
        receipt["results"],
        json!([{"path":"a","lines":[]},{"path":"b","lines":[]}])
    );
    assert_eq!(
        receipt["issues"],
        json!([
            {"index":0,"source":0,"reason":"invalid-line-selection"},
            {"index":1,"source":1,"reason":"invalid-line-selection"}
        ])
    );
    assert!(!receipt.to_string().contains("fabricated claim"));
}

#[test]
fn stops_immediately_on_unknown_outcome_and_preserves_evidence_and_pending_count() {
    let mut batch = Exchange::begin(json!({
        "brief":"Lookup",
        "sources":[{"path":"a","content":"a text"},{"path":"b","content":"b text"},{"path":"c","content":"c text"}]
    }));
    assert_eq!(batch.next()["index"], 0);
    batch.send(json!({"state":"completed","response":"[1]"}));
    assert_eq!(batch.next()["index"], 1);
    batch.send(json!({"state":"unconfirmed"}));
    let receipt = batch.done();
    assert_eq!(receipt["state"], "stopped");
    assert_eq!(receipt["calls"], 2);
    assert_eq!(receipt["pending"], 1);
    assert_eq!(receipt["results"][0]["lines"][0]["text"], "a text");
    assert_eq!(receipt["issues"][0]["reason"], "worker-outcome-unconfirmed");
}

#[test]
fn reports_call_limit_and_caps_receipt_size() {
    let content = vec!["x".repeat(8400); 17].join("\n");
    let mut batch = Exchange::begin(json!({
        "brief":"Lookup",
        "sources":[{"path":"large","content":content}]
    }));
    for index in 0..16 {
        let infer = batch.next();
        assert_eq!(infer["index"], index);
        assert_eq!(infer["source"], 0);
        assert!(infer["brief"]
            .as_str()
            .unwrap()
            .contains(&format!("\"line\":{}", index + 1)));
        batch.send(json!({"state":"completed","response":format!("[{}]", index + 1)}));
    }
    let receipt = batch.done();
    assert_eq!(receipt["calls"], 16);
    assert_eq!(receipt["planned"], 17);
    assert_eq!(receipt["pending"], 1);
    assert_eq!(receipt["state"], "partial");
    assert_eq!(receipt["truncated"], true);
    assert_eq!(receipt["issues"][0]["reason"], "batch-call-limit");
    assert_eq!(receipt["results"][0]["lines"].as_array().unwrap().len(), 5);
    assert!(receipt.to_string().len() <= 48 * 1024);
}

#[test]
fn oversized_lines_are_reported_and_never_sent() {
    let mut batch = Exchange::begin(json!({
        "brief":"Lookup",
        "sources":[{"path":"large","content":format!("{}\nend", "x".repeat(10_000))}]
    }));
    assert!(!batch.next()["brief"]
        .as_str()
        .unwrap()
        .contains(&"x".repeat(100)));
    batch.send(json!({"state":"failed","response":"bogus"}));
    let receipt = batch.done();
    assert_eq!(receipt["state"], "stopped");
    assert_eq!(receipt["issues"][0]["reason"], "line-exceeds-chunk-limit");
    assert_eq!(receipt["issues"][1]["reason"], "worker-failed");
    assert!(!receipt.to_string().contains("bogus"));
}
