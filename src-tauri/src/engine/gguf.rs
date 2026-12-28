//! A model's metadata, read from its GGUF file: its architecture, and its
//! chat template, which says whether it takes a Thinking switch. Lemonade's `reasoning` label misses models that
//! think (Gemma 4, Qwen 3.5 and 3.6 in its catalog) and every Hugging Face
//! download, while llama.cpp lets any model think whose template takes
//! `enable_thinking` — and turns it on unless told otherwise.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

/// The GGUF metadata key holding the chat template.
const TEMPLATE_KEY: &[u8] = b"tokenizer.chat_template";
/// Longer keys or values than these mean the file isn't what it says.
const MAX_KEY: u64 = 64 * 1024;
const MAX_VALUE: u64 = 4 * 1024 * 1024;

/// Whether the model whose main checkpoint is `checkpoint` takes
/// `enable_thinking`. False when its file isn't found or has no template.
pub fn takes_thinking(models_dir: &Path, checkpoint: &str) -> bool {
    model_file(models_dir, checkpoint)
        .and_then(|path| chat_template(&path))
        .is_some_and(|t| t.contains("enable_thinking"))
}

/// The GGUF file of `checkpoint` (`owner/repo:variant`, the variant a file
/// name or a quantization) in `models_dir`, which `lemond` lays out like a
/// Hugging Face cache: `models--owner--repo/snapshots/<revision>/…`. A
/// sharded model's first shard, which holds the metadata; never the vision
/// projector. An imported file's checkpoint is its path.
pub fn model_file(models_dir: &Path, checkpoint: &str) -> Option<PathBuf> {
    if Path::new(checkpoint).is_absolute() {
        return Some(checkpoint.into());
    }
    let (repo, variant) = checkpoint.split_once(':').unwrap_or((checkpoint, ""));
    let (owner, name) = repo.split_once('/')?;
    if owner.is_empty() || name.is_empty() || name.contains('/') || repo.contains('\\') || repo.contains("..") {
        return None;
    }
    let snapshots = models_dir.join(format!("models--{owner}--{name}")).join("snapshots");
    let variant = variant.to_ascii_lowercase();
    // Matched within the snapshot, so the folders above it never match.
    let wanted = |snapshot: &Path, path: &Path| {
        let file = path.file_name().map(|f| f.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
        if file.contains("mmproj") {
            false
        } else if variant.ends_with(".gguf") {
            variant.rsplit('/').next() == Some(file.as_str())
        } else {
            let inner = path.strip_prefix(snapshot).unwrap_or(path);
            inner.to_string_lossy().to_ascii_lowercase().contains(&variant)
        }
    };
    let mut found = Vec::new();
    for snapshot in std::fs::read_dir(snapshots).ok()?.flatten().map(|e| e.path()) {
        let mut files = Vec::new();
        gguf_files(&snapshot, 2, &mut files);
        found.extend(files.into_iter().filter(|f| wanted(&snapshot, f)));
    }
    found.sort();
    found.into_iter().next()
}

/// Every `.gguf` file in `dir`, and in its folders `depth` levels down.
pub fn gguf_files(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for path in entries.flatten().map(|e| e.path()) {
        if path.is_dir() {
            if depth > 0 {
                gguf_files(&path, depth - 1, out);
            }
        } else if path.extension().is_some_and(|e| e.eq_ignore_ascii_case("gguf")) {
            out.push(path);
        }
    }
}

/// The chat template in the GGUF file at `path`, read from its metadata
/// alone (the tensors after it are never reached).
pub fn chat_template(path: &Path) -> Option<String> {
    read_string(&mut BufReader::new(File::open(path).ok()?), TEMPLATE_KEY).ok().flatten()
}

/// The architecture the GGUF file at `path` names (`qwen35`, `gemma4`;
/// `clip` for a vision projector). None when it isn't a GGUF model.
pub fn architecture(path: &Path) -> Option<String> {
    read_string(&mut BufReader::new(File::open(path).ok()?), b"general.architecture").ok().flatten()
}

/// The metadata's string `wanted`, if it has one.
fn read_string(r: &mut impl BufRead, wanted: &[u8]) -> io::Result<Option<String>> {
    let mut magic = [0u8; 4];
    r.read_exact(&mut magic)?;
    // Version 1 counted in 32 bits; a big-endian file reads as a huge one.
    if &magic != b"GGUF" || !(2..=3).contains(&read_u32(r)?) {
        return Ok(None);
    }
    let _tensors = read_u64(r)?;
    let pairs = read_u64(r)?;
    for _ in 0..pairs {
        let key = read_bytes(r, MAX_KEY)?;
        let kind = read_u32(r)?;
        if key == wanted && kind == STRING {
            return Ok(Some(String::from_utf8_lossy(&read_bytes(r, MAX_VALUE)?).into_owned()));
        }
        skip_value(r, kind)?;
    }
    Ok(None)
}

const STRING: u32 = 8;
const ARRAY: u32 = 9;

/// The size of a fixed-size GGUF value type.
fn fixed_size(kind: u32) -> Option<u64> {
    match kind {
        0 | 1 | 7 => Some(1), // u8, i8, bool
        2 | 3 => Some(2),     // u16, i16
        4..=6 => Some(4),     // u32, i32, f32
        10..=12 => Some(8),   // u64, i64, f64
        _ => None,
    }
}

fn skip_value(r: &mut impl BufRead, kind: u32) -> io::Result<()> {
    if let Some(n) = fixed_size(kind) {
        return skip(r, n);
    }
    match kind {
        STRING => {
            let n = read_u64(r)?;
            skip(r, n)
        }
        ARRAY => {
            let (item, count) = (read_u32(r)?, read_u64(r)?);
            if let Some(n) = fixed_size(item) {
                skip(r, n.checked_mul(count).ok_or_else(bad)?)
            } else if item == STRING {
                for _ in 0..count {
                    let n = read_u64(r)?;
                    skip(r, n)?;
                }
                Ok(())
            } else {
                Err(bad())
            }
        }
        _ => Err(bad()),
    }
}

/// Skip `n` bytes within the read buffer: a vocabulary is a quarter of a
/// million short strings, which copying out one by one made slow.
fn skip(r: &mut impl BufRead, mut n: u64) -> io::Result<()> {
    while n > 0 {
        let have = r.fill_buf()?.len();
        if have == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        let k = usize::try_from(n).map_or(have, |n| n.min(have));
        r.consume(k);
        n -= k as u64;
    }
    Ok(())
}

fn read_bytes(r: &mut impl Read, max: u64) -> io::Result<Vec<u8>> {
    let n = read_u64(r)?;
    if n > max {
        return Err(bad());
    }
    let mut buf = vec![0; n as usize];
    r.read_exact(&mut buf)?;
    Ok(buf)
}

fn read_u32(r: &mut impl Read) -> io::Result<u32> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b)?;
    Ok(u32::from_le_bytes(b))
}

