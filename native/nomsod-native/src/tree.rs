use crate::json::{json_escape, JsonParser, JsonValue};
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::time::{Duration, Instant};

pub const DEFAULT_MAX_DEPTH: usize = 8;
pub const ABSOLUTE_MAX_DEPTH: usize = 32;
pub const DEFAULT_MAX_ENTRIES: usize = 20_000;
pub const ABSOLUTE_MAX_ENTRIES: usize = 200_000;
pub const DEFAULT_TOP_LARGEST: usize = 10;
pub const ABSOLUTE_TOP_LARGEST: usize = 50;
pub const DEFAULT_TREE_TIMEOUT_MS: u64 = 10_000;
pub const MAX_TREE_TIMEOUT_MS: u64 = 60_000;

const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "target",
    "dist",
    ".next",
    ".nuxt",
    ".venv",
    "venv",
    "__pycache__",
    ".cache",
    "coverage",
];

pub struct TreeRequest {
    pub path: String,
    pub include_hidden: bool,
    pub max_depth: usize,
    pub max_entries: usize,
    pub top_largest: usize,
    pub timeout_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LargestFileEntry {
    pub path: String,
    pub bytes: u64,
}

#[derive(Debug)]
pub struct TreeSummary {
    pub path: String,
    pub file_count: usize,
    pub dir_count: usize,
    pub total_bytes: u64,
    pub truncated: bool,
    pub timed_out: bool,
    pub skipped_ignored_dirs: usize,
    pub extension_counts: BTreeMap<String, usize>,
    pub top_largest_files: Vec<LargestFileEntry>,
}

pub fn parse_tree_request(raw: &str) -> Result<TreeRequest, String> {
    let mut parser = JsonParser::new(raw);
    let pairs = parser.parse_flat_object()?;
    let mut path = None;
    let mut include_hidden = false;
    let mut max_depth = DEFAULT_MAX_DEPTH;
    let mut max_entries = DEFAULT_MAX_ENTRIES;
    let mut top_largest = DEFAULT_TOP_LARGEST;
    let mut timeout_ms = DEFAULT_TREE_TIMEOUT_MS;

    for (key, val) in pairs {
        match (key.as_str(), val) {
            ("path", JsonValue::Str(s)) => path = Some(s),
            ("includeHidden", JsonValue::Bool(b)) => include_hidden = b,
            ("maxDepth", JsonValue::Num(n)) if n.is_finite() && n >= 0.0 => {
                max_depth = (n as usize).min(ABSOLUTE_MAX_DEPTH);
            }
            ("maxEntries", JsonValue::Num(n)) if n.is_finite() && n >= 1.0 => {
                max_entries = (n as usize).clamp(1, ABSOLUTE_MAX_ENTRIES);
            }
            ("topLargest", JsonValue::Num(n)) if n.is_finite() && n >= 0.0 => {
                top_largest = (n as usize).min(ABSOLUTE_TOP_LARGEST);
            }
            ("timeoutMs", JsonValue::Num(n)) if n.is_finite() && n >= 500.0 => {
                timeout_ms = (n as u64).clamp(500, MAX_TREE_TIMEOUT_MS);
            }
            _ => {}
        }
    }

    let path = path.ok_or_else(|| "missing path".to_string())?;
    if path.trim().is_empty() {
        return Err("path must not be empty".to_string());
    }

    Ok(TreeRequest {
        path,
        include_hidden,
        max_depth,
        max_entries,
        top_largest,
        timeout_ms,
    })
}

fn is_ignored_dir(name: &str) -> bool {
    IGNORED_DIRS.contains(&name)
}

fn normalize_extension(file_name: &str) -> String {
    if let Some(ext) = Path::new(file_name).extension().and_then(|e| e.to_str()) {
        let lower = ext.trim().to_ascii_lowercase();
        if !lower.is_empty() {
            return format!(".{lower}");
        }
    }
    "(none)".to_string()
}

fn format_rel_path(root: &Path, full: &Path) -> String {
    match full.strip_prefix(root) {
        Ok(rel) => rel.to_string_lossy().replace('\\', "/"),
        Err(_) => full.to_string_lossy().replace('\\', "/"),
    }
}

fn record_largest(top: &mut Vec<LargestFileEntry>, limit: usize, rel_path: String, bytes: u64) {
    if limit == 0 {
        return;
    }
    if top.len() == limit
        && top.last().is_some_and(|last| {
            bytes < last.bytes || (bytes == last.bytes && rel_path.as_str() >= last.path.as_str())
        })
    {
        return;
    }
    top.push(LargestFileEntry {
        path: rel_path,
        bytes,
    });
    top.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.path.cmp(&b.path)));
    if top.len() > limit {
        top.truncate(limit);
    }
}

