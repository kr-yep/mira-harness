use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Read},
};

const MAX_SAFE_INTEGER: i128 = (1 << 53) - 1;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    costs: Vec<Vec<i64>>,
    labels: Vec<String>,
    #[serde(default)]
    distinct_min: usize,
    #[serde(default)]
    limits: BTreeMap<String, usize>,
    allowed: Option<Vec<Vec<bool>>>,
    #[serde(default)]
    different_neighbors: bool,
    proposal: Option<Vec<String>>,
    method: Option<Method>,
    #[serde(default)]
    field: Value,
    #[serde(default)]
    outputs: Value,
    #[serde(default)]
    table: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Method {
    Optimal,
    Greedy,
}

struct Problem {
    input: Input,
    // Indices in ascending lexical label order for deterministic tie breaks.
    order: Vec<usize>,
    limits: Vec<usize>,
}

impl Problem {
    fn new(input: Input) -> Result<Self, &'static str> {
        let rows = input.costs.len();
        let cols = input.labels.len();
        if rows > 64 || cols > 64 {
            return Err("unsupported");
        }
        let labels: BTreeSet<_> = input.labels.iter().collect();
        if rows == 0
            || cols == 0
            || labels.len() != cols
            || labels.iter().any(|name| name.is_empty())
            || input.costs.iter().any(|row| row.len() != cols)
            || input.limits.keys().any(|key| !labels.contains(key))
            || input.allowed.as_ref().is_some_and(|matrix| {
                matrix.len() != rows || matrix.iter().any(|row| row.len() != cols)
            })
        {
            return Err("invalid");
        }
        let mut nodes = 1usize;
        let mut width = 1usize;
        for _ in 0..rows {
            width = width.saturating_mul(cols);
            nodes = nodes.saturating_add(width);
            if nodes > 1_000_000 {
                return Err("unsupported");
            }
        }
        // The host reads JSON through JavaScript. Keep inputs and all sums
        // exact across that boundary, even when individual costs are signed.
        let mut min_total = 0;
        let mut max_total = 0;
        for row in &input.costs {
            let min = i128::from(*row.iter().min().unwrap());
            let max = i128::from(*row.iter().max().unwrap());
            if min < -MAX_SAFE_INTEGER || max > MAX_SAFE_INTEGER {
                return Err("unsupported");
            }
            min_total += min;
            max_total += max;
        }
        if min_total < -MAX_SAFE_INTEGER || max_total > MAX_SAFE_INTEGER {
            return Err("unsupported");
        }
        let mut order: Vec<_> = (0..cols).collect();
        order.sort_unstable_by_key(|&index| &input.labels[index]);
        let limits = input
            .labels
            .iter()
            .map(|label| *input.limits.get(label).unwrap_or(&rows))
            .collect();
        Ok(Self {
            input,
            order,
            limits,
        })
    }

    fn admits(&self, path: &[usize], counts: &[usize], column: usize) -> bool {
        let row = path.len();
        counts[column] < self.limits[column]
            && (!self.input.different_neighbors || path.last() != Some(&column))
            && self
                .input
                .allowed
                .as_ref()
                .is_none_or(|mask| mask[row][column])
    }

    fn distinct(&self, counts: &[usize]) -> bool {
        counts.iter().filter(|&&count| count > 0).count() >= self.input.distinct_min
    }

    fn verify(&self, proposal: &[String]) -> Option<i128> {
        if proposal.len() != self.input.costs.len() {
            return None;
        }
        let mut path = Vec::new();
        let mut counts = vec![0; self.order.len()];
        let mut cost = 0;
        for name in proposal {
            let column = self.input.labels.iter().position(|label| label == name)?;
            if !self.admits(&path, &counts, column) {
                return None;
            }
            cost += i128::from(self.input.costs[path.len()][column]);
            path.push(column);
            counts[column] += 1;
        }
        self.distinct(&counts).then_some(cost)
    }

    fn output(&self, path: &[usize], cost: i128) -> Value {
        let proposal: Vec<_> = path
            .iter()
            .map(|&column| &self.input.labels[column])
            .collect();
        json!({"proposal":proposal,"cost":cost as i64})
    }

    fn greedy(&self) -> Option<Value> {
        let mut path = Vec::new();
        let mut counts = vec![0; self.order.len()];
        let mut cost = 0;
        for row in &self.input.costs {
            let column = self
                .order
                .iter()
                .copied()
                .filter(|&column| self.admits(&path, &counts, column))
                .min_by_key(|&column| row[column])?;
            cost += i128::from(row[column]);
            counts[column] += 1;
            path.push(column);
        }
        self.distinct(&counts).then(|| self.output(&path, cost))
    }

    fn enumerate(
        &self,
        path: &mut Vec<usize>,
        counts: &mut [usize],
        cost: i128,
        found: &mut Search,
    ) {
        let row = path.len();
        if row == self.input.costs.len() {
            if self.distinct(counts) {
                found.insert(path, cost);
            }
            return;
        }
        for &column in &self.order {
            if self.admits(path, counts, column) {
                counts[column] += 1;
                path.push(column);
                self.enumerate(
                    path,
                    counts,
                    cost + i128::from(self.input.costs[row][column]),
                    found,
                );
                path.pop();
                counts[column] -= 1;
            }
        }
    }

    fn resolve(&self) -> Value {
        let mut found = Search::default();
        self.enumerate(
            &mut Vec::new(),
            &mut vec![0; self.order.len()],
            0,
            &mut found,
        );
        let mut result = self.report(&found);
        if !self.input.field.is_null() || !self.input.outputs.is_null() {
            result["fills"] = json!(self.fills(&found));
        }
        result
    }

    fn report(&self, found: &Search) -> Value {
        let Some((path, cost)) = &found.best else {
            return json!({"state":"infeasible","feasible":0,"diagnosis":"inconclusive"});
        };
        let best = self.output(path, *cost);
        let second = found
            .second
            .as_ref()
            .map(|(path, cost)| self.output(path, *cost));
        let greedy = self.greedy();
        let diagnosis = match &self.input.proposal {
            None => "unobserved",
            Some(proposal) => match self.verify(proposal) {
                None => "implementation",
                Some(actual) => match &self.input.method {
                    Some(Method::Optimal) if actual != *cost => "implementation",
                    Some(Method::Greedy)
                        if greedy
                            .as_ref()
                            .is_none_or(|v| v["proposal"] != json!(proposal)) =>
                    {
                        "implementation"
                    }
                    Some(_) if actual > *cost => "design",
                    _ if actual == *cost => "verified",
                    _ => "inconclusive",
                },
            },
        };
        json!({"state":"solved","best":best,"second":second,"feasible":found.count,
            "greedy":greedy,"diagnosis":diagnosis})
    }

    fn fills(&self, found: &Search) -> Vec<(u64, Value)> {
        let out = &self.input.outputs;
        let mut values = BTreeMap::new();
        let mut add = |target: &Value, value| {
            if let Some(index) = target
                .as_u64()
                .filter(|&n| n > 0 && i128::from(n) <= MAX_SAFE_INTEGER)
            {
                // Two projections to one answer slot are ambiguous regardless of their value.
                values
                    .entry(index)
                    .and_modify(|v| *v = Value::Null)
                    .or_insert(value);
            }
        };
        add(&out["feasible"], json!(found.count));
        if let Some((path, cost)) = &found.best {
            let second = found.second.as_ref().map(|(_, n)| *n);
            let unique = second != Some(*cost);
            let label = if unique && path.len() == 1 {
                json!(self.input.labels[path[0]])
            } else if unique && self.input.labels.iter().all(|s| s.chars().count() == 1) {
                json!(
                    path.iter()
                        .map(|&col| self.input.labels[col].as_str())
                        .collect::<String>()
                )
            } else {
                Value::Null
            };
            add(&self.input.field, label);
            add(&out["cost"], json!(*cost as i64));
            add(&out["second"], json!(second.map(|n| n as i64)));
            let gap = second.map(|n| n - *cost).filter(|&n| n <= MAX_SAFE_INTEGER);
            add(&out["gap"], json!(gap.map(|n| n as i64)));
            if let Some(targets) = out["rowCosts"].as_array() {
                for (row, target) in targets.iter().enumerate() {
                    let cost = (unique && targets.len() == path.len())
                        .then(|| self.input.costs[row][path[row]]);
                    add(target, json!(cost));
                }
            }
            if let Some(attributes) = out["attributes"].as_object() {
                for (name, target) in attributes {
                    let column = self.input.table.get(name).and_then(Value::as_array);
                    let value = column
                        .filter(|v| unique && path.len() == 1 && v.len() == self.input.labels.len())
                        .and_then(|v| v[path[0]].as_i64())
                        .filter(|&n| i128::from(n).abs() <= MAX_SAFE_INTEGER);
                    add(target, json!(value));
                }
            }
        }
        values
            .into_iter()
            .filter(|(_, value)| !value.is_null())
            .collect()
    }
}