fn read_u64(r: &mut impl Read) -> io::Result<u64> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b)?;
    Ok(u64::from_le_bytes(b))
}

fn bad() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn string(out: &mut Vec<u8>, s: &str) {
        out.extend((s.len() as u64).to_le_bytes());
        out.extend(s.as_bytes());
    }

    /// A GGUF header with the metadata llama.cpp writes ahead of the
    /// template (a number, a vocabulary, scores), then `template` if any.
    fn gguf(template: Option<&str>) -> Vec<u8> {
        let mut out = b"GGUF".to_vec();
        out.extend(3u32.to_le_bytes());
        out.extend(0u64.to_le_bytes());
        out.extend((3 + u64::from(template.is_some())).to_le_bytes());
        string(&mut out, "general.alignment");
        out.extend(4u32.to_le_bytes());
        out.extend(32u32.to_le_bytes());
        string(&mut out, "tokenizer.ggml.tokens");
        out.extend(ARRAY.to_le_bytes());
        out.extend(STRING.to_le_bytes());
        out.extend(3u64.to_le_bytes());
        for t in ["<bos>", "hello", "▁world"] {
            string(&mut out, t);
        }
        string(&mut out, "tokenizer.ggml.scores");
        out.extend(ARRAY.to_le_bytes());
        out.extend(6u32.to_le_bytes());
        out.extend(3u64.to_le_bytes());
        out.extend([0u8; 12]);
        if let Some(t) = template {
            string(&mut out, "tokenizer.chat_template");
            out.extend(STRING.to_le_bytes());
            string(&mut out, t);
        }
        // Tensor data a reader must never need.
        out.extend([0xAB; 16]);
        out
    }

    #[test]
    fn the_template_is_read_past_the_metadata_before_it() {
        let t = "{%- set enable_thinking = enable_thinking | default(false) -%}";
        let read = |bytes: &[u8]| read_string(&mut &*bytes, TEMPLATE_KEY);
        assert_eq!(read(&gguf(Some(t))).unwrap().as_deref(), Some(t));
        assert_eq!(read(&gguf(None)).unwrap(), None);
        // Not GGUF, or a version this doesn't read: no template, no error.
        assert_eq!(read(b"GGML\x03\0\0\0").unwrap(), None);
        let mut v1 = gguf(Some(t));
        v1[4] = 1;
        assert_eq!(read(&v1).unwrap(), None);
        // A cut-off file is an error, not a template.
        let whole = gguf(Some(t));
        assert!(read(&whole[..whole.len() - 30]).is_err());
    }

    #[test]
    fn the_checkpoints_file_is_found_in_the_hugging_face_layout() {
        let dir = tempfile::tempdir().unwrap();
        let snap = dir.path().join("models--unsloth--Qwen3-0.6B-GGUF/snapshots/abc");
        std::fs::create_dir_all(snap.join("Q8_0")).unwrap();
        for f in ["Qwen3-0.6B-Q4_0.gguf", "mmproj-F16.gguf", "config.json", "Q8_0/Qwen3-0.6B-Q8_0-00002-of-00002.gguf", "Q8_0/Qwen3-0.6B-Q8_0-00001-of-00002.gguf"] {
            std::fs::write(snap.join(f), b"").unwrap();
        }
        let found = |c: &str| model_file(dir.path(), c).map(|p| p.strip_prefix(&snap).unwrap().to_string_lossy().replace('\\', "/"));
        assert_eq!(found("unsloth/Qwen3-0.6B-GGUF:Q4_0").as_deref(), Some("Qwen3-0.6B-Q4_0.gguf"));
        assert_eq!(found("unsloth/Qwen3-0.6B-GGUF:q8_0").as_deref(), Some("Q8_0/Qwen3-0.6B-Q8_0-00001-of-00002.gguf"));
        assert_eq!(found("unsloth/Qwen3-0.6B-GGUF:Qwen3-0.6B-Q4_0.gguf").as_deref(), Some("Qwen3-0.6B-Q4_0.gguf"));
        // The projector is never the model; neither is a variant not there.
        assert_eq!(found("unsloth/Qwen3-0.6B-GGUF:F16"), None);
        assert_eq!(found("unsloth/Qwen3-0.6B-GGUF:Q6_K"), None);
        assert_eq!(found("unsloth/Other-GGUF:Q4_0"), None);
        assert_eq!(found("../Qwen3-0.6B-GGUF:Q4_0"), None);

        std::fs::write(snap.join("Qwen3-0.6B-Q4_0.gguf"), gguf(Some("{% if enable_thinking %}<think>{% endif %}"))).unwrap();
        assert!(takes_thinking(dir.path(), "unsloth/Qwen3-0.6B-GGUF:Q4_0"));
        std::fs::write(snap.join("Qwen3-0.6B-Q4_0.gguf"), gguf(Some("{{ bos_token }}{% for m in messages %}…"))).unwrap();
        assert!(!takes_thinking(dir.path(), "unsloth/Qwen3-0.6B-GGUF:Q4_0"));

        // An imported file, wherever it is.
        let file = dir.path().join("mine.gguf");
        std::fs::write(&file, gguf(Some("{% if enable_thinking %}<think>{% endif %}"))).unwrap();
        assert!(takes_thinking(&dir.path().join("models"), file.to_str().unwrap()));
    }
}
