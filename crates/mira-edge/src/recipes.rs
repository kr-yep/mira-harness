//! Synthesize a short data-only recipe from independently labelled examples.
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::io::{self, Read};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(untagged)]
enum Output {
    Number(i64),
    Vector(Vec<i64>),
}

#[derive(Deserialize)]
struct Example {
    input: Vec<i64>,
    output: Output,
}

#[derive(Deserialize)]
struct Request {
    #[serde(default)]
    examples: Vec<Example>,
    ops: Option<Vec<Op>>,
    input: Option<Vec<i64>>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Op {
    Positive,
    Negative,
    Even,
    Odd,
    Unique,
    Sort,
    Reverse,
    Sum,
    Count,
    Min,
    Max,
}

const OPS: [Op; 11] = [
    Op::Positive,
    Op::Negative,
    Op::Even,
    Op::Odd,
    Op::Unique,
    Op::Sort,
    Op::Reverse,
    Op::Sum,
    Op::Count,
    Op::Min,
    Op::Max,
];

impl Op {
    fn scalar(self) -> bool {
        matches!(self, Op::Sum | Op::Count | Op::Min | Op::Max)
    }

    fn filter(self) -> bool {
        matches!(self, Op::Positive | Op::Negative | Op::Even | Op::Odd)
    }

    fn commutes_with(self, previous: Op) -> bool {
        self.filter() && !previous.scalar() || self == Op::Unique && previous == Op::Sort
    }