#[derive(Default)]
struct Search {
    count: usize,
    best: Option<(Vec<usize>, i128)>,
    second: Option<(Vec<usize>, i128)>,
}

impl Search {
    fn insert(&mut self, path: &[usize], cost: i128) {
        self.count += 1;
        // Enumeration already visits equal-cost candidates in lexical order.
        if self.best.as_ref().is_none_or(|(_, prior)| cost < *prior) {
            self.second = self.best.replace((path.to_vec(), cost));
        } else if self.second.as_ref().is_none_or(|(_, prior)| cost < *prior) {
            self.second = Some((path.to_vec(), cost));
        }
    }
}

pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take((crate::MAX_INPUT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    let response = if bytes.len() > crate::MAX_INPUT_BYTES {
        json!({"state":"unsupported","diagnosis":"inconclusive"})
    } else {
        match serde_json::from_slice(&bytes) {
            Ok(input) => match Problem::new(input) {
                Ok(problem) => problem.resolve(),
                Err(state) => json!({"state":state,"diagnosis":"inconclusive"}),
            },
            Err(_) => json!({"state":"invalid","diagnosis":"inconclusive"}),
        }
    };
    println!("{response}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solve(value: Value) -> Value {
        Problem::new(serde_json::from_value(value).unwrap())
            .unwrap()
            .resolve()
    }

    #[test]
    fn separates_correct_greedy_from_implementation_failures() {
        let mut input = json!({
            "labels":["A","B"],"costs":[[1,2],[1,10]],"differentNeighbors":true,
            "proposal":["A","B"],"method":"greedy"
        });
        let output = solve(input.clone());
        assert_eq!(output["best"], json!({"proposal":["B","A"],"cost":3}));
        assert_eq!(output["second"], json!({"proposal":["A","B"],"cost":11}));
        assert_eq!(output["greedy"], output["second"]);
        assert_eq!(output["feasible"], 2);
        assert_eq!(output["diagnosis"], "design");
        input["method"] = json!("optimal");
        assert_eq!(solve(input.clone())["diagnosis"], "implementation");
        input["proposal"] = json!(["B", "A"]);
        assert_eq!(solve(input.clone())["diagnosis"], "verified");
        input["proposal"] = json!(["Z", "A"]);
        assert_eq!(solve(input)["diagnosis"], "implementation");
    }

    #[test]
    fn ranks_ties_and_checks_allowed_distinct_and_limits() {
        let output = solve(json!({
            "labels":["B","A","C"],"costs":[[0,-1,0],[0,0,0],[0,0,0]],
            "limits":{"B":1},"allowed":[[true,true,false],[true,false,true],[true,true,true]],
            "distinctMin":3
        }));
        assert_eq!(output["best"], json!({"proposal":["A","B","C"],"cost":-1}));
        assert_eq!(
            output["second"],
            json!({"proposal":["A","C","B"],"cost":-1})
        );
        assert_eq!(output["feasible"], 3);
        assert_eq!(output["diagnosis"], "unobserved");
    }

    #[test]
    fn caps_exhaustive_work_and_reports_infeasible_cases() {
        let input = json!({"labels":["A","B"],"costs":vec![vec![0,0];40]});
        assert!(matches!(
            Problem::new(serde_json::from_value(input).unwrap()),
            Err("unsupported")
        ));
        let output = solve(json!({"labels":["A"],"costs":[[1],[2]],"differentNeighbors":true}));
        assert_eq!(output["state"], "infeasible");
    }

    #[test]
    fn rejects_numbers_the_host_cannot_read_exactly() {
        for costs in [
            json!([[9_007_199_254_740_992i64]]),
            json!([[9_007_199_254_740_991i64], [1]]),
            json!([[-9_007_199_254_740_991i64], [-1]]),
            json!(vec![vec![0]; 1000]),
        ] {
            let input = json!({"labels":["A"],"costs":costs});
            assert!(matches!(
                Problem::new(serde_json::from_value(input).unwrap()),
                Err("unsupported")
            ));
        }
    }

    #[test]
    fn projects_only_declared_exact_values() {
        let output = solve(json!({
            "labels":["A","B"],"costs":[[11,3]],
            "field":2,"outputs":{"cost":3,"second":4,"gap":5,"feasible":1,"rowCosts":[6],
                "attributes":{"full":7,"short":8}},
            "table":{"full":[1,2],"short":[4,6]}
        }));
        assert_eq!(
            output["fills"],
            json!([
                [1, 2],
                [2, "B"],
                [3, 3],
                [4, 11],
                [5, 8],
                [6, 3],
                [7, 2],
                [8, 6]
            ])
        );
    }

    #[test]
    fn projects_choices_and_row_costs_for_unique_single_character_paths() {
        let output = solve(json!({
            "labels":["A","B"],"costs":[[0,1],[2,0]],"differentNeighbors":true,
            "field":1,"outputs":{"rowCosts":[2,3],"second":4}
        }));
        assert_eq!(output["fills"], json!([[1, "AB"], [2, 0], [3, 0], [4, 3]]));
    }

    #[test]
    fn skips_tied_choices_duplicate_positions_and_unsafe_differences() {
        let output = solve(json!({
            "labels":["A","B"],"costs":[[3,3]],"field":1,
            "outputs":{"cost":2,"second":3,"gap":4,"feasible":2,"rowCosts":[5],
                "attributes":{"full":6}},
            "table":{"full":[1,2]}
        }));
        assert_eq!(output["fills"], json!([[3, 3], [4, 0]]));
        let extreme = solve(json!({
            "labels":["A","B"],"costs":[[-9_007_199_254_740_991i64,9_007_199_254_740_991i64]],
            "field":"bad","outputs":{"gap":1,"feasible":2}
        }));
        assert_eq!(extreme["fills"], json!([[2, 2]]));
    }
}
