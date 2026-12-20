//! Compare complete representations before spending a model turn. Aggregate results
//! describe the whole array even where the excerpt budget cannot fit every row.
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

fn matrix(rows: &[Value]) -> Option<Value> {
    let keys: Vec<_> = rows.first()?.as_object()?.keys().collect();
    if keys.is_empty() || rows.len() < 2 {
        return None;
    }
    let mut data = Vec::new();
    for row in rows {
        let obj = row.as_object()?;
        if obj.len() != keys.len() {
            return None;
        }
        data.push(
            keys.iter()
                .map(|k| obj.get(*k))
                .collect::<Option<Vec<_>>>()?,
        );
    }
    Some(json!({"columns":keys,"rows":data}))
}

fn numeric(rows: &[Value], name: &str) -> Option<Value> {
    let mut count = 0;
    let (mut sum, mut min, mut max) = (0., f64::INFINITY, f64::NEG_INFINITY);
    let mut n_true = 0;
    for row in rows {
        match &row[name] {
            Value::Bool(b) => {
                n_true += usize::from(*b);
                count += 1;
            }
            Value::Number(n) => {
                let x = n.as_f64()?;
                count += 1;
                sum += x;
                min = min.min(x);
                max = max.max(x);
            }
            Value::Null => {}
            _ => return None,
        }
    }
    if count == 0 {
        return None;
    }
    if min.is_infinite() {
        return Some(json!({"true":n_true,"false":count-n_true}));
    }
    if rows.iter().any(|r| r[name].is_boolean()) {
        return None;
    }
    Some(json!({"n":count,"sum":sum,"mean":sum/count as f64,"min":min,"max":max}))
}

pub fn stats(
    rows: &[Value],
    columns: &[String],
    group: Option<&str>,
    filters: &BTreeMap<String, String>,
) -> Result<Value, &'static str> {
    let mut groups = BTreeMap::<String, Vec<&Value>>::new();
    for row in rows {
        let obj = row.as_object().ok_or("expected object rows")?;
        if filters.keys().any(|k| !obj.contains_key(k)) {
            return Err("unknown filter");
        }
        if !filters.iter().all(|(k, v)| {
            obj[k]
                .as_str()
                .map_or_else(|| obj[k].to_string() == *v, |s| s == v)
        }) {
            continue;
        }
        let key = match group {
            None => String::new(),
            Some(k) => serde_json::to_string(obj.get(k).ok_or("unknown group")?).unwrap(),
        };
        if groups.len() >= 64 && !groups.contains_key(&key) {
            return Err("narrow group selection");
        }
        groups.entry(key).or_default().push(row);
    }
    let mut output = vec![];
    for (key, grouped) in groups {
        let members: Vec<_> = grouped.into_iter().cloned().collect();
        let mut values = BTreeMap::new();
        for column in columns {
            let summary = numeric(&members, column).ok_or("expected numeric or boolean column")?;
            values.insert(column, summary);
        }
        output.push(json!({"group":serde_json::from_str::<Value>(&key).unwrap_or(Value::Null),"rows":members.len(),"columns":values}));
    }
    Ok(Value::Array(output))
}

pub fn explore(content: &str, question: &str, cap: usize) -> Option<(Value, Value)> {
    let raw: Value = serde_json::from_str(content).ok()?;
    let raw_len = serde_json::to_vec(&raw).ok()?.len();
    let mut packed = raw.clone();
    let mut facts = BTreeMap::new();
    let mut explore_array = |key: &str, data: &mut Value| {
        let Some(rows) = data.as_array() else { return };
        if rows.len() < 2 || !rows.iter().all(Value::is_object) {
            return;
        }
        let mut cols = BTreeSet::new();
        for obj in rows.iter().filter_map(Value::as_object).take(10) {
            cols.extend(
                obj.keys()
                    .filter(|k| k.len() <= 80 && question.contains(&k.to_lowercase()))
                    .cloned(),
            );
        }
        let fields: BTreeMap<_, _> = cols
            .iter()
            .take(12)
            .filter_map(|name| numeric(rows, name).map(|s| (name, s)))
            .collect();
        facts.insert(key.to_owned(), json!({"rows":rows.len(),"columns":fields}));
        if let Some(m) = matrix(rows) {
            if serde_json::to_vec(&m).unwrap().len() < serde_json::to_vec(data).unwrap().len() {
                *data = m;
            }
        }
    };
    if let Some(obj) = packed.as_object_mut() {
        for (key, data) in obj.iter_mut().filter(|(_, v)| v.is_array()).take(12) {
            explore_array(key, data);
        }
    } else {
        explore_array("$", &mut packed);
    }
    let packed_len = serde_json::to_vec(&packed).ok()?.len();
    let mut trace =
        json!({"rawBytes":content.len(),"minifiedBytes":raw_len,"packedBytes":packed_len});
    let mut packet = json!({});
    if packed_len <= cap {
        let format = if packed_len < raw_len {
            "columnar"
        } else {
            "json"
        };
        trace["choice"] = json!(format);
        packet[format] = packed;
        packet["complete"] = json!(true);
    } else {
        if facts.is_empty() {
            return None;
        }
        trace["choice"] = json!("excerpt");
    }
    if !facts.is_empty() && serde_json::to_vec(&facts).ok()?.len() <= cap.min(3000) {
        packet["wholeArrays"] = json!(facts);
    }
    Some((packet, trace))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lossless_or_original() {
        let rows = json!([{"a":1,"b":true},{"a":4,"b":false}]);
        assert_eq!(
            matrix(rows.as_array().unwrap()).unwrap()["rows"],
            json!([[1, true], [4, false]])
        );
        assert!(matrix(json!([{"a":1},{"b":2}]).as_array().unwrap()).is_none());
        let (packet, _) = explore(&rows.to_string(), "a b", 1000).unwrap();
        assert_eq!(packet["wholeArrays"]["$"]["columns"]["a"]["sum"], 5.);
        assert_eq!(packet["wholeArrays"]["$"]["columns"]["b"]["false"], 1);
        assert_eq!(
            stats(
                rows.as_array().unwrap(),
                &["a".into()],
                Some("b"),
                &BTreeMap::new()
            )
            .unwrap()[0]["columns"]["a"]["mean"],
            4.
        );
    }
}