    fn apply(self, input: Output) -> Option<Output> {
        let Output::Vector(mut values) = input else {
            return None;
        };
        match self {
            Op::Positive => values.retain(|v| *v > 0),
            Op::Negative => values.retain(|v| *v < 0),
            Op::Even => values.retain(|v| v % 2 == 0),
            Op::Odd => values.retain(|v| v % 2 != 0),
            Op::Unique => {
                let mut seen = HashSet::new();
                values.retain(|v| seen.insert(*v));
            }
            Op::Sort => values.sort_unstable(),
            Op::Reverse => values.reverse(),
            Op::Sum => {
                let sum = values.into_iter().map(i128::from).sum::<i128>();
                return Some(Output::Number(i64::try_from(sum).ok()?));
            }
            Op::Count => return Some(Output::Number(values.len().try_into().ok()?)),
            Op::Min => return values.into_iter().min().map(Output::Number),
            Op::Max => return values.into_iter().max().map(Output::Number),
        }
        Some(Output::Vector(values))
    }
}

fn execute(ops: &[Op], input: &[i64]) -> Option<Output> {
    ops.iter()
        .try_fold(Output::Vector(input.to_vec()), |value, op| op.apply(value))
}

fn matches(ops: &[Op], example: &Example) -> bool {
    execute(ops, &example.input).as_ref() == Some(&example.output)
}

fn candidates(
    ops: &mut Vec<Op>,
    width: usize,
    examples: &[&Example],
    trials: &mut usize,
    found: &mut Vec<Vec<Op>>,
) {
    if width == 0 {
        *trials += 1;
        if examples.iter().all(|example| matches(ops, example)) {
            found.push(ops.clone());
        }
        return;
    }
    for op in OPS {
        // Keep a single spelling of commuting operations, so an equivalent
        // spelling cannot prevent a recipe from being confirmed.
        if width > 1 && op.scalar()
            || ops
                .last()
                .is_some_and(|prev| op < *prev && op.commutes_with(*prev))
        {
            continue;
        }
        ops.push(op);
        candidates(ops, width - 1, examples, trials, found);
        ops.pop();
    }
}

fn learn(request: Request) -> serde_json::Value {
    let mut examples = Vec::new();
    let mut seen = HashMap::new();
    for ex in &request.examples {
        match seen.insert(ex.input.as_slice(), &ex.output) {
            Some(previous) if previous != &ex.output => {
                return json!({"state":"retired","reason":"conflicting-labels"});
            }
            Some(_) => {}
            None => examples.push(ex),
        }
    }
    if examples.len() < 2 {
        return json!({"state":"learning","distinct":examples.len(),"trials":0});
    }

    // Fit on the first prefix that identifies a unique shortest recipe.
    // All later distinct inputs are checks against that fixed recipe.
    let mut trials = 0;
    let mut shortest = Vec::new();
    for fit in 2..=examples.len() {
        shortest.clear();
        for width in 1..=3 {
            candidates(
                &mut Vec::new(),
                width,
                &examples[..fit],
                &mut trials,
                &mut shortest,
            );
            if !shortest.is_empty() {
                break;
            }
        }
        let [ops] = shortest.as_slice() else {
            if shortest.is_empty() {
                return json!({"state":"retired","reason":"no-recipe","fit":fit,"trials":trials});
            }
            continue;
        };
        let confirm = examples.len() - fit;
        if confirm == 0 {
            return json!({"state":"confirm","ops":ops,"fit":fit,"confirmations":0,"trials":trials});
        }
        if let Some(position) = examples[fit..]
            .iter()
            .position(|example| !matches(ops, example))
        {
            return json!({"state":"retired","reason":"counterexample","ops":ops,"fit":fit,
                "confirmations":position,"trials":trials});
        }
        let answer = request
            .input
            .as_deref()
            .and_then(|input| execute(ops, input));
        return json!({"state":"active","ops":ops,"fit":fit,"confirmations":confirm,"trials":trials,"answer":answer});
    }
    json!({"state":"ambiguous","candidates":shortest.len(),"distinct":examples.len(),"trials":trials})
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let request: Request =
        serde_json::from_reader(io::stdin().lock().take(crate::MAX_INPUT_BYTES as u64 + 1))?;
    // Limit fitting work per request, including sorting each test vector.
    if request.examples.len() > 32
        || request.examples.iter().any(|ex| ex.input.len() > 4096)
        || request
            .input
            .as_ref()
            .is_some_and(|input| input.len() > 4096)
    {
        return Err("recipe input too large".into());
    }
    if let Some(ops) = request.ops {
        if !(1..=3).contains(&ops.len()) {
            return Err("invalid recipe".into());
        }
        let answer = request.input.as_deref().and_then(|v| execute(&ops, v));
        println!("{}", json!({"state":"active","answer":answer}));
    } else {
        println!("{}", learn(request));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(examples: serde_json::Value) -> serde_json::Value {
        learn(serde_json::from_value(json!({"examples":examples,"input":[3,-20,9,3]})).unwrap())
    }

    #[test]
    fn learns_a_composition_and_holds_out_confirmation() {
        let first = json!({"input":[4,-2,3,0],"output":7});
        let second = json!({"input":[7,-1,3,7],"output":17});
        let third = json!({"input":[2,2,-10,4],"output":8});
        let pending = check(json!([first, second, first]));
        assert_eq!(pending["state"], "confirm");
        assert_eq!(pending["ops"], json!(["positive", "sum"]));
        assert!(pending["answer"].is_null());
        let active = check(json!([first, second, third]));
        assert_eq!(active["state"], "active");
        assert_eq!(active["fit"], 2);
        assert_eq!(active["confirmations"], 1);
        assert_eq!(active["answer"], 15);
        let later = json!({"input":[1,2,-9],"output":-6});
        let retired = check(json!([first, second, third, later]));
        assert_eq!(retired["state"], "retired");
        assert_eq!(retired["reason"], "counterexample");
    }

    #[test]
    fn abstains_on_ambiguous_or_inconsistent_evidence() {
        let a = json!({"input":[2],"output":[2]});
        let b = json!({"input":[4],"output":[4]});
        assert_eq!(check(json!([a, b]))["state"], "ambiguous");
        let conflict = json!({"input":[2],"output":[4]});
        assert_eq!(
            check(json!([a, b, conflict]))["reason"],
            "conflicting-labels"
        );
    }

    #[test]
    fn equivalent_filter_and_sort_order_has_one_recipe() {
        let a = json!({"input":[5,-3,1],"output":[1,5]});
        let b = json!({"input":[7,2,-1,5],"output":[2,5,7]});
        let c = json!({"input":[7,0,-3,1,2],"output":[1,2,7]});
        let active = check(json!([a, b, c]));
        assert_eq!(active["state"], "active");
        assert_eq!(active["ops"], json!(["positive", "sort"]));
    }
}
