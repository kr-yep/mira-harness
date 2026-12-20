use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{self, Read};

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

#[derive(Deserialize)]
struct Input {
    units: usize,
    fields: Vec<Field>,
    values: Option<Map<String, Value>>,
    patch: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Field {
    name: String,
    #[serde(rename = "type")]
    kind: Kind,
    #[serde(default)]
    depends_on: Vec<String>,
    #[serde(default)]
    also: Vec<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Boolean,
    String,
    Number,
    Integer,
}

impl Field {
    fn names(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.name.as_str()).chain(self.also.iter().map(String::as_str))
    }

    fn read(&self, values: &Map<String, Value>) -> Candidate {
        let mut values = self.names().filter_map(|name| values.get(name));
        let Some(first) = values.next() else {
            return Candidate::default();
        };
        let (value, mut normalized) = self.kind.coerce(first);
        for other in values {
            let (other, changed) = self.kind.coerce(other);
            if value.is_none() || other != value {
                return Candidate {
                    conflict: true,
                    ..Candidate::default()
                };
            }
            normalized |= changed;
        }
        Candidate {
            value,
            normalized,
            conflict: false,
        }
    }
}

#[derive(Default)]
struct Candidate {
    value: Option<Value>,
    normalized: bool,
    conflict: bool,
}

impl Kind {
    fn coerce(self, value: &Value) -> (Option<Value>, bool) {
        let exact = match self {
            Self::Boolean => value.is_boolean(),
            Self::String => value.is_string(),
            Self::Number => value.is_number(),
            Self::Integer => value
                .as_i64()
                .is_some_and(|n| (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&n)),
        };
        if exact {
            return (Some(value.clone()), false);
        }
        let Some(text) = value.as_str() else {
            return (None, false);
        };
        let repaired = match self {
            Self::Boolean => match text {
                "true" => Some(json!(true)),
                "false" => Some(json!(false)),
                _ => None,
            },
            Self::Number | Self::Integer => text
                .parse::<i64>()
                .ok()
                .filter(|n| {
                    (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(n) && n.to_string() == text
                })
                .map(|n| json!(n)),
            Self::String => None,
        };
        let changed = repaired.is_some();
        (repaired, changed)
    }
}

struct Contract<'a> {
    fields: &'a [Field],
    slots: HashMap<&'a str, usize>,
    dependents: Vec<Vec<usize>>,
}

