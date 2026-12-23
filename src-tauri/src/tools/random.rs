//! Built-in `random` tool — numbers, dice, shuffles, picks and passwords.
//!
//! Asked for a random number, a model gives a likely one (37, 42, 7), and
//! its "shuffles" barely move anything. This draws from the operating
//! system's entropy through `rand`'s thread-local generator, which is
//! cryptographically secure — passwords come from it too.

use std::collections::HashSet;

use super::{bool_arg, err, int_arg, ok, str_arg};
use rand::seq::{IndexedRandom, SliceRandom};
use rand::RngExt;
use serde_json::{json, Value};

use crate::mcp::McpCallResult;

pub const TOOL_NAME: &str = "random";

/// Numbers, picks or passwords one call returns.
const MAX_COUNT: i64 = 100;
const MAX_ITEMS: usize = 1_000;
const MAX_DICE: u32 = 100;
const MAX_SIDES: u32 = 1_000_000;
const PASSWORD_LENGTH: i64 = 20;

const LOWER: &str = "abcdefghijklmnopqrstuvwxyz";
const UPPER: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const DIGITS: &str = "0123456789";
/// No quotes, backslash or space, which forms and shells trip over.
const SYMBOLS: &str = "!#$%&*+-=?@^_~";

pub fn tool_description() -> &'static str {
    "Make a truly random choice — yours are predictable. Operations: \
     `number` (default — whole numbers from `min` to `max`, both included; \
     1 to 100 unless set), `dice` (`dice`: notation like `2d6+3`), `shuffle` \
     (`items` in random order), `pick` (`count` of `items`), `password` \
     (`length` characters). `count` sets how many (default 1); `unique` \
     (default false for `number`, true for `pick`) rules out repeats."
}

pub fn input_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "op": {
                "type": "string",
                "enum": ["number", "dice", "shuffle", "pick", "password"],
                "description": "Defaults to number."
            },
            "min": { "type": "integer", "description": "For `number`. Default 1." },
            "max": { "type": "integer", "description": "For `number`. Default 100." },
            "count": { "type": "integer", "minimum": 1, "maximum": MAX_COUNT },
            "unique": { "type": "boolean" },
            "items": { "type": "array", "items": { "type": "string" }, "description": "For `shuffle` and `pick`." },
            "dice": { "type": "string", "description": "For `dice`, e.g. `1d20` or `3d6-1`." },
            "length": { "type": "integer", "minimum": 8, "maximum": 128, "description": "For `password`. Default 20." },
            "symbols": { "type": "boolean", "description": "For `password`: include symbols. Default true." }
        },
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
    let count = int_arg(args, "count", 1)?;
    if !(1..=MAX_COUNT).contains(&count) {
        return Err(format!("`count` must be from 1 to {MAX_COUNT}"));
    }
    let count = count as usize;
    match str_arg(args, "op")?.unwrap_or("number") {
        "number" => numbers(int_arg(args, "min", 1)?, int_arg(args, "max", 100)?, count, bool_arg(args, "unique", false)?),
        "dice" => {
            let dice = args.get("dice").and_then(Value::as_str).ok_or("`dice` needs a `dice` argument, like `2d6+3`")?;
            Ok((0..count).map(|_| roll(dice)).collect::<Result<Vec<_>, _>>()?.join("\n"))
        }
        "shuffle" => {
            let mut items = items(args)?;
            items.shuffle(&mut rand::rng());
            Ok(items.join("\n"))
        }
        "pick" => pick(&items(args)?, count, bool_arg(args, "unique", true)?),
        "password" => {
            let length = int_arg(args, "length", PASSWORD_LENGTH)?;
            if !(8..=128).contains(&length) {
                return Err("`length` must be from 8 to 128".into());
            }
            let symbols = bool_arg(args, "symbols", true)?;
            Ok((0..count).map(|_| password(length as usize, symbols)).collect::<Vec<_>>().join("\n"))
        }
        other => Err(format!("unknown op `{other}` — use number, dice, shuffle, pick or password")),
    }
}

