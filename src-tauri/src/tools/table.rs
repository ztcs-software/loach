//! Built-in `table` tool — filter, group and total CSV-like text. Models
//! lose count adding up a column by eye.
//!
//! The table comes in the call or, where the model also has `read_file`,
//! from a file in the chat's folder ([`offer_files`]): writing a long one
//! out again is slow, and a chance to miscopy it.
//!
//! What it can't read, it says: a cell that isn't a number is left out of a
//! total and counted in a note, and so is a row with the wrong number of
//! cells — a wrong total with nothing to show for it is what the model
//! would have given without the tool.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::Path;

use super::builtin::BUILTIN_SERVER_ID;
use super::calculate::{format_digits, format_number};
use super::{bool_arg, err, int_arg, ok, str_arg, Exact};
use serde_json::{json, Value};

use crate::db::Database;
use crate::mcp::{McpCallResult, McpToolDef};

pub const TOOL_NAME: &str = "table";

const MAX_INPUT_BYTES: usize = 1024 * 1024;
const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
/// Kept under what the model is shown of any tool's result, so the rows a
/// result says it shows are the ones the model gets.
const MAX_OUTPUT_BYTES: usize = crate::providers::MAX_TOOL_RESULT_BYTES - 4 * 1024;
/// Short rows are filled up to the header's width, so a wide header over
/// many of them holds far more than the input did.
const MAX_CELLS: usize = 3_000_000;
const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 500;
/// Values a text column's summary lists, the commonest first.
const TOP_VALUES: usize = 5;
const MAX_VALUE_CHARS: usize = 60;
/// Conditions, groups or aggregates in one call; each goes over every row.
const MAX_LIST: usize = 20;

/// Give `table` its `path` argument in a list of `tools` that also has
/// `read_file`, and only there: it reads the same files, so an agent or
/// sub-agent kept from them mustn't reach them through this. Called once
/// the list is final.
pub fn offer_files(tools: &mut [McpToolDef]) {
    let builtin = |t: &McpToolDef, name: &str| t.server_id == BUILTIN_SERVER_ID && t.name == name;
    let files = tools.iter().any(|t| builtin(t, super::fs::READ_FILE));
    if let Some(table) = tools.iter_mut().find(|t| builtin(t, TOOL_NAME)) {
        table.description = Some(tool_description(files).to_string());
        table.input_schema = input_schema(files);
    }
}

/// Whether `def` is this tool without leave to read files: it wasn't
/// offered `path`, or Workspace files was switched off since.
pub fn kept_from_files(db: &Database, def: &McpToolDef) -> bool {
    def.server_id == BUILTIN_SERVER_ID
        && def.name == TOOL_NAME
        && (def.input_schema["properties"]["path"].is_null() || super::builtin::switched_off(db, super::fs::READ_FILE))
}

/// `files`: with the `path` argument.
pub fn tool_description(files: bool) -> &'static str {
    if files {
        "Filter, group, total or sort a table: a CSV-like file in the \
         workspace (`path`) or one written in the call (`input`) — separated \
         by commas, tabs, `;` or `|`, or a Markdown table — with a header row. \
         Use this rather than adding up or counting rows yourself, and give \
         `path` rather than reading a file first. With only the table it \
         summarises every column, a good first look at a file. `where` \
         conditions must all hold; `=` and `contains` ignore case, and dates \
         compare correctly as YYYY-MM-DD. `aggregate` takes count, sum, mean, \
         median, min, max, stdev (sample), distinct or a percentile like p90, \
         for the whole table or for each `group_by`."
    } else {
        TEXT_ONLY
    }
}

const TEXT_ONLY: &str =
    "Filter, group, total or sort a table given as text: CSV, TSV, `;` or \
     `|` separated, or a Markdown table, with a header row. Use this rather \
     than adding up or counting rows yourself. With only `input` it \
     summarises every column. `where` conditions must all hold; `=` and \
     `contains` ignore case, and dates compare correctly as YYYY-MM-DD. \
     `aggregate` takes count, sum, mean, median, min, max, stdev (sample), \
     distinct or a percentile like p90, for the whole table or for each \
     `group_by`.";

