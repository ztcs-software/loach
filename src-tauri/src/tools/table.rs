//! Built-in `table` tool — filter, group and total CSV-like text. Models
//! lose count adding up a column by eye.
//!
//! What it can't read, it says: a cell that isn't a number is left out of a
//! total and counted in a note, and so is a row with the wrong number of
//! cells — a wrong total with nothing to show for it is what the model
//! would have given without the tool.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use super::calculate::format_number;
use super::{bool_arg, err, int_arg, ok};
use serde_json::{json, Value};

use crate::mcp::McpCallResult;

pub const TOOL_NAME: &str = "table";

const MAX_INPUT_BYTES: usize = 1024 * 1024;
/// Short rows are filled up to the header's width, so a wide header over
/// many of them holds far more than the input did.
const MAX_CELLS: usize = 1_000_000;
const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 500;
/// Values a text column's summary lists, the commonest first.
const TOP_VALUES: usize = 5;

pub fn tool_description() -> &'static str {
    "Filter, group, total or sort a table given as text: CSV, TSV, `;` or \
     `|` separated, or a Markdown table, with a header row. Use this rather \
     than adding up or counting rows yourself. With only `input` it \
     summarises every column. `where` conditions must all hold; `=` and \
     `contains` ignore case, and dates compare correctly as YYYY-MM-DD. \
     `aggregate` takes count, sum, mean, median, min, max, stdev (sample), \
     distinct or a percentile like p90, for the whole table or for each \
     `group_by`."
}