fn numbers(min: i64, max: i64, count: usize, unique: bool) -> Result<String, String> {
    if min > max {
        return Err(format!("`min` ({min}) is above `max` ({max})"));
    }
    if unique && i128::from(max) - i128::from(min) + 1 < count as i128 {
        return Err(format!("there aren't {count} different whole numbers from {min} to {max}"));
    }
    let mut rng = rand::rng();
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(count);
    // Drawing again on a repeat stays short: `count` is at most 100.
    while out.len() < count {
        let n = rng.random_range(min..=max);
        if !unique || seen.insert(n) {
            out.push(n.to_string());
        }
    }
    Ok(out.join("\n"))
}

/// Roll `NdS`, `NdS+K` or `NdS-K` (`d20` is one die): each die, then the
/// total.
fn roll(notation: &str) -> Result<String, String> {
    let bad = || format!("can't read `{notation}` as dice — write it like `2d6+3`");
    let compact: String = notation.to_ascii_lowercase().split_whitespace().collect();
    let (dice, rest) = compact.split_once('d').ok_or_else(bad)?;
    let (sides, plus) = match rest.find(['+', '-']) {
        Some(at) => (&rest[..at], rest[at..].parse::<i32>().map_err(|_| bad())?),
        None => (rest, 0),
    };
    let dice: u32 = if dice.is_empty() { 1 } else { dice.parse().map_err(|_| bad())? };
    let sides: u32 = sides.parse().map_err(|_| bad())?;
    if !(1..=MAX_DICE).contains(&dice) || !(2..=MAX_SIDES).contains(&sides) {
        return Err(format!("roll 1 to {MAX_DICE} dice of 2 to {MAX_SIDES} sides"));
    }
    let mut rng = rand::rng();
    let rolls: Vec<i64> = (0..dice).map(|_| i64::from(rng.random_range(1..=sides))).collect();
    let total = rolls.iter().sum::<i64>() + i64::from(plus);
    let listed = rolls.iter().map(i64::to_string).collect::<Vec<_>>().join(", ");
    Ok(format!("{compact}: rolled {listed}; total {total}"))
}

/// `items` as text. Numbers and the like are taken as written.
fn items(args: &Value) -> Result<Vec<String>, String> {
    let list = args
        .get("items")
        .and_then(Value::as_array)
        .filter(|l| !l.is_empty())
        .ok_or("this needs `items`: a list to choose from")?;
    if list.len() > MAX_ITEMS {
        return Err(format!("{} items; max is {MAX_ITEMS}", list.len()));
    }
    Ok(list.iter().map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_owned)).collect())
}

fn pick(items: &[String], count: usize, unique: bool) -> Result<String, String> {
    let mut rng = rand::rng();
    if !unique {
        let picked: Vec<&str> = (0..count).filter_map(|_| items.choose(&mut rng)).map(String::as_str).collect();
        return Ok(picked.join("\n"));
    }
    if count > items.len() {
        return Err(format!("can't pick {count} of {} items without repeats", items.len()));
    }
    let mut order: Vec<&str> = items.iter().map(String::as_str).collect();
    order.shuffle(&mut rng);
    order.truncate(count);
    Ok(order.join("\n"))
}