pub fn input_schema(files: bool) -> Value {
    let list = |description: &str| json!({ "type": "array", "items": { "type": "string" }, "description": description });
    let mut schema = json!({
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
    });
    if files {
        schema["properties"]["path"] =
            json!({ "type": "string", "description": "A file relative to the workspace root, e.g. `data/sales.csv`. Instead of `input`." });
        schema["required"] = json!([]);
    }
    schema
}

/// `root`: the chat's folder, when the call may read files in it.
pub fn dispatch(root: Option<&Path>, args: &Value) -> McpCallResult {
    match run(root, args) {
        Ok(text) => ok(text),
        Err(e) => err(e),
    }
}

/// The text of the file at `path`, and a note on how it was read.
fn read_file(root: Option<&Path>, path: &str) -> Result<(String, Option<String>), String> {
    let root = root.ok_or("`table` can't read files here — give the table itself as `input`")?;
    super::fs::read_table_file(root, path, MAX_FILE_BYTES).map_err(|e| {
        let lower = path.trim().to_lowercase();
        if [".xlsx", ".xls", ".ods", ".numbers"].iter().any(|end| lower.ends_with(end)) {
            format!("{e}. A spreadsheet has to be saved as CSV first")
        } else {
            e
        }
    })
}

fn run(root: Option<&Path>, args: &Value) -> Result<String, String> {
    let text = |key: &str| args.get(key).and_then(Value::as_str).filter(|s| !s.trim().is_empty());
    let (mut table, mut notes) = match (text("path"), text("input")) {
        (Some(_), Some(_)) => return Err("give either `path` or `input`, not both".into()),
        (Some(path), None) => {
            let (input, note) = read_file(root, path)?;
            let (table, mut notes) = Table::read(&input)?;
            notes.extend(note);
            (table, notes)
        }
        (None, Some(input)) if input.len() > MAX_INPUT_BYTES => {
            return Err(format!("input is {} bytes; max is {MAX_INPUT_BYTES}", input.len()));
        }
        (None, Some(input)) => Table::read(input)?,
        (None, None) if root.is_some() => return Err("give the table: a file's `path`, or its text as `input`".into()),
        (None, None) => return Err("missing required `input` argument (string)".into()),
    };
    let conditions = strings(args, "where")?;
    let groups = strings(args, "group_by")?;
    let mut aggregates = strings(args, "aggregate")?;
    let sort_by = str_arg(args, "sort_by")?.filter(|s| !s.trim().is_empty());
    let descending = bool_arg(args, "descending", false)?;
    let limit = int_arg(args, "limit", DEFAULT_LIMIT)?.clamp(1, MAX_LIMIT) as usize;

    let total = table.rows.len();
    for text in &conditions {
        let condition = Condition::parse(&table, text)?;
        let column = condition.column;
        let mark = table.marks[column];
        // A guessed value (`folding chair` for `Chair, folding`) finds
        // nothing, which would pass for there being none: say what the
        // column does hold.
        if !table.rows.is_empty() && !table.rows.iter().any(|row| condition.holds(&row[column], mark)) {
            let rest = if table.rows.len() < total { " among the rows the other conditions left" } else { "" };
            notes.push(format!("nothing matched `{text}`{rest}. {}", table.describe(column)));
        }
        table.rows.retain(|row| condition.holds(&row[column], mark));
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
    let (rows, shown) = table.csv(limit)?;
    if shown < table.rows.len() {
        head.push_str(&format!(", the first {shown} shown"));
    }
    Ok(with_notes(format!("{head}:\n{rows}"), &notes))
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
    if list.len() > MAX_LIST {
        return Err(format!("`{key}` has {} entries; max is {MAX_LIST}", list.len()));
    }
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
        let mut unclear: Vec<String> = Vec::new();
        let marks = (0..headers.len())
            .map(|c| {
                let (mark, either) = decimal_mark(records.iter().map(|r| r[c].as_str()), if separator == b';' { ',' } else { '.' });
                if let Some((cell, value)) = either.and_then(|cell| Some((cell, number(cell, mark)?))) {
                    unclear.push(format!("`{cell}` in `{}` read as {}", headers[c], format_number(value.value)));
                }
                mark
            })
            .collect();
        let mut notes = if uneven > 0 {
            vec![format!(
                "{} didn't have {} cells — an unquoted separator inside a cell, perhaps — so its values may be under the wrong columns.",
                count(uneven, "row"),
                headers.len()
            )]
        } else {
            Vec::new()
        };
        if !unclear.is_empty() {
            let more = unclear.len().saturating_sub(5);
            unclear.truncate(5);
            if more > 0 {
                unclear.push(format!("and {} more", count(more, "column")));
            }
            notes.push(format!(
                "nothing in the column tells a decimal mark from a thousands separator: {}.",
                unclear.join(", ")
            ));
        }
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

    /// Whether a column is a number column: mostly numbers, perhaps with a
    /// few odd cells.
    fn holds_numbers(&self, column: usize) -> bool {
        let cells = self.cells(column);
        cells.iter().filter(|c| number(c, self.marks[column]).is_some()).count() * 2 > cells.len()
    }

    /// What a column holds: its figures, or its commonest values.
    fn describe(&self, column: usize) -> String {
        let header = &self.headers[column];
        let cells = self.cells(column);
        let numbers: Vec<Exact> = cells.iter().filter_map(|c| number(c, self.marks[column])).collect();
        let empty = self.rows.len() - cells.len();
        let empty = if empty > 0 { format!(", {empty} empty") } else { String::new() };
        if self.holds_numbers(column) {
            let odd = cells.len() - numbers.len();
            let odd = if odd > 0 { format!(", {odd} not numbers") } else { String::new() };
            let figures: Vec<String> = ["sum", "mean", "median", "min", "max", "stdev"]
                .iter()
                .map(|f| (f, figure(f, &numbers)))
                .filter(|(_, v)| !v.is_empty())
                .map(|(f, v)| format!("{f} {v}"))
                .collect();
            return format!("{header}: {}{empty}{odd}; {}", count(numbers.len(), "number"), figures.join(", "));
        }
        let mut tally: HashMap<&str, usize> = HashMap::new();
        for c in &cells {
            *tally.entry(c).or_default() += 1;
        }
        let different = tally.len();
        let mut top: Vec<(&str, usize)> = tally.into_iter().collect();
        top.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
        // An id or a name on every row has no commonest value.
        let all_once = top.first().is_none_or(|(_, n)| *n == 1);
        let top: Vec<String> = top
            .iter()
            .take(TOP_VALUES)
            .map(|(v, n)| if all_once { clipped(v) } else { format!("{} ({n})", clipped(v)) })
            .collect();
        let most = match different > TOP_VALUES {
            true if all_once => "; for example: ",
            true => "; most common: ",
            false => ": ",
        };
        format!("{header}: text{empty}, {different} different{most}{}", top.join(", "))
    }

    /// A line on each column.
    fn summary(&self) -> String {
        let lines = (0..self.headers.len()).map(|column| format!("- {}", self.describe(column)));
        let mut out = String::new();
        for (i, line) in lines.enumerate() {
            if out.len() + line.len() > MAX_OUTPUT_BYTES {
                out.push_str(&format!("\n… and {} more columns", self.headers.len() - i));
                break;
            }
            if i > 0 {
                out.push('\n');
            }
            out.push_str(&line);
        }
        out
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
        let numbers: Vec<Exact> = cells.iter().filter_map(|c| number(c, self.marks[column])).collect();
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

    /// The header and up to `limit` rows, as many as fit
    /// [`MAX_OUTPUT_BYTES`], and how many rows that was.
    fn csv(&self, limit: usize) -> Result<(String, usize), String> {
        let mut out = csv::WriterBuilder::new().delimiter(self.separator).from_writer(Vec::new());
        let (mut written, mut fits) = (0, 0);
        for record in std::iter::once(&self.headers).chain(self.rows.iter().take(limit)) {
            out.write_record(record).map_err(|e| e.to_string())?;
            out.flush().map_err(|e| e.to_string())?;
            if out.get_ref().len() > MAX_OUTPUT_BYTES {
                break;
            }
            written += 1;
            fits = out.get_ref().len();
        }
        if written == 0 || (written == 1 && !self.rows.is_empty()) {
            return Err("the rows are too long to show — use `aggregate` to work out what you need from them".into());
        }
        let mut bytes = out.into_inner().map_err(|e| e.to_string())?;
        bytes.truncate(fits);
        Ok((String::from_utf8_lossy(&bytes).trim_end().to_string(), written - 1))
    }
}

/// A cell as a summary lists it: on one line, and not a whole paragraph.
fn clipped(cell: &str) -> String {
    let line = cell.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= MAX_VALUE_CHARS {
        return line;
    }
    format!("{}…", line.chars().take(MAX_VALUE_CHARS).collect::<String>())
}

struct SortKey {
    number: Option<Exact>,
    text: String,
    descending: bool,
}

impl Ord for SortKey {
    fn cmp(&self, other: &Self) -> Ordering {
        let turned = |o: Ordering| if self.descending { o.reverse() } else { o };
        match (self.number, other.number) {
            (Some(a), Some(b)) => turned(a.cmp(&b)),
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

/// The decimal mark a column uses, from the first cell that is a number
/// under only one of the two: `1,5`, `0,250` and `1.234,5` can only be a
/// comma, `1,234,567` only a point. `1,234` could be either, and text says
/// nothing. With only the `default` to go by, a cell that could be either.
fn decimal_mark<'a>(cells: impl Iterator<Item = &'a str>, default: char) -> (char, Option<&'a str>) {
    let mut either = None;
    for cell in cells.filter(|c| c.contains([',', '.'])) {
        match (number(cell, '.'), number(cell, ',')) {
            (Some(_), None) => return ('.', None),
            (None, Some(_)) => return (',', None),
            (Some(_), Some(_)) => either = either.or(Some(cell)),
            (None, None) => {}
        }
    }
    (default, either)
}

/// `cell` as a number, with `mark` as its decimal mark: a currency or
/// percent sign and thousands separators are allowed (but none after a
/// leading `0`: `0.250` isn't 250), anything else isn't.
fn number(cell: &str, mark: char) -> Option<Exact> {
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
        if first.is_empty() || first.starts_with('0') || first.len() > 3 || group.len() != 3 || !digits(group) {
            return None;
        }
        plain.push_str(group);
    }
    if !digits(first) || !digits(fraction) || (first.is_empty() && fraction.is_empty()) {
        return None;
    }
    let exponent = exponent.parse::<i16>().ok()?;
    let value: f64 = format!("0{plain}.{fraction}0e{exponent}").parse().ok()?;
    let whole = plain.parse::<i128>().ok().filter(|_| exponent == 0 && fraction.chars().all(|c| c == '0'));
    Some(if negative { Exact::new(-value, whole.map(|n| -n)) } else { Exact::new(value, whole) }).filter(|n| n.value.is_finite())
}

/// 90 for `p90`.
fn percentile_of(function: &str) -> Option<f64> {
    function.strip_prefix('p')?.parse::<f64>().ok().filter(|p| *p > 0.0 && *p < 100.0)
}

/// `value`, worked out from numbers up to `largest`, to the digits an f64 can
/// be sure of: 15, since 12 cut the cents off a total in the billions, but
/// none past `largest`'s own 15, or 100.1 less 100 is 0.0999999999999943.
fn worked_out(value: f64, largest: f64) -> String {
    let decimals = 14 - largest.max(f64::MIN_POSITIVE).log10().floor() as i32;
    let rounded = usize::try_from(decimals).ok().and_then(|d| format!("{value:.d$}").parse().ok());
    format_digits(rounded.unwrap_or(value), 15)
}

/// The sum, with what each addition rounds off kept and added at the end
/// (Neumaier's): ten thousand 0.1s came to 1000.00000000016.
fn total(numbers: &[Exact]) -> f64 {
    let (mut sum, mut lost) = (0.0f64, 0.0);
    for Exact { value, .. } in numbers {
        let next = sum + value;
        lost += if sum.abs() >= value.abs() { (sum - next) + value } else { (value - next) + sum };
        sum = next;
    }
    sum + lost
}

/// One of a column's own numbers, with every digit it has.
fn own_figure(n: &Exact) -> String {
    match n.whole {
        Some(whole) => whole.to_string(),
        None if (1e-4..1e15).contains(&n.value.abs()) => n.value.to_string(),
        None => format!("{:e}", n.value),
    }
}

/// A figure of some numbers, empty when they have none (the mean of
/// nothing, the deviation of one).
fn figure(function: &str, numbers: &[Exact]) -> String {
    let n = numbers.len() as f64;
    let sum = total(numbers);
    let largest = numbers.iter().map(|n| n.value.abs()).fold(0.0, f64::max);
    if function == "sum" {
        let whole = numbers.iter().try_fold(0i128, |sum, n| sum.checked_add(n.whole?));
        return whole.map_or_else(|| worked_out(sum, largest), |sum| sum.to_string());
    }
    if numbers.is_empty() || (function == "stdev" && numbers.len() < 2) {
        return String::new();
    }
    match function {
        "mean" => worked_out(sum / n, largest),
        "stdev" => {
            let mean = sum / n;
            format_number((numbers.iter().map(|x| (x.value - mean).powi(2)).sum::<f64>() / (n - 1.0)).sqrt())
        }
        _ => {
            let mut sorted = numbers.to_vec();
            sorted.sort();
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
            if low == high {
                return own_figure(&low);
            }
            worked_out(low.value + (high.value - low.value) * at.fract(), largest)
        }
    }
}

/// One `where` condition.
struct Condition {
    column: usize,
    operator: &'static str,
    value: String,
    number: Option<Exact>,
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
        for joiner in [" and ", " or ", "&&", "||"] {
            for (at, _) in lower.match_indices(joiner) {
                if condition.value.get(at + joiner.len()..).is_some_and(|rest| Self::read(table, rest).is_some()) {
                    return Err(format!(
                        "`{text}` holds two conditions — give each as its own entry in `where`; they must all hold (there is no `or`)"
                    ));
                }
            }
        }
        // As text, `price > 10 USD` holds for 3.
        if matches!(condition.operator, "<" | "<=" | ">" | ">=") && condition.number.is_none() && table.holds_numbers(condition.column) {
            let (header, operator) = (&table.headers[condition.column], condition.operator);
            return Err(format!(
                "`{}` isn't a number, and `{header}` is a column of numbers — write just the number, like `{header} {operator} 10`",
                condition.value
            ));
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
        // As the column writes its numbers, else the other way: `9,5` and
        // `9.5` are both plain enough beside whole ones.
        let marks = if table.marks[column] == ',' { [',', '.'] } else { ['.', ','] };
        let number = marks.into_iter().find_map(|mark| number(&value, mark));
        Some(Self { column, operator, value, number })
    }

    fn holds(&self, cell: &str, mark: char) -> bool {
        if self.operator == "contains" {
            return cell.to_lowercase().contains(&self.value.to_lowercase());
        }
        // `code = 007` is after that code, not the number 7.
        let code = self.value.len() > 1 && self.value.starts_with('0') && self.value.bytes().all(|b| b.is_ascii_digit());
        let order = match (self.number, number(cell, mark)) {
            _ if code && matches!(self.operator, "=" | "!=") => cell.cmp(&self.value),
            (Some(value), Some(cell)) => cell.cmp(&value),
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
        let r = dispatch(None, &args);
        assert!(!r.is_error, "{}", r.content_text);
        r.content_text
    }

    fn refused(args: Value) -> String {
        let r = dispatch(None, &args);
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
             - Sold: text, 1 empty, 4 different: 2026-01-15, 2026-02-10, 2026-03-01, 2026-04-02"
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

    /// Asked about folding chairs in a file that has `Chair, folding`,
    /// gemma4 took "0 rows" to mean there were none.
    #[test]
    fn a_condition_nothing_matches_says_what_the_column_holds() {
        let text = call(json!({"input": SALES, "where": ["item = oak desk"], "aggregate": ["sum(price)"]}));
        assert!(
            text.ends_with("Note: nothing matched `item = oak desk`. Item: text, 3 different: Chair (2), Lamp (2), Desk, oak (1)"),
            "{text}"
        );
        let text = call(json!({"input": SALES, "where": ["city = oslo", "item = chair", "price > 1"]}));
        assert!(text.contains("nothing matched `item = chair` among the rows the other conditions left. Item: text, 2 different"), "{text}");
        assert_eq!(text.matches("nothing matched").count(), 1, "{text}");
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
        let none = call(json!({"input": SALES, "aggregate": ["count"], "where": ["price > 5000"]}));
        assert!(none.starts_with("0 of 5 rows match:\ncount\n0\nNote: nothing matched"), "{none}");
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
        // Text says nothing about the marks, whatever is in it.
        for text in ["n.a.", "...", "e.g. 5", "1.2.3", "12.03.2025"] {
            assert_eq!(sum(&format!("n,x\n{text},a\n10.50,b\n20.25,c\n1.500,d")), "32.25", "{text}");
        }
        // No thousands follow a `0`, or four digits.
        assert_eq!(sum("n;x\n0.250;a\n0.125;b"), "0.375");
        assert_eq!(sum("n\tx\n0,250\ta\n-0,125\tb"), "0.125");
        assert_eq!(sum("n;x\n1234.567;a\n12.345;b"), "1246.912");
    }

    #[test]
    fn a_number_that_could_be_two_is_said_to_be() {
        let sum = |input: &str| call(json!({"input": input, "aggregate": ["sum(kg)"]}));
        assert!(sum("kg;x\n12;a\n1.234;b").contains("`1.234` in `kg` read as 1234"));
        assert!(sum("kg\tx\n1.234\ta").contains("`1.234` in `kg` read as 1.234"));
        for settled in ["kg;x\n1.234;a\n0.5;b", "kg;x\n12;a", "kg;x\nn.a.;a\n3;b"] {
            assert!(!sum(settled).contains("read as"), "{settled:?}");
        }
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
            assert_eq!(number(cell, '.').map(|n| n.value), want, "{cell:?}");
        }
    }

    /// Compared as text, `price > 10 USD` held for 3, and `kwota > 9,5` on a
    /// column of decimal commas left out 100,0.
    #[test]
    fn a_value_is_read_as_its_column_writes_numbers() {
        let rows = |input: &str, condition: &str| {
            let text = call(json!({"input": input, "where": [condition]}));
            text.lines().skip(2).map(|l| l.split(';').next().unwrap().to_string()).collect::<Vec<_>>()
        };
        let kwota = "kwota;x\n100,0;a\n2,5;b\n9,9;c";
        assert_eq!(rows(kwota, "kwota > 9,5"), ["100,0", "9,9"]);
        assert_eq!(rows(kwota, "kwota > 9.5"), ["100,0", "9,9"]);
        assert_eq!(rows("n;x\n9;a\n10;b", "n > 9,5"), ["10"]);

        let price = "price,name\n100,a\n20,b\n3,c";
        let text = refused(json!({"input": price, "where": ["price > 10 USD"]}));
        assert!(text.contains("`10 USD` isn't a number") && text.contains("`price > 10`"), "{text}");
        for joined in ["price > 5 && name = a", "price > 5 || name = a"] {
            assert!(refused(json!({"input": price, "where": [joined]})).contains("two conditions"), "{joined}");
        }
    }

    /// Past an f64's digits, ids came out equal and figures were cut short.
    #[test]
    fn long_numbers_keep_their_digits() {
        let ids = "id,v\n1234567890123456788,a\n1234567890123456789,b\n1234567890123456787,c";
        let lines = |args: Value| call(args).lines().skip(2).map(str::to_owned).collect::<Vec<_>>();
        assert_eq!(lines(json!({"input": ids, "where": ["id = 1234567890123456789"]})), ["1234567890123456789,b"]);
        assert_eq!(lines(json!({"input": ids, "where": ["id > 1234567890123456787"]})).len(), 2);
        assert_eq!(lines(json!({"input": ids, "sort_by": "id", "limit": 1})), ["1234567890123456787,c"]);
        assert_eq!(
            lines(json!({"input": ids, "aggregate": ["min(id)", "max(id)", "median(id)", "sum(id)"]})),
            ["1234567890123456787,1234567890123456789,1234567890123456788,3703703670370370364"]
        );
        let money = "m\n12345678901.23\n0.01";
        assert_eq!(lines(json!({"input": money, "aggregate": ["sum(m)", "max(m)"]})), ["12345678901.24,12345678901.23"]);
        // The digits past the 12th aren't always the numbers' own.
        let tenths = format!("n\n{}", "0.1\n".repeat(10_000));
        assert_eq!(lines(json!({"input": tenths, "aggregate": ["sum(n)", "mean(n)"]})), ["1000,0.1"]);
        let balance = json!({"input": "n\n100.1\n-100", "aggregate": ["sum(n)", "mean(n)", "median(n)"]});
        assert_eq!(lines(balance), ["0.1,0.05,0.05"]);
        let tiny = json!({"input": "n\n0.00001\n0.00002\n1.5e20", "aggregate": ["min(n)", "max(n)", "median(n)"]});
        assert_eq!(lines(tiny), ["1e-5,1.5e20,2e-5"]);
        // A code with zeros in front is that code; a plain number still
        // finds one written so.
        let codes = "code,v\n7,a\n007,b";
        assert_eq!(lines(json!({"input": codes, "where": ["code = 007"]})), ["007,b"]);
        assert_eq!(lines(json!({"input": codes, "where": ["code = 7"]})).len(), 2);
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
    fn a_long_result_is_cut_to_what_the_model_sees() {
        let rows: String = (0..400).map(|i| format!("{i},{}\n", "x".repeat(200))).collect();
        let text = call(json!({"input": format!("n,note\n{rows}"), "limit": 400}));
        let shown: usize = text.split_once("the first ").unwrap().1.split_once(" shown").unwrap().0.parse().unwrap();
        assert!(text.len() < crate::providers::MAX_TOOL_RESULT_BYTES && shown > 100, "{shown}");
        assert_eq!(text.lines().count(), 2 + shown);

        let huge = json!({"input": format!("n,note\n1,{}", "x".repeat(50_000)), "limit": 5});
        assert!(refused(huge.clone()).contains("too long to show"));
        let text = call(json!({"input": huge["input"]}));
        assert!(text.ends_with(&format!("{}…", "x".repeat(MAX_VALUE_CHARS))), "{text}");

        let wide: Vec<String> = (0..3_000).map(|i| format!("column number {i}")).collect();
        let text = call(json!({"input": format!("{}\n{}", wide.join(","), "1,".repeat(2_999) + "1")}));
        assert!(text.len() < crate::providers::MAX_TOOL_RESULT_BYTES && text.contains(" more columns"), "{}", text.len());

        assert!(refused(json!({"input": SALES, "aggregate": vec!["count"; 21]})).contains("max is 20"));
    }

    fn folder() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("data")).unwrap();
        std::fs::write(root.join("data/sales.csv"), SALES).unwrap();
        (dir, root)
    }

    #[test]
    fn a_file_in_the_folder_reads_like_the_text() {
        let (_dir, root) = folder();
        let read = |args: Value| dispatch(Some(&root), &args);
        let from_file = read(json!({"path": "data/sales.csv", "aggregate": ["sum(price)"], "input": ""}));
        assert!(!from_file.is_error, "{}", from_file.content_text);
        assert_eq!(from_file.content_text, call(json!({"input": SALES, "aggregate": ["sum(price)"]})));
        assert!(!read(json!({"input": SALES})).is_error, "text still works beside a folder");

        for (args, why) in [
            (json!({"path": "data/sales.csv", "input": "a\n1"}), "not both"),
            (json!({}), "`path`"),
            (json!({"path": "data"}), "directory"),
            (json!({"path": "missing.csv"}), "not readable"),
        ] {
            let r = read(args);
            assert!(r.is_error && r.content_text.contains(why), "{why}: {}", r.content_text);
        }
        std::fs::write(root.join("book.xlsx"), b"PK\x03\x04\x00\x00\x00\x00").unwrap();
        assert!(read(json!({"path": "book.xlsx"})).content_text.contains("saved as CSV"));

        // Excel's own CSV in Poland: Windows-1250, `;` and decimal commas.
        let old = [&b"Miasto;Kwota\r\nKrak"[..], b"\xF3w;1234,50\r\n", b"\xA3\xF3d\x9F;0,50\r\n"].concat();
        std::fs::write(root.join("pl.csv"), old).unwrap();
        let text = read(json!({"path": "pl.csv", "aggregate": ["sum(kwota)"]})).content_text;
        assert!(text.contains("\n1235\n") && text.contains("Note: the file was read as windows-125"), "{text}");
    }

    #[test]
    fn files_outside_the_folder_stay_out_of_reach() {
        let (dir, root) = folder();
        std::fs::write(dir.path().join("secret.csv"), "a\n1").unwrap();
        let inner = root.join("data");
        for path in ["../secret.csv", "..\\secret.csv", &root.join("secret.csv").to_string_lossy()] {
            let r = dispatch(Some(&inner), &json!({"path": path}));
            assert!(r.is_error, "{path}: {}", r.content_text);
        }
        // And with no folder to read, or none this call may.
        assert!(refused(json!({"path": "data/sales.csv"})).contains("can't read files here"));
    }

    /// `path` comes and goes with `read_file`, so neither an agent's tool
    /// list nor a sub-agent's can be got round through this tool.
    #[test]
    fn it_reads_files_only_where_read_file_is_offered() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Database::open(&dir.path().join("loach.db")).unwrap();
        db.migrate().unwrap();
        db.set_setting("table_tool_enabled", "true").unwrap();
        db.set_setting(super::super::fs::SETTING_KEY, "true").unwrap();
        let table = |tools: &[McpToolDef]| tools.iter().find(|t| t.name == TOOL_NAME).unwrap().clone();

        let mut tools = super::super::builtin::enabled_builtin_defs(&db, true);
        assert!(kept_from_files(&db, &table(&tools)), "not until it's offered");
        offer_files(&mut tools);
        let offered = table(&tools);
        assert!(!kept_from_files(&db, &offered));
        assert!(offered.description.as_deref().unwrap().contains("`path`"));
        assert!(!kept_from_files(&db, &tools[0]), "says nothing of other tools");

        // A sub-agent's list, narrowed from this one.
        tools.retain(|t| t.name != super::super::fs::READ_FILE);
        offer_files(&mut tools);
        assert!(kept_from_files(&db, &table(&tools)));
        assert_eq!(table(&tools).input_schema, input_schema(false));

        // Workspace files switched off while a reply runs.
        db.set_setting(super::super::fs::SETTING_KEY, "false").unwrap();
        assert!(kept_from_files(&db, &offered));
    }

    #[test]
    fn repeated_and_missing_headers_get_names() {
        let text = call(json!({"input": "a,a,\n1,2,3"}));
        assert!(text.contains("- a (2): ") && text.contains("- column 3: "), "{text}");
    }
}
