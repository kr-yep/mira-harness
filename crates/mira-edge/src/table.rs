use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
struct Column {
    n: usize,
    sum: f64,
    min: f64,
    max: f64,
    min_lines: Vec<u64>,
    max_lines: Vec<u64>,
}

impl Column {
    fn add(&mut self, v: f64, line: u64) {
        if self.n == 0 || v < self.min {
            self.min = v;
            self.min_lines.clear();
        }
        if self.n == 0 || v > self.max {
            self.max = v;
            self.max_lines.clear();
        }
        if v == self.min && self.min_lines.len() < 5 {
            self.min_lines.push(line);
        }
        if v == self.max && self.max_lines.len() < 5 {
            self.max_lines.push(line);
        }
        self.n += 1;
        self.sum += v;
    }
    fn value(&self) -> Value {
        if self.n == 0 {
            return json!({"numeric":0});
        }
        json!({"numeric":self.n,"sum":self.sum,"mean":self.sum/self.n as f64,
            "min":self.min,"minLines":self.min_lines,"max":self.max,"maxLines":self.max_lines})
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    content: String,
    columns: Vec<String>,
    pointer: Option<String>,
    group_by: Option<String>,
    #[serde(default)]
    filters: BTreeMap<String, String>,
}

fn summarize(
    content: &str,
    columns: &[String],
    by: Option<&str>,
    filters: &BTreeMap<String, String>,
) -> Result<Value, &'static str> {
    let mut csv = csv::Reader::from_reader(content.as_bytes());
    let header = csv.headers().map_err(|_| "invalid header")?;
    if header.iter().collect::<BTreeSet<_>>().len() != header.len() {
        return Err("duplicate header");
    }
    let index = |name: &str| {
        header
            .iter()
            .position(|s| s == name)
            .ok_or("unknown column")
    };
    let indexes = columns
        .iter()
        .map(|s| index(s))
        .collect::<Result<Vec<_>, _>>()?;
    let group = by.map(index).transpose()?;
    let predicates = filters
        .iter()
        .map(|(k, v)| Ok((index(k)?, v)))
        .collect::<Result<Vec<_>, &str>>()?;
    let mut groups = BTreeMap::new();
    for row in csv.records() {
        let row = row.map_err(|_| "invalid CSV record")?;
        if !predicates.iter().all(|(i, v)| &row[*i] == v.as_str()) {
            continue;
        }
        // csv positions can precede the LF of a CRLF separator or skipped blank lines.
        let pos = row.position().unwrap();
        let line = pos.line()
            + content.as_bytes()[pos.byte() as usize..]
                .iter()
                .take_while(|&&c| matches!(c, b'\r' | b'\n'))
                .filter(|&&c| c == b'\n')
                .count() as u64;
        let key = group.map(|i| &row[i]).unwrap_or("");
        if groups.len() >= 64 && !groups.contains_key(key) {
            return Err("too many groups, narrow filters");
        }
        let (count, stats) = groups
            .entry(key.to_owned())
            .or_insert_with(|| (0, BTreeMap::<&str, Column>::new()));
        *count += 1;
        for (name, &i) in columns.iter().zip(&indexes) {
            let col = stats.entry(name).or_default();
            if let Some(v) = row[i].trim().parse::<f64>().ok().filter(|x| x.is_finite()) {
                col.add(v, line);
            }
        }
    }
    Ok(Value::Array(
        groups
            .into_iter()
            .map(|(key, (rows, stats))| {
                let metrics: BTreeMap<_, _> = stats
                    .into_iter()
                    .map(|(name, col)| (name, col.value()))
                    .collect();
                json!({"group":key,"rows":rows,"columns":metrics})
            })
            .collect(),
    ))
}

pub fn automatic(content: &str, text: &str) -> Option<Value> {
    let mut csv = csv::Reader::from_reader(content.as_bytes());
    let columns: Vec<_> = csv
        .headers()
        .ok()?
        .iter()
        .filter(|k| k.len() >= 3 && k.len() <= 80 && text.contains(&k.to_lowercase()))
        .take(6)
        .map(str::to_owned)
        .collect();
    if columns.is_empty() {
        return None;
    }
    let result = summarize(content, &columns, None, &BTreeMap::new()).ok()?;
    Some(result.get(0)?.clone())
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    use std::io::{self, Read};
    let input: Query =
        serde_json::from_reader(io::stdin().lock().take(crate::MAX_INPUT_BYTES as u64 + 1))?;
    let response = if let Some(pointer) = input.pointer {
        let doc: Value = serde_json::from_str(&input.content)?;
        let rows = doc
            .pointer(&pointer)
            .and_then(Value::as_array)
            .ok_or("expected a JSON array at pointer")?;
        crate::records::stats(
            rows,
            &input.columns,
            input.group_by.as_deref(),
            &input.filters,
        )?
    } else {
        summarize(
            &input.content,
            &input.columns,
            input.group_by.as_deref(),
            &input.filters,
        )?
    };
    let text = serde_json::to_string(&response)?;
    if text.len() > 65536 {
        return Err("result too large, narrow filters".into());
    }
    println!("{text}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grouped_ties_and_missing_values() {
        let v=summarize("kind,region,x\r\n\"a,b\",w,10\r\n\"a,b\",w,2\r\nb,e,-99\r\n\"a,b\",w,2\r\n\"a,b\",w,\r\n",&["x".into()],Some("kind"),&BTreeMap::from([("region".into(),"w".into())])).unwrap();
        assert_eq!(v[0]["group"], "a,b");
        assert_eq!(v[0]["rows"], 4);
        let x = &v[0]["columns"]["x"];
        assert_eq!(x["numeric"], 3);
        assert_eq!(x["sum"], 14.0);
        assert_eq!(x["minLines"], json!([3, 5]));
        assert_eq!(x["maxLines"], json!([2]));
    }
    #[test]
    fn incomplete_tables_do_not_produce_totals() {
        assert!(automatic("key,value\na,4\nb", "平均 value").is_none());
        assert!(automatic("value,value\n1,2", "sum value").is_none());
    }
}