/// A password with at least one character of each kind, as sites demand.
fn password(length: usize, symbols: bool) -> String {
    let mut kinds = vec![LOWER, UPPER, DIGITS];
    if symbols {
        kinds.push(SYMBOLS);
    }
    let all = kinds.concat().into_bytes();
    let mut rng = rand::rng();
    // Drawn whole and tried again rather than patched, which would make
    // some passwords likelier than others.
    loop {
        let made: String = (0..length).map(|_| char::from(all[rng.random_range(0..all.len())])).collect();
        if kinds.iter().all(|kind| made.contains(|c| kind.contains(c))) {
            return made;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(args: Value) -> String {
        let r = dispatch(&args);
        assert!(!r.is_error, "{}", r.content_text);
        r.content_text
    }

    fn sorted(text: &str) -> Vec<&str> {
        let mut lines: Vec<&str> = text.lines().collect();
        lines.sort_unstable();
        lines
    }

    #[test]
    fn numbers_stay_in_range_and_reach_both_ends() {
        let text = call(json!({"min": -1, "max": 1, "count": 100}));
        let seen: HashSet<i64> = text.lines().map(|l| l.parse().unwrap()).collect();
        assert_eq!(seen, HashSet::from([-1, 0, 1]));
        assert_eq!(call(json!({"min": 7, "max": 7})), "7");
        // The widest range there is doesn't overflow.
        call(json!({"min": i64::MIN, "max": i64::MAX, "count": 3, "unique": true}));
        assert!(dispatch(&json!({"min": 5, "max": 1})).is_error);
        assert!(dispatch(&json!({"count": 0})).is_error);
        assert!(dispatch(&json!({"count": 101})).is_error);
    }

    #[test]
    fn unique_numbers_dont_repeat() {
        let text = call(json!({"min": 1, "max": 100, "count": 100, "unique": true}));
        assert_eq!(text.lines().collect::<HashSet<_>>().len(), 100);
        assert!(dispatch(&json!({"min": 1, "max": 3, "count": 4, "unique": true})).is_error);
    }

    /// `count` was ignored, and six rolls came back as one.
    #[test]
    fn dice_roll_as_often_as_asked() {
        let text = call(json!({"op": "dice", "dice": "4d6", "count": 6}));
        assert_eq!(text.lines().filter(|l| l.starts_with("4d6: rolled ")).count(), 6, "{text}");
    }

    #[test]
    fn dice_add_up() {
        for (notation, dice, plus) in [("2d6+3", 2, 3), ("d20", 1, 0), (" 4 D 8 - 2", 4, -2)] {
            let text = call(json!({"op": "dice", "dice": notation}));
            let (rolls, total) = text.split_once("rolled ").unwrap().1.split_once("; total ").unwrap();
            let rolls: Vec<i64> = rolls.split(", ").map(|r| r.parse().unwrap()).collect();
            assert_eq!(rolls.len(), dice, "{text}");
            assert_eq!(rolls.iter().sum::<i64>() + plus, total.parse::<i64>().unwrap(), "{text}");
        }
        for bad in ["six", "2d", "0d6", "101d6", "1d1", "2d6+", "2d6*2", "99999999999d6"] {
            assert!(dispatch(&json!({"op": "dice", "dice": bad})).is_error, "{bad}");
        }
    }

    #[test]
    fn shuffle_and_pick_keep_to_the_items() {
        let items = json!(["a", "b", "c", 4]);
        assert_eq!(sorted(&call(json!({"op": "shuffle", "items": items}))), ["4", "a", "b", "c"]);
        assert_eq!(sorted(&call(json!({"op": "pick", "items": items, "count": 4}))), ["4", "a", "b", "c"]);
        assert!(dispatch(&json!({"op": "pick", "items": items, "count": 5})).is_error);
        assert_eq!(call(json!({"op": "pick", "items": ["x"], "count": 3, "unique": false})), "x\nx\nx");
        assert!(dispatch(&json!({"op": "shuffle", "items": []})).is_error);
    }

    #[test]
    fn passwords_have_every_kind_of_character() {
        let text = call(json!({"op": "password", "length": 8, "count": 100}));
        assert_eq!(text.lines().collect::<HashSet<_>>().len(), 100);
        for p in text.lines() {
            assert_eq!(p.chars().count(), 8);
            for kind in [LOWER, UPPER, DIGITS, SYMBOLS] {
                assert!(p.contains(|c| kind.contains(c)), "{p}");
            }
        }
        let plain = call(json!({"op": "password", "symbols": false}));
        assert_eq!(plain.len(), 20);
        assert!(plain.chars().all(|c| c.is_ascii_alphanumeric()), "{plain}");
        assert!(dispatch(&json!({"op": "password", "length": 4})).is_error);
    }
}