impl<'a> Contract<'a> {
    fn new(units: usize, fields: &'a [Field]) -> Result<Self, &'static str> {
        if units == 0 || units != fields.len() {
            return Err("field-count");
        }
        let mut slots = HashMap::new();
        for (index, field) in fields.iter().enumerate() {
            for name in field.names() {
                if name.is_empty() || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                {
                    return Err("invalid-name");
                }
                if slots.insert(name, index).is_some() {
                    return Err("duplicate-name");
                }
            }
        }
        let mut dependents = vec![vec![]; units];
        let mut remaining = Vec::with_capacity(units);
        for (index, field) in fields.iter().enumerate() {
            remaining.push(field.depends_on.len());
            for name in &field.depends_on {
                let parent = *slots.get(name.as_str()).ok_or("unknown-dependency")?;
                dependents[parent].push(index);
            }
        }
        let mut ready: VecDeque<_> = (0..units).filter(|&i| remaining[i] == 0).collect();
        let mut processed = 0;
        while let Some(index) = ready.pop_front() {
            processed += 1;
            for &child in &dependents[index] {
                remaining[child] -= 1;
                if remaining[child] == 0 {
                    ready.push_back(child);
                }
            }
        }
        if processed != units {
            return Err("dependency-cycle");
        }
        Ok(Self {
            fields,
            slots,
            dependents,
        })
    }

    fn assemble(&self, values: &Map<String, Value>, patch: Option<&Map<String, Value>>) -> Value {
        let extras: Vec<_> = values
            .keys()
            .filter(|name| !self.slots.contains_key(name.as_str()))
            .collect();
        let mut candidates: Vec<_> = self.fields.iter().map(|field| field.read(values)).collect();
        let mut conflicts: Vec<_> = self
            .fields
            .iter()
            .zip(&candidates)
            .filter(|(_, candidate)| candidate.conflict)
            .map(|(field, _)| field.name.as_str())
            .collect();
        let unsolicited: Vec<_> = patch
            .into_iter()
            .flat_map(|patch| patch.keys())
            .filter(|name| {
                self.slots
                    .get(name.as_str())
                    .is_none_or(|&i| candidates[i].value.is_some())
            })
            .map(String::as_str)
            .collect();
        for &name in &unsolicited {
            if !conflicts.contains(&name) {
                conflicts.push(name);
            }
        }

        let mut patched = vec![];
        if let Some(patch) = patch.filter(|_| unsolicited.is_empty()) {
            for (index, (field, candidate)) in self.fields.iter().zip(&mut candidates).enumerate() {
                if candidate.value.is_some() {
                    continue;
                }
                let repair = field.read(patch);
                if repair.conflict && !conflicts.contains(&field.name.as_str()) {
                    conflicts.push(field.name.as_str());
                }
                if repair.value.is_some() {
                    *candidate = repair;
                    patched.push(index + 1);
                }
            }
        }

        let missing: Vec<_> = self
            .fields
            .iter()
            .zip(&candidates)
            .filter(|(_, candidate)| candidate.value.is_none())
            .map(|(field, _)| field.name.as_str())
            .collect();
        let normalized: Vec<_> = candidates
            .iter()
            .enumerate()
            .filter(|(_, candidate)| candidate.normalized)
            .map(|(index, _)| index + 1)
            .collect();
        let affected = self.affected(patched.iter().chain(&normalized).copied());
        let answer: Vec<_> = candidates.into_iter().map(|c| c.value).collect();
        let state = if !unsolicited.is_empty() {
            "conflict"
        } else if missing.is_empty() {
            "complete"
        } else {
            "missing"
        };
        json!({"state":state,"answer":answer,"missing":missing,"normalized":normalized,
            "patched":patched,"conflicts":conflicts,"extras":extras,"affected":affected})
    }

    fn affected(&self, positions: impl IntoIterator<Item = usize>) -> Vec<usize> {
        let mut seen = vec![false; self.fields.len()];
        let mut queue: VecDeque<_> = positions.into_iter().map(|position| position - 1).collect();
        while let Some(index) = queue.pop_front() {
            if !seen[index] {
                seen[index] = true;
                queue.extend(self.dependents[index].iter().copied());
            }
        }
        seen.into_iter()
            .enumerate()
            .filter_map(|(i, marked)| marked.then_some(i + 1))
            .collect()
    }
}

fn invalid(reason: &str) -> Value {
    json!({"state":"invalid","reason":reason})
}

fn resolve(input: Input) -> Value {
    let contract = match Contract::new(input.units, &input.fields) {
        Ok(contract) => contract,
        Err(reason) => return invalid(reason),
    };
    match (input.values, input.patch) {
        (Some(values), patch) => contract.assemble(&values, patch.as_ref()),
        (None, Some(_)) => invalid("patch-requires-values"),
        (None, None) => json!({"state":"valid"}),
    }
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take((crate::MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    let result = if bytes.len() > crate::MAX_INPUT_BYTES {
        invalid("input-too-large")
    } else {
        serde_json::from_slice(&bytes).map_or_else(|_| invalid("invalid-input"), resolve)
    };
    println!("{result}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_case(input: Value) -> Value {
        resolve(serde_json::from_value(input).unwrap())
    }

    #[test]
    fn shared_aliases_stay_in_one_slot_but_distinct_equal_values_stay_distinct() {
        let response = run_case(json!({
            "units":2,
            "fields":[{"name":"shared","type":"string","also":["arm_a","arm_b"]},
                      {"name":"other","type":"string"}],
            "values":{"arm_a":"v","arm_b":"v","other":"v","unused":"v"}
        }));
        assert_eq!(response["state"], "complete");
        assert_eq!(response["answer"], json!(["v", "v"]));
        assert_eq!(response["extras"], json!(["unused"]));
    }

    #[test]
    fn conflicts_and_invalid_types_become_fillable_gaps() {
        let response = run_case(json!({
            "units":3,
            "fields":[{"name":"shared","type":"string","also":["arm_a","arm_b"]},
                      {"name":"flag","type":"boolean"},{"name":"count","type":"integer"}],
            "values":{"arm_a":"v","arm_b":"different","flag":"TRUE","count":"9007199254740992"},
            "patch":{"shared":"v","flag":false,"count":3}
        }));
        assert_eq!(response["state"], "complete");
        assert_eq!(response["answer"], json!(["v", false, 3]));
        assert_eq!(response["patched"], json!([1, 2, 3]));
        assert_eq!(response["conflicts"], json!(["shared"]));
    }

    #[test]
    fn patch_rejects_overwrite_of_valid_values() {
        let response = run_case(json!({
            "units":2,
            "fields":[{"name":"flag","type":"boolean"},{"name":"count","type":"integer"}],
            "values":{"flag":"true"},
            "patch":{"flag":false,"count":3}
        }));
        assert_eq!(response["state"], "conflict");
        assert_eq!(response["answer"], json!([true, null]));
        assert_eq!(response["missing"], json!(["count"]));
        assert_eq!(response["patched"], json!([]));
        assert_eq!(response["normalized"], json!([1]));
    }

    #[test]
    fn reports_transitive_dependents_in_output_order() {
        let response = run_case(json!({
            "units":4,
            "fields":[{"name":"leaf","type":"string","dependsOn":["inner"]},
                      {"name":"root","type":"integer","also":["root_alias"]},
                      {"name":"inner","type":"boolean","dependsOn":["root_alias"]},
                      {"name":"other","type":"string"}],
            "values":{"leaf":"x","root":"4","inner":false,"other":"y"}
        }));
        assert_eq!(response["state"], "complete");
        assert_eq!(response["answer"], json!(["x", 4, false, "y"]));
        assert_eq!(response["normalized"], json!([2]));
        assert_eq!(response["affected"], json!([1, 2, 3]));
    }

    #[test]
    fn rejects_ambiguous_names_and_dependencies() {
        let field = |name| json!({"name":name,"type":"number"});
        assert_eq!(
            run_case(json!({"units":1,"fields":[field("a")]}))["state"],
            "valid"
        );
        assert_eq!(
            run_case(json!({"units":2,"fields":[
                {"name":"a","type":"number","also":["b"]},field("b")
            ]}))["reason"],
            "duplicate-name"
        );
        assert_eq!(
            run_case(json!({"units":1,"fields":[
                {"name":"a","type":"number","dependsOn":["b"]}
            ]}))["reason"],
            "unknown-dependency"
        );
        assert_eq!(
            run_case(json!({"units":2,"fields":[
                {"name":"a","type":"number","dependsOn":["b"]},
                {"name":"b","type":"number","dependsOn":["a"]}
            ]}))["reason"],
            "dependency-cycle"
        );
    }
}