pub fn input_schema() -> Value {
    let list = |description: &str| json!({ "type": "array", "items": { "type": "string" }, "description": description });
    json!({
        "type": "object",
        "properties": {
            "input": { "type": "string", "description": "The table, header row first." },
            "where": list("Conditions, e.g. [\"price >= 10\", \"city = Oslo\", \"name contains ann\"]. Operators: = != > >= < <= contains."),
            "group_by": list("Columns to group by."),
            "aggregate": list("What to work out, e.g. [\"count\", \"sum(price)\", \"p90(latency)\"]."),
            "sort_by": { "type": "string", "description": "A column of the result, e.g. `price` or `sum(price)`." },
            "descending": { "type": "boolean", "description": "true for highest or newest first. Default false: lowest first." },
            "limit": { "type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "description": format!("Most rows to return. Default {DEFAULT_LIMIT}.") }
        },
        "required": ["input"],
        "additionalProperties": false
    })
}

pub fn dispatch(args: &Value) -> McpCallResult {
    match run(args) {
        Ok(text) => ok(text),
        Err(e) => err(e),
    }
}

fn run(args: &Value) -> Result<String, String> {
    let input = args.get("input").and_then(Value::as_str).ok_or("missing required `input` argument (string)")?;
    if input.len() > MAX_INPUT_BYTES {
        return Err(format!("input is {} bytes; max is {MAX_INPUT_BYTES}", input.len()));
    }
    let (mut table, mut notes) = Table::read(input)?;
    let conditions = strings(args, "where")?;
    let groups = strings(args, "group_by")?;
    let mut aggregates = strings(args, "aggregate")?;
    let sort_by = args.get("sort_by").and_then(Value::as_str).filter(|s| !s.trim().is_empty());
    let descending = bool_arg(args, "descending", false)?;
    let limit = int_arg(args, "limit", DEFAULT_LIMIT)?.clamp(1, MAX_LIMIT) as usize;

    let total = table.rows.len();
    for condition in &conditions {
        let condition = Condition::parse(&table, condition)?;
        let mark = table.marks[condition.column];
        table.rows.retain(|row| condition.holds(&row[condition.column], mark));
    }
    let matching = table.rows.len();
    let plain = groups.is_empty() && aggregates.is_empty();
    let mut head = if conditions.is_empty() {
        count(total, "row")
    } else {
        format!("{matching} of {} match", count(total, "row"))
    };

    if plain && conditions.is_empty() && sort_by.is_none() && args.get("limit").is_none_or(Value::is_null) {
        return Ok(with_notes(format!("{head}, {}.\n{}", count(table.headers.len(), "column"), table.summary()), &notes));
    }
    if !plain {
        if aggregates.is_empty() {
            aggregates.push("count".into());
        }
        table = table.grouped(&groups, &aggregates, &mut notes)?;
        if !groups.is_empty() {
            head.push_str(&format!(", {}", count(table.rows.len(), "group")));
        }
    }
    if let Some(name) = sort_by {
        table.sort(name, descending).map_err(|e| {
            if plain { e } else { format!("{e}. To sort the rows themselves, leave out `group_by` and `aggregate`") }
        })?;
    }
    if table.rows.len() > limit {
        head.push_str(&format!(", the first {limit} shown"));
        table.rows.truncate(limit);
    }
    Ok(with_notes(format!("{head}:\n{}", table.csv()?), &notes))
}

fn count(n: usize, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

fn with_notes(mut text: String, notes: &[String]) -> String {
    for note in notes {
        text.push_str(&format!("\nNote: {note}"));
    }
    text
}

/// A list argument, also when a model sent one string for it.
fn strings(args: &Value, key: &str) -> Result<Vec<String>, String> {
    let bad = || format!("`{key}` must be a list of strings");
    let list = match args.get(key) {
        None | Some(Value::Null) => return Ok(Vec::new()),
        Some(Value::Array(list)) => list.clone(),
        Some(Value::String(s)) => match serde_json::from_str(s) {
            Ok(Value::Array(list)) => list,
            _ => vec![Value::from(s.as_str())],
        },
        Some(_) => return Err(bad()),
    };
    let texts = list.iter().map(|v| v.as_str().map(|s| s.trim().to_string()).ok_or_else(bad));
    Ok(texts.collect::<Result<Vec<_>, _>>()?.into_iter().filter(|s| !s.is_empty()).collect())
}

/// `name` without the quotes, backticks or brackets SQL puts around one.
fn unquoted(name: &str) -> &str {
    let name = name.trim();
    for (open, close) in [('"', '"'), ('\'', '\''), ('`', '`'), ('[', ']')] {
        if let Some(inner) = name.strip_prefix(open).and_then(|n| n.strip_suffix(close)) {
            return inner;
        }
    }
    name
}

struct Table {
    headers: Vec<String>,
    /// Each as long as `headers`.
    rows: Vec<Vec<String>>,
    /// Each column's decimal mark, `.` or `,`.
    marks: Vec<char>,
    /// What it was separated by, and is written with.
    separator: u8,
}

impl Table {
    /// The table in `input`, with a note on the rows that don't fit it.
    fn read(input: &str) -> Result<(Self, Vec<String>), String> {
        let input = input.trim_start_matches('\u{FEFF}').trim_matches(['\n', '\r']);
        let markdown = input.trim_start().starts_with('|');
        let separator = if markdown { b',' } else { separator_of(input) };
        let mut records: Vec<Vec<String>> = if markdown {
            input
                .lines()
                .map(|l| l.trim().trim_start_matches('|').trim_end_matches('|'))
                .map(|l| l.split('|').map(|c| c.trim().to_string()).collect::<Vec<_>>())
                // The line under the header, and blank ones.
                .filter(|cells| !cells.iter().all(|c| c.trim_matches([':', '-']).is_empty()))
                .collect()
        } else {
            csv::ReaderBuilder::new()
                .delimiter(separator)
                .has_headers(false)
                .flexible(true)
                .trim(csv::Trim::All)
                .from_reader(input.as_bytes())
                .records()
                .map(|r| r.map(|r| r.iter().map(str::to_owned).collect()).map_err(|e| format!("can't read the table: {e}")))
                .collect::<Result<_, _>>()?
        };
        if records.len() < 2 {
            return Err("the table needs a header row and at least one more".into());
        }
        let mut taken = HashSet::new();
        let headers: Vec<String> = records
            .remove(0)
            .into_iter()
            .enumerate()
            .map(|(i, name)| match name {
                _ if name.is_empty() => format!("column {}", i + 1),
                _ if !taken.insert(name.clone()) => format!("{name} ({})", i + 1),
                _ => name,
            })
            .collect();
        if headers.len() * records.len() > MAX_CELLS {
            return Err(format!("the table is too big: over {MAX_CELLS} cells"));
        }
        let uneven = records.iter().filter(|r| r.len() != headers.len()).count();
        for row in &mut records {
            row.resize(headers.len(), String::new());
        }
        let marks = (0..headers.len())
            .map(|c| decimal_mark(records.iter().map(|r| r[c].as_str()), if separator == b';' { ',' } else { '.' }))
            .collect();
        let notes = if uneven > 0 {
            vec![format!(
                "{} didn't have {} cells — an unquoted separator inside a cell, perhaps — so its values may be under the wrong columns.",
                count(uneven, "row"),
                headers.len()
            )]
        } else {
            Vec::new()
        };
        Ok((Self { headers, rows: records, marks, separator }, notes))
    }

    fn column(&self, name: &str) -> Result<usize, String> {
        let name = unquoted(name);
        self.headers
            .iter()
            .position(|h| h == name)
            .or_else(|| self.headers.iter().position(|h| h.to_lowercase() == name.to_lowercase()))
            .ok_or_else(|| {
                let known: Vec<String> = self.headers.iter().map(|h| format!("`{h}`")).collect();
                format!("there's no column `{name}` — the columns are {}", known.join(", "))
            })
    }

    /// The filled cells of a column.
    fn cells(&self, column: usize) -> Vec<&str> {
        self.rows.iter().map(|r| r[column].as_str()).filter(|c| !c.is_empty()).collect()
    }

    /// A line on each column: what it holds, and its figures or commonest
    /// values.
    fn summary(&self) -> String {
        let lines = self.headers.iter().enumerate().map(|(i, header)| {
            let cells = self.cells(i);
            let numbers: Vec<f64> = cells.iter().filter_map(|c| number(c, self.marks[i])).collect();
            let empty = self.rows.len() - cells.len();
            let empty = if empty > 0 { format!(", {empty} empty") } else { String::new() };
            // Mostly numbers is a number column with a few odd cells.
            if numbers.len() * 2 > cells.len() {
                let odd = cells.len() - numbers.len();
                let odd = if odd > 0 { format!(", {odd} not numbers") } else { String::new() };
                let figures: Vec<String> = ["sum", "mean", "median", "min", "max", "stdev"]
                    .iter()
                    .map(|f| (f, figure(f, &numbers)))
                    .filter(|(_, v)| !v.is_empty())
                    .map(|(f, v)| format!("{f} {v}"))
                    .collect();
                return format!("- {header}: {}{empty}{odd}; {}", count(numbers.len(), "number"), figures.join(", "));
            }
            let mut tally: HashMap<&str, usize> = HashMap::new();
            for c in &cells {
                *tally.entry(c).or_default() += 1;
            }
            let different = tally.len();
            let mut top: Vec<(&str, usize)> = tally.into_iter().collect();
            top.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
            let top: Vec<String> = top.iter().take(TOP_VALUES).map(|(v, n)| format!("{v} ({n})")).collect();
            let most = if different > TOP_VALUES { "; most common: " } else { ": " };
            format!("- {header}: text{empty}, {different} different{most}{}", top.join(", "))
        });
        lines.collect::<Vec<_>>().join("\n")
    }

    /// One row per combination of the `groups` columns, in the order they
    /// first come, with the `aggregates` worked out for each.
    fn grouped(&self, groups: &[String], aggregates: &[String], notes: &mut Vec<String>) -> Result<Self, String> {
        let keys = groups.iter().map(|g| self.column(g)).collect::<Result<Vec<_>, _>>()?;
        let aggregates = aggregates.iter().map(|a| self.aggregate(a)).collect::<Result<Vec<_>, _>>()?;
        let mut order: Vec<Vec<&str>> = Vec::new();
        let mut members: HashMap<Vec<&str>, Vec<&Vec<String>>> = HashMap::new();
        for row in &self.rows {
            let key: Vec<&str> = keys.iter().map(|k| row[*k].as_str()).collect();
            let rows = members.entry(key.clone()).or_default();
            if rows.is_empty() {
                order.push(key);
            }
            rows.push(row);
        }
        // Totals of nothing are still an answer: a count of 0.
        if keys.is_empty() && order.is_empty() {
            order.push(Vec::new());
        }
        let rows = order
            .iter()
            .map(|key| {
                let rows = members.get(key).map(Vec::as_slice).unwrap_or_default();
                let figures = aggregates.iter().map(|(function, column)| self.figure_of(function, *column, rows));
                key.iter().map(|k| k.to_string()).chain(figures).collect()
            })
            .collect();
        let mut told: Vec<usize> = Vec::new();
        for (function, column) in &aggregates {
            let Some(column) = column.filter(|c| !told.contains(c)) else { continue };
            let cells = self.cells(column);
            let odd = cells.iter().filter(|c| number(c, self.marks[column]).is_none()).count();
            let as_text = matches!(function.as_str(), "count" | "distinct") || (odd == cells.len() && matches!(function.as_str(), "min" | "max"));
            if odd > 0 && !as_text {
                told.push(column);
                notes.push(format!("{} in `{}` left out: not numbers.", count(odd, "value"), self.headers[column]));
            }
        }
        let headers: Vec<String> = keys
            .iter()
            .map(|k| self.headers[*k].clone())
            .chain(aggregates.iter().map(|(f, c)| c.map_or_else(|| f.clone(), |c| format!("{f}({})", self.headers[c]))))
            .collect();
        let marks = keys.iter().map(|k| self.marks[*k]).chain(aggregates.iter().map(|_| '.')).collect();
        Ok(Self { headers, rows, marks, separator: self.separator })
    }

    /// `sum(price)` as its function and column; `count` alone has none.
    fn aggregate(&self, text: &str) -> Result<(String, Option<usize>), String> {
        let (function, column) = match text.split_once('(') {
            Some((f, rest)) => (f, rest.trim_end().strip_suffix(')').ok_or_else(|| format!("`{text}` is missing its `)`"))?),
            None => (text, ""),
        };
        let function = function.trim().to_lowercase();
        let function = match function.as_str() {
            "avg" | "average" => "mean".into(),
            "std" | "stddev" => "stdev".into(),
            _ => function,
        };
        if !matches!(function.as_str(), "count" | "sum" | "mean" | "median" | "min" | "max" | "stdev" | "distinct")
            && percentile_of(&function).is_none()
        {
            return Err(format!(
                "can't work out `{text}` — write it like `sum(price)`, with count, sum, mean, median, min, max, stdev, distinct or p1 to p99"
            ));
        }
        match column.trim() {
            "" | "*" if function == "count" => Ok((function, None)),
            "" => Err(format!("`{function}` needs a column, like `{function}(price)`")),
            name => Ok((function, Some(self.column(name)?))),
        }
    }

    fn figure_of(&self, function: &str, column: Option<usize>, rows: &[&Vec<String>]) -> String {
        let Some(column) = column else { return rows.len().to_string() };
        let cells: Vec<&str> = rows.iter().map(|r| r[column].as_str()).filter(|c| !c.is_empty()).collect();
        match function {
            "count" => return cells.len().to_string(),
            "distinct" => return cells.iter().collect::<HashSet<_>>().len().to_string(),
            _ => {}
        }
        let numbers: Vec<f64> = cells.iter().filter_map(|c| number(c, self.marks[column])).collect();
        // The first and last of a column of dates, or names.
        if numbers.is_empty() && matches!(function, "min" | "max") {
            let found = if function == "min" { cells.iter().min() } else { cells.iter().max() };
            return found.map(|c| c.to_string()).unwrap_or_default();
        }
        figure(function, &numbers)
    }

    /// By number where a cell is one, then the text ones; empty cells last
    /// either way round.
    fn sort(&mut self, name: &str, descending: bool) -> Result<(), String> {
        let column = self.column(name)?;
        let mark = self.marks[column];
        self.rows.sort_by_cached_key(|row| SortKey {
            number: number(&row[column], mark),
            text: row[column].to_lowercase(),
            descending,
        });
        Ok(())
    }

    fn csv(&self) -> Result<String, String> {
        let mut out = csv::WriterBuilder::new().delimiter(self.separator).from_writer(Vec::new());
        for record in std::iter::once(&self.headers).chain(&self.rows) {
            out.write_record(record).map_err(|e| e.to_string())?;
        }
        let bytes = out.into_inner().map_err(|e| e.to_string())?;
        Ok(String::from_utf8_lossy(&bytes).trim_end().to_string())
    }
}

struct SortKey {
    number: Option<f64>,
    text: String,
    descending: bool,
}

impl Ord for SortKey {
    fn cmp(&self, other: &Self) -> Ordering {
        let turned = |o: Ordering| if self.descending { o.reverse() } else { o };
        match (self.number, other.number) {
            (Some(a), Some(b)) => turned(a.total_cmp(&b)),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => self
                .text
                .is_empty()
                .cmp(&other.text.is_empty())
                .then_with(|| turned(self.text.cmp(&other.text))),
        }
    }
}

impl PartialOrd for SortKey {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for SortKey {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for SortKey {}

/// Which separator the first two lines share the most of. A header alone
/// can mislead (`Name;Price, net`), as can a row of decimal commas.
fn separator_of(input: &str) -> u8 {
    let mut lines = input.lines();
    let (first, second) = (lines.next().unwrap_or_default(), lines.next().unwrap_or_default());
    let count_in = |line: &str, sep: char| {
        let mut quoted = false;
        line.chars().filter(|c| {
            quoted ^= *c == '"';
            *c == sep && !quoted
        })
        .count()
    };
    // `max_by_key` takes the last of equals, so the likeliest to appear
    // inside a cell comes first.
    [',', '|', ';', '\t']
        .into_iter()
        .max_by_key(|sep| count_in(first, *sep).min(count_in(second, *sep)))
        .filter(|sep| count_in(first, *sep) > 0)
        .map_or(b',', |sep| sep as u8)
}

/// The decimal mark a column uses, from the first cell that gives it away:
/// `1,5` and `1.234,5` can only be a comma, `1,234,567` only a point.
/// `1,234` could be either, and says nothing.
fn decimal_mark<'a>(cells: impl Iterator<Item = &'a str>, default: char) -> char {
    for cell in cells {
        let Some(at) = cell.rfind([',', '.']) else { continue };
        let (mark, other) = if cell[at..].starts_with(',') { (',', '.') } else { ('.', ',') };
        if cell.matches(mark).count() > 1 {
            return other;
        }
        let after = cell[at + 1..].chars().take_while(char::is_ascii_digit).count();
        if after != 3 || cell.contains(other) {
            return mark;
        }
    }
    default
}

/// `cell` as a number, with `mark` as its decimal mark: a currency or
/// percent sign and thousands separators are allowed, anything else isn't.
fn number(cell: &str, mark: char) -> Option<f64> {
    let sign_free = |s: &str| s.trim().trim_matches(['$', '€', '£', '¥', '%']).trim().to_string();
    let mut body = sign_free(cell);
    let mut negative = false;
    if let Some(rest) = body.strip_prefix(['-', '\u{2212}']) {
        negative = true;
        body = sign_free(rest);
    } else if let Some(rest) = body.strip_prefix('+') {
        body = sign_free(rest);
    }
    let (whole, fraction) = body.split_once(mark).unwrap_or((&body, ""));
    let grouping = |c: char| c.is_whitespace() || c == '\'' || (c != mark && matches!(c, ',' | '.'));
    let mut groups = whole.split(grouping);
    let first = groups.next().unwrap_or_default();
    let digits = |s: &str| s.chars().all(|c| c.is_ascii_digit());
    // `1.5e3`: the exponent of a number written by a program.
    let (fraction, exponent) = fraction.split_once(['e', 'E']).unwrap_or((fraction, "0"));
    let mut plain = first.to_string();
    for group in groups {
        if first.is_empty() || first.len() > 3 || group.len() != 3 || !digits(group) {
            return None;
        }
        plain.push_str(group);
    }
    if !digits(first) || !digits(fraction) || (first.is_empty() && fraction.is_empty()) {
        return None;
    }
    let value: f64 = format!("0{plain}.{fraction}0e{}", exponent.parse::<i16>().ok()?).parse().ok()?;
    Some(if negative { -value } else { value }).filter(|v| v.is_finite())
}

/// 90 for `p90`.
fn percentile_of(function: &str) -> Option<f64> {
    function.strip_prefix('p')?.parse::<f64>().ok().filter(|p| *p > 0.0 && *p < 100.0)
}

/// A figure of some numbers, empty when they have none (the mean of
/// nothing, the deviation of one).
fn figure(function: &str, numbers: &[f64]) -> String {
    let n = numbers.len() as f64;
    let sum: f64 = numbers.iter().sum();
    if function == "sum" {
        return format_number(sum);
    }
    if numbers.is_empty() || (function == "stdev" && numbers.len() < 2) {
        return String::new();
    }
    let value = match function {
        "mean" => sum / n,
        "stdev" => {
            let mean = sum / n;
            (numbers.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1.0)).sqrt()
        }
        _ => {
            let mut sorted = numbers.to_vec();
            sorted.sort_by(f64::total_cmp);
            let share = match function {
                "min" => 0.0,
                "max" => 1.0,
                "median" => 0.5,
                // The spreadsheet's PERCENTILE: between two values, in
                // proportion.
                p => percentile_of(p).unwrap_or(50.0) / 100.0,
            };
            let at = share * (n - 1.0);
            let (low, high) = (sorted[at.floor() as usize], sorted[at.ceil() as usize]);
            low + (high - low) * at.fract()
        }
    };
    format_number(value)
}

/// One `where` condition.
struct Condition {
    column: usize,
    operator: &'static str,
    value: String,
    number: Option<f64>,
}

/// Longest first, so `>=` isn't read as `>`.
const OPERATORS: [(&str, &str); 10] = [
    (">=", ">="),
    ("<=", "<="),
    ("!=", "!="),
    ("<>", "!="),
    ("==", "="),
    ("=", "="),
    (">", ">"),
    ("<", "<"),
    ("contains ", "contains"),
    ("CONTAINS ", "contains"),
];

impl Condition {
    fn parse(table: &Table, text: &str) -> Result<Self, String> {
        let condition = Self::read(table, text).ok_or_else(|| {
            let known: Vec<String> = table.headers.iter().map(|h| format!("`{h}`")).collect();
            format!(
                "can't read the condition `{text}` — write a column, an operator (= != > >= < <= contains) and a value, like `price >= 10`. The columns are {}",
                known.join(", ")
            )
        })?;
        // `price > 5 and city = Oslo` would quietly compare price with the
        // text `5 and city = Oslo`.
        let lower = condition.value.to_lowercase();
        for joiner in [" and ", " or "] {
            for (at, _) in lower.match_indices(joiner) {
                if condition.value.get(at + joiner.len()..).is_some_and(|rest| Self::read(table, rest).is_some()) {
                    return Err(format!(
                        "`{text}` holds two conditions — give each as its own entry in `where`; they must all hold (there is no `or`)"
                    ));
                }
            }
        }
        Ok(condition)
    }

    fn read(table: &Table, text: &str) -> Option<Self> {
        let text = text.trim();
        // The longest header it starts with: `price` and `price net` may
        // both be columns.
        let (column, rest) = table
            .headers
            .iter()
            .enumerate()
            .flat_map(|(i, h)| {
                [h.clone(), format!("\"{h}\""), format!("'{h}'"), format!("`{h}`"), format!("[{h}]")].map(|written| (i, written))
            })
            .filter(|(_, written)| text.get(..written.len()).is_some_and(|start| start.to_lowercase() == written.to_lowercase()))
            .max_by_key(|(_, written)| written.len())
            .map(|(i, written)| (i, text[written.len()..].trim_start()))?;
        let (operator, value) =
            OPERATORS.iter().find_map(|(written, operator)| rest.strip_prefix(written).map(|value| (*operator, value)))?;
        let value = unquoted(value).to_string();
        let number = number(&value, '.');
        Some(Self { column, operator, value, number })
    }

    fn holds(&self, cell: &str, mark: char) -> bool {
        if self.operator == "contains" {
            return cell.to_lowercase().contains(&self.value.to_lowercase());
        }
        let order = match (self.number, number(cell, mark)) {
            (Some(value), Some(cell)) => cell.total_cmp(&value),
            // Not a number, against one: only ever unequal.
            (Some(_), None) => return self.operator == "!=",
            // An empty cell is neither before nor after anything.
            _ if cell.is_empty() && !matches!(self.operator, "=" | "!=") => return false,
            _ => cell.to_lowercase().cmp(&self.value.to_lowercase()),
        };
        match self.operator {
            "=" => order.is_eq(),
            "!=" => order.is_ne(),
            ">" => order.is_gt(),
            ">=" => order.is_ge(),
            "<" => order.is_lt(),
            _ => order.is_le(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SALES: &str = "City,Item,Price,Sold\n\
        Oslo,Lamp,10.50,2026-03-01\n\
        Kraków,Lamp,20,2026-01-15\n\
        oslo,\"Desk, oak\",\"1,200\",2026-02-10\n\
        Kraków,Chair,n/a,2026-04-02\n\
        Bergen,Chair,$30,\n";

    fn call(args: Value) -> String {
        let r = dispatch(&args);
        assert!(!r.is_error, "{}", r.content_text);
        r.content_text
    }

    fn refused(args: Value) -> String {
        let r = dispatch(&args);
        assert!(r.is_error, "{}", r.content_text);
        r.content_text
    }

    #[test]
    fn alone_it_summarises_the_columns() {
        assert_eq!(
            call(json!({"input": SALES})),
            "5 rows, 4 columns.\n\
             - City: text, 4 different: Kraków (2), Bergen (1), Oslo (1), oslo (1)\n\
             - Item: text, 3 different: Chair (2), Lamp (2), Desk, oak (1)\n\
             - Price: 4 numbers, 1 not numbers; sum 1260.5, mean 315.125, median 25, min 10.5, max 1200, stdev 589.970391206\n\
             - Sold: text, 1 empty, 4 different: 2026-01-15 (1), 2026-02-10 (1), 2026-03-01 (1), 2026-04-02 (1)"
        );
    }

    #[test]
    fn where_filters_by_number_text_and_date() {
        let rows = |conditions: Value| {
            let text = call(json!({"input": SALES, "where": conditions}));
            text.lines().skip(2).map(|l| l.split(',').nth(1).unwrap().to_string()).collect::<Vec<_>>()
        };
        assert_eq!(rows(json!(["price > 15"])), ["Lamp", "\"Desk", "Chair"]);
        assert_eq!(rows(json!(["Price >= 20", "city = KRAKÓW"])), ["Lamp"]);
        assert_eq!(rows(json!(["sold < 2026-02-28"])), ["Lamp", "\"Desk"], "an empty date isn't early");
        assert_eq!(rows(json!(["item contains DESK"])), ["\"Desk"]);
        assert_eq!(rows(json!(["price != 20"])).len(), 4);
        assert_eq!(rows(json!("\"City\" = 'oslo'")), ["Lamp", "\"Desk"]);
        assert!(call(json!({"input": SALES, "where": ["price > 5000"]})).starts_with("0 of 5 rows match"));
    }

    #[test]
    fn groups_come_with_their_figures_and_what_was_left_out() {
        assert_eq!(
            call(json!({
                "input": SALES,
                "group_by": ["item"],
                "aggregate": ["count", "sum(price)", "avg(Price)", "max(sold)"],
                "sort_by": "sum(price)",
                "descending": true,
            })),
            "5 rows, 3 groups:\n\
             Item,count,sum(Price),mean(Price),max(Sold)\n\
             \"Desk, oak\",1,1200,1200,2026-02-10\n\
             Lamp,2,30.5,15.25,2026-03-01\n\
             Chair,2,30,30,2026-04-02\n\
             Note: 1 value in `Price` left out: not numbers."
        );
        assert_eq!(call(json!({"input": SALES, "aggregate": ["count"], "where": ["price > 5000"]})), "0 of 5 rows match:\ncount\n0");
        assert!(call(json!({"input": SALES, "group_by": "city"})).contains("Kraków,2"));
    }

    #[test]
    fn figures_match_a_spreadsheets() {
        let input = format!("n\n{}", (1..=10).map(|n| n.to_string()).collect::<Vec<_>>().join("\n"));
        assert_eq!(
            call(json!({"input": input, "aggregate": ["p90(n)", "median(n)", "stdev(n)", "distinct(n)", "p25(n)"]})),
            "10 rows:\np90(n),median(n),stdev(n),distinct(n),p25(n)\n9.1,5.5,3.0276503541,10,3.25"
        );
        // Not 0.30000000000000004.
        assert!(call(json!({"input": "n\n0.1\n0.2", "aggregate": ["sum(n)"]})).ends_with("\n0.3"));
    }

    #[test]
    fn sorting_puts_numbers_in_order_and_blanks_last() {
        let input = "n\n10\n9\nx\n\"\"\n100";
        let order = |descending: bool| {
            let text = call(json!({"input": input, "sort_by": "N", "descending": descending}));
            text.lines().skip(2).map(str::to_owned).collect::<Vec<_>>()
        };
        assert_eq!(order(false), ["9", "10", "100", "x", "\"\""]);
        assert_eq!(order(true), ["100", "10", "9", "x", "\"\""]);
        let text = call(json!({"input": input, "sort_by": "n", "limit": 2}));
        assert_eq!(text, "5 rows, the first 2 shown:\nn\n9\n10");
    }

    #[test]
    fn the_separator_is_found() {
        for (input, want) in [
            ("a\tb\n1\t2", "a\tb\n1\t2"),
            ("a;b, net\n1,5;2,5", "a;b, net\n1,5;2,5"),
            ("a|b\n1|2", "a|b\n1|2"),
            ("| a | b |\n|---|:-:|\n| 1 | 2 |", "a,b\n1,2"),
            ("\u{FEFF}a,b\r\n1,2\r\n", "a,b\n1,2"),
        ] {
            let text = call(json!({"input": input, "limit": 10}));
            assert_eq!(text, format!("1 row:\n{want}"), "{input:?}");
        }
    }

    /// The same digits are a different number under the other convention, so
    /// a column is read one way throughout.
    #[test]
    fn decimal_commas_are_told_from_thousands() {
        let sum = |input: &str| call(json!({"input": input, "aggregate": ["sum(n)"]})).lines().nth(2).unwrap().to_string();
        assert_eq!(sum("n;x\n1,234;a\n2,5;b"), "3.734");
        assert_eq!(sum("n;x\n1.234,50;a\n2;b"), "1236.5");
        assert_eq!(sum("n;x\n1234.50;a\n2.25;b"), "1236.75");
        assert_eq!(sum("n,x\n\"1,234\",a\n\"2,345,678\",b"), "2346912");
        assert_eq!(sum("n\tx\n1,234\ta\n0,5\tb"), "1.734");
        assert_eq!(sum("n\tx\n1 234 567 €\ta\n-€5\tb"), "1234562");
    }

    #[test]
    fn only_numbers_read_as_numbers() {
        for (cell, want) in [
            ("12%", Some(12.0)),
            ("\u{2212}3", Some(-3.0)),
            ("+1.5e3", Some(1500.0)),
            (".5", Some(0.5)),
            ("007", Some(7.0)),
            ("", None),
            ("-", None),
            ("nan", None),
            ("inf", None),
            ("10 kg", None),
            ("1,23", None),
            ("12 34", None),
            ("1.2.3", None),
            ("2026-01-02", None),
            ("1e999", None),
        ] {
            assert_eq!(number(cell, '.'), want, "{cell:?}");
        }
    }

    #[test]
    fn rows_that_dont_fit_are_reported() {
        let text = call(json!({"input": "a,b\n1,2\n3,4,5\n6", "aggregate": ["sum(b)"]}));
        assert!(text.contains("Note: 2 rows didn't have 2 cells"), "{text}");
    }

    #[test]
    fn mistakes_are_explained() {
        assert!(refused(json!({"input": SALES, "where": ["cost > 5"]})).contains("`Price`"));
        assert!(refused(json!({"input": SALES, "where": ["price > 5 and city = Oslo"]})).contains("two conditions"));
        assert!(refused(json!({"input": SALES, "group_by": ["town"]})).contains("no column `town`"));
        assert!(refused(json!({"input": SALES, "aggregate": ["total(price)"]})).contains("sum(price)"));
        assert!(refused(json!({"input": SALES, "aggregate": ["sum"]})).contains("needs a column"));
        assert!(refused(json!({"input": "just,a,header"})).contains("header row"));
        let bomb = format!("{}\n{}", "a,".repeat(5_000), "1\n".repeat(5_000));
        assert!(refused(json!({"input": bomb})).contains("too big"));
        let grouped = json!({"input": SALES, "group_by": ["city"], "sort_by": "price"});
        assert!(refused(grouped).contains("leave out `group_by`"));
        // A value may hold the word all the same.
        assert!(call(json!({"input": SALES, "where": ["item = Bed and breakfast"]})).starts_with("0 of 5"));
    }

    #[test]
    fn repeated_and_missing_headers_get_names() {
        let text = call(json!({"input": "a,a,\n1,2,3"}));
        assert!(text.contains("- a (2): ") && text.contains("- column 3: "), "{text}");
    }
}