fn walk_tree(
    root: &Path,
    dir: &Path,
    depth: usize,
    req: &TreeRequest,
    deadline: Instant,
    summary: &mut TreeSummary,
) {
    if summary.truncated || summary.timed_out {
        return;
    }
    if Instant::now() >= deadline {
        summary.timed_out = true;
        return;
    }

    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return,
    };

    let mut names_and_paths: Vec<(String, std::path::PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        names_and_paths.push((name, entry.path()));
    }
    names_and_paths.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, full_path) in names_and_paths {
        if Instant::now() >= deadline {
            summary.timed_out = true;
            return;
        }
        if !req.include_hidden && name.starts_with('.') {
            continue;
        }
        let meta = match fs::symlink_metadata(&full_path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }

        if meta.is_dir() {
            if is_ignored_dir(&name) {
                summary.skipped_ignored_dirs += 1;
                continue;
            }
            if summary.file_count + summary.dir_count >= req.max_entries {
                summary.truncated = true;
                return;
            }
            summary.dir_count += 1;
            if depth < req.max_depth {
                walk_tree(root, &full_path, depth + 1, req, deadline, summary);
            }
        } else if meta.is_file() {
            if summary.file_count + summary.dir_count >= req.max_entries {
                summary.truncated = true;
                return;
            }
            let size = meta.len();
            summary.file_count += 1;
            summary.total_bytes = summary.total_bytes.saturating_add(size);
            let ext = normalize_extension(&name);
            *summary.extension_counts.entry(ext).or_insert(0) += 1;
            let rel = format_rel_path(root, &full_path);
            record_largest(&mut summary.top_largest_files, req.top_largest, rel, size);
        }
    }
}

pub fn summarize_directory(req: &TreeRequest) -> Result<TreeSummary, String> {
    let root = Path::new(&req.path);
    let meta = fs::metadata(root).map_err(|e| format!("cannot access path: {e}"))?;
    if !meta.is_dir() {
        return Err("path is not a directory".to_string());
    }

    let deadline = Instant::now() + Duration::from_millis(req.timeout_ms);
    let mut summary = TreeSummary {
        path: req.path.clone(),
        file_count: 0,
        dir_count: 0,
        total_bytes: 0,
        truncated: false,
        timed_out: false,
        skipped_ignored_dirs: 0,
        extension_counts: BTreeMap::new(),
        top_largest_files: Vec::new(),
    };

    walk_tree(root, root, 0, req, deadline, &mut summary);
    Ok(summary)
}

pub fn format_tree_json(summary: &TreeSummary) -> String {
    let mut out = String::with_capacity(512);
    out.push('{');
    out.push_str("\"path\":");
    out.push_str(&json_escape(&summary.path));
    out.push_str(",\"fileCount\":");
    out.push_str(&summary.file_count.to_string());
    out.push_str(",\"dirCount\":");
    out.push_str(&summary.dir_count.to_string());
    out.push_str(",\"totalBytes\":");
    out.push_str(&summary.total_bytes.to_string());
    out.push_str(",\"truncated\":");
    out.push_str(if summary.truncated { "true" } else { "false" });
    out.push_str(",\"timedOut\":");
    out.push_str(if summary.timed_out { "true" } else { "false" });
    out.push_str(",\"skippedIgnoredDirs\":");
    out.push_str(&summary.skipped_ignored_dirs.to_string());
    out.push_str(",\"extensionCounts\":{");
    for (idx, (ext, count)) in summary.extension_counts.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str(&json_escape(ext));
        out.push(':');
        out.push_str(&count.to_string());
    }
    out.push_str("},\"topLargestFiles\":[");
    for (idx, item) in summary.top_largest_files.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        out.push_str("{\"path\":");
        out.push_str(&json_escape(&item.path));
        out.push_str(",\"bytes\":");
        out.push_str(&item.bytes.to_string());
        out.push('}');
    }
    out.push_str("]}");
    out
}

pub fn run_tree() -> Result<(), String> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|e| format!("failed to read stdin: {e}"))?;
    let req = parse_tree_request(&input)?;
    let summary = summarize_directory(&req)?;
    println!("{}", format_tree_json(&summary));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_largest_displaces_equal_size_with_smaller_path() {
        let mut top = Vec::new();
        record_largest(&mut top, 2, "z.txt".to_string(), 100);
        record_largest(&mut top, 2, "m.txt".to_string(), 100);
        record_largest(&mut top, 2, "a.txt".to_string(), 100);
        assert_eq!(
            top,
            vec![
                LargestFileEntry {
                    path: "a.txt".to_string(),
                    bytes: 100
                },
                LargestFileEntry {
                    path: "m.txt".to_string(),
                    bytes: 100
                },
            ]
        );
    }
}
