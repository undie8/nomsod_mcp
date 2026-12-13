use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use crate::json::{json_escape, JsonParser, JsonValue};

pub const DEFAULT_MAX_RESULTS: usize = 50;
pub const ABSOLUTE_MAX_RESULTS: usize = 200;
pub const DEFAULT_MAX_FILE_SIZE: u64 = 10 * 1024 * 1024;
pub const MAX_REPORTED_SKIPPED_LARGE_FILES: usize = 20;
pub const BINARY_CHECK_BYTES: usize = 8192;
pub const DEFAULT_TIMEOUT_MS: u64 = 15_000;
pub const PARALLEL_FILE_THRESHOLD: usize = 12;
pub const MAX_WORKER_THREADS: usize = 8;

pub const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".next",
    "dist",
    "build",
    ".turbo",
    ".cache",
    "coverage",
    "tmp",
    "target",
    ".venv",
    "release-build",
];

pub struct SearchRequest {
    pub path: String,
    pub query: String,
    pub pattern: Option<String>,
    pub case_sensitive: bool,
    pub max_results: usize,
    pub max_file_size: u64,
    pub include_hidden: bool,
    pub timeout_ms: u64,
}

pub struct SearchMatch {
    pub file: String,
    pub line: usize,
    pub column: usize,
    pub preview: String,
}

pub struct SearchState {
    pub total_files_scanned: usize,
    pub matches: Vec<SearchMatch>,
    pub truncated: bool,
    pub timed_out: bool,
    pub skipped_large_file_count: usize,
    pub skipped_large_files: Vec<String>,
}

pub fn parse_request(input: &str) -> Result<SearchRequest, String> {
    let mut parser = JsonParser::new(input);
    let pairs = parser.parse_flat_object()?;

    let mut req = SearchRequest {
        path: String::new(),
        query: String::new(),
        pattern: None,
        case_sensitive: false,
        max_results: DEFAULT_MAX_RESULTS,
        max_file_size: DEFAULT_MAX_FILE_SIZE,
        include_hidden: false,
        timeout_ms: DEFAULT_TIMEOUT_MS,
    };

    for (k, v) in pairs {
        match (k.as_str(), v) {
            ("path", JsonValue::Str(s)) => req.path = s,
            ("query", JsonValue::Str(s)) => req.query = s,
            ("pattern", JsonValue::Str(s)) if !s.trim().is_empty() => req.pattern = Some(s),
            ("caseSensitive", JsonValue::Bool(b)) => req.case_sensitive = b,
            ("includeHidden", JsonValue::Bool(b)) => req.include_hidden = b,
            ("maxResults", JsonValue::Num(n)) if n.is_finite() => {
                let v = (n.trunc() as isize).clamp(1, ABSOLUTE_MAX_RESULTS as isize) as usize;
                req.max_results = v;
            }
            ("maxFileSize", JsonValue::Num(n)) if n.is_finite() && n > 0.0 => {
                req.max_file_size = n.trunc() as u64;
            }
            ("timeoutMs", JsonValue::Num(n)) if n.is_finite() && n > 0.0 => {
                req.timeout_ms = (n.trunc() as u64).clamp(500, 60_000);
            }
            _ => {}
        }
    }

    if req.path.is_empty() || req.query.is_empty() {
        return Err("path and query are required".to_string());
    }
    Ok(req)
}

pub fn glob_match_ci(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None, 0usize);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_p = Some(pi);
            pi += 1;
            star_t = ti;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub fn matches_file_pattern(file_name: &str, pattern: Option<&str>) -> bool {
    let Some(raw) = pattern else {
        return true;
    };
    let parts: Vec<&str> = raw
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return true;
    }
    let name_lower = file_name.to_lowercase();
    for p in parts {
        let p_lower = p.to_lowercase();
        if p_lower.contains('*') || p_lower.contains('?') {
            if glob_match_ci(&p_lower, &name_lower) {
                return true;
            }
        } else if p_lower.starts_with('.') {
            if name_lower.ends_with(&p_lower) {
                return true;
            }
        } else if p_lower.contains('.') {
            if name_lower == p_lower {
                return true;
            }
        } else if name_lower == p_lower || name_lower.ends_with(&format!(".{}", p_lower)) {
            return true;
        }
    }
    false
}

pub fn is_binary(bytes: &[u8]) -> bool {
    let check_len = bytes.len().min(BINARY_CHECK_BYTES);
    bytes[..check_len].contains(&0)
}

fn normalize_rel(file_path: &Path, root_path: &Path) -> String {
    let rel = file_path.strip_prefix(root_path).unwrap_or(file_path);
    rel.to_string_lossy().replace('\\', "/")
}

pub fn truncate_preview(line: &str) -> String {
    let trimmed = line.trim();
    let utf16_len: usize = trimmed.encode_utf16().count();
    if utf16_len <= 160 {
        return trimmed.to_string();
    }
    let mut out = String::with_capacity(163);
    let mut units = 0usize;
    for ch in trimmed.chars() {
        let cu = ch.len_utf16();
        if units + cu > 160 {
            break;
        }
        out.push(ch);
        units += cu;
    }
    out.push_str("...");
    out
}

pub fn find_column_utf16(
    line: &str,
    query: &str,
    query_lower: &str,
    case_sensitive: bool,
) -> Option<usize> {
    if case_sensitive {
        let byte_idx = line.find(query)?;
        return Some(line[..byte_idx].encode_utf16().count() + 1);
    }
    if line.is_ascii() {
        let line_lower = line.to_ascii_lowercase();
        let byte_idx = line_lower.find(query_lower)?;
        return Some(byte_idx + 1);
    }
    let line_lower = line.to_lowercase();
    let match_lower_byte = line_lower.find(query_lower)?;
    let mut orig_utf16_col = 0usize;
    let mut lower_bytes = 0usize;
    for ch in line.chars() {
        if lower_bytes >= match_lower_byte {
            break;
        }
        let ch_lower_len: usize = ch.to_lowercase().map(|c| c.len_utf8()).sum();
        if lower_bytes + ch_lower_len > match_lower_byte {
            break;
        }
        lower_bytes += ch_lower_len;
        orig_utf16_col += ch.len_utf16();
    }
    Some(orig_utf16_col + 1)
}

struct ScanContext<'a> {
    req: &'a SearchRequest,
    query_lower: &'a str,
    deadline: Instant,
}

struct FileScanOutcome {
    matches: Vec<SearchMatch>,
    timed_out: bool,
    hit_limit: bool,
}

fn scan_file(
    full_path: &Path,
    rel_name: &str,
    ctx: &ScanContext<'_>,
    max_for_file: usize,
) -> FileScanOutcome {
    let mut outcome = FileScanOutcome {
        matches: Vec::new(),
        timed_out: false,
        hit_limit: false,
    };
    let bytes = match fs::read(full_path) {
        Ok(b) => b,
        Err(_) => return outcome,
    };
    if is_binary(&bytes) {
        return outcome;
    }
    let content = String::from_utf8_lossy(&bytes);
    for (line_idx, raw_line) in content.split('\n').enumerate() {
        if outcome.matches.len() >= max_for_file {
            outcome.hit_limit = true;
            break;
        }
        if (line_idx & 1023) == 1023 && Instant::now() >= ctx.deadline {
            outcome.timed_out = true;
            outcome.hit_limit = true;
            break;
        }
        let line_text = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(column) = find_column_utf16(
            line_text,
            &ctx.req.query,
            ctx.query_lower,
            ctx.req.case_sensitive,
        ) {
            outcome.matches.push(SearchMatch {
                file: rel_name.to_string(),
                line: line_idx + 1,
                column,
                preview: truncate_preview(line_text),
            });
            if outcome.matches.len() >= max_for_file {
                outcome.hit_limit = true;
                break;
            }
        }
    }
    outcome
}

pub fn collect_files(
    current_dir: &Path,
    root_path: &Path,
    req: &SearchRequest,
    deadline: Instant,
    files: &mut Vec<(PathBuf, String)>,
    state: &mut SearchState,
) {
    if Instant::now() >= deadline {
        state.truncated = true;
        state.timed_out = true;
        return;
    }

    let read_dir = match fs::read_dir(current_dir) {
        Ok(rd) => rd,
        Err(_) => return,
    };

    let mut sub_dirs: Vec<PathBuf> = Vec::new();
    let mut local_files: Vec<(PathBuf, String)> = Vec::new();

    for entry_res in read_dir {
        if Instant::now() >= deadline {
            state.truncated = true;
            state.timed_out = true;
            return;
        }
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        let name_os = entry.file_name();
        let name = name_os.to_string_lossy();
        let full_path = entry.path();

        if file_type.is_dir() {
            let is_hidden = name.starts_with('.') && name != "." && name != "..";
            if IGNORED_DIRS.contains(&name.as_ref()) || (!req.include_hidden && is_hidden) {
                continue;
            }
            sub_dirs.push(full_path);
        } else if file_type.is_file() {
            if !matches_file_pattern(&name, req.pattern.as_deref()) {
                continue;
            }
            let meta = match fs::metadata(&full_path) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if meta.len() > req.max_file_size {
                state.skipped_large_file_count += 1;
                if state.skipped_large_files.len() < MAX_REPORTED_SKIPPED_LARGE_FILES {
                    state
                        .skipped_large_files
                        .push(normalize_rel(&full_path, root_path));
                }
                continue;
            }
            let rel = normalize_rel(&full_path, root_path);
            local_files.push((full_path, rel));
        }
    }

    local_files.sort_by(|a, b| a.1.cmp(&b.1));
    files.extend(local_files);

    sub_dirs.sort();
    for sub in sub_dirs {
        if state.timed_out {
            break;
        }
        collect_files(&sub, root_path, req, deadline, files, state);
    }
}

pub fn scan_files_sequential(
    files: &[(PathBuf, String)],
    req: &SearchRequest,
    query_lower: &str,
    deadline: Instant,
    state: &mut SearchState,
) {
    let ctx = ScanContext {
        req,
        query_lower,
        deadline,
    };
    for (full_path, rel) in files {
        if state.matches.len() >= req.max_results {
            state.truncated = true;
            break;
        }
        if Instant::now() >= deadline {
            state.truncated = true;
            state.timed_out = true;
            break;
        }
        state.total_files_scanned += 1;
        let remaining = req.max_results.saturating_sub(state.matches.len());
        let outcome = scan_file(full_path, rel, &ctx, remaining);
        state.matches.extend(outcome.matches);
        if outcome.timed_out {
            state.timed_out = true;
            state.truncated = true;
            break;
        }
        if outcome.hit_limit || state.matches.len() >= req.max_results {
            state.truncated = true;
            break;
        }
    }
}

pub fn scan_files_parallel(
    files: &[(PathBuf, String)],
    req: &SearchRequest,
    query_lower: &str,
    deadline: Instant,
    state: &mut SearchState,
) {
    let available = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let worker_count = available.clamp(2, MAX_WORKER_THREADS).min(files.len());

    let next_idx = AtomicUsize::new(0);
    let approx_matches = AtomicUsize::new(0);
    let stop_flag = AtomicBool::new(false);
    let timed_out_flag = AtomicBool::new(false);

    let stop_threshold = req.max_results.saturating_add(worker_count * 8);

    type WorkerBatch = (usize, Vec<SearchMatch>);
    type WorkerOutput = (usize, Vec<WorkerBatch>);
    let worker_outputs: Vec<WorkerOutput> = thread::scope(|s| {
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let next_idx_ref = &next_idx;
            let approx_ref = &approx_matches;
            let stop_ref = &stop_flag;
            let timed_out_ref = &timed_out_flag;
            handles.push(s.spawn(move || {
                let mut local_scanned = 0usize;
                let mut local_batches: Vec<(usize, Vec<SearchMatch>)> = Vec::new();
                loop {
                    if stop_ref.load(Ordering::Relaxed) {
                        break;
                    }
                    if Instant::now() >= deadline {
                        timed_out_ref.store(true, Ordering::Relaxed);
                        stop_ref.store(true, Ordering::Relaxed);
                        break;
                    }
                    let idx = next_idx_ref.fetch_add(1, Ordering::Relaxed);
                    if idx >= files.len() {
                        break;
                    }
                    let (ref full_path, ref rel) = files[idx];
                    local_scanned += 1;
                    let ctx = ScanContext {
                        req,
                        query_lower,
                        deadline,
                    };
                    let outcome = scan_file(full_path, rel, &ctx, req.max_results);
                    if outcome.timed_out {
                        timed_out_ref.store(true, Ordering::Relaxed);
                        stop_ref.store(true, Ordering::Relaxed);
                    }
                    if !outcome.matches.is_empty() {
                        let prev = approx_ref.fetch_add(outcome.matches.len(), Ordering::Relaxed);
                        if prev.saturating_add(outcome.matches.len()) >= stop_threshold {
                            stop_ref.store(true, Ordering::Relaxed);
                        }
                        local_batches.push((idx, outcome.matches));
                    }
                }
                (local_scanned, local_batches)
            }));
        }
        handles.into_iter().filter_map(|h| h.join().ok()).collect()
    });

    let mut all_batches: Vec<(usize, Vec<SearchMatch>)> = Vec::new();
    for (scanned, batches) in worker_outputs {
        state.total_files_scanned += scanned;
        all_batches.extend(batches);
    }
    all_batches.sort_by_key(|(idx, _)| *idx);

    if timed_out_flag.load(Ordering::Relaxed) {
        state.timed_out = true;
        state.truncated = true;
    }

    for (_, batch) in all_batches {
        for m in batch {
            if state.matches.len() >= req.max_results {
                state.truncated = true;
                return;
            }
            state.matches.push(m);
        }
    }
    if stop_flag.load(Ordering::Relaxed) && state.total_files_scanned < files.len() {
        state.truncated = true;
    }
}

pub fn run_search() -> Result<(), String> {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .map_err(|e| format!("failed to read stdin: {e}"))?;

    let req = parse_request(&input)?;
    let start = Instant::now();
    let deadline = start
        .checked_add(Duration::from_millis(req.timeout_ms))
        .unwrap_or(start);
    let root_path = PathBuf::from(&req.path);
    let meta = fs::metadata(&root_path)
        .map_err(|e| format!("Search path not found: {} ({e})", req.path))?;

    let query_lower = req.query.to_lowercase();
    let mut state = SearchState {
        total_files_scanned: 0,
        matches: Vec::new(),
        truncated: false,
        timed_out: false,
        skipped_large_file_count: 0,
        skipped_large_files: Vec::new(),
    };

    if meta.is_file() {
        let file_name = root_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if matches_file_pattern(&file_name, req.pattern.as_deref()) {
            if meta.len() > req.max_file_size {
                state.skipped_large_file_count += 1;
                state.skipped_large_files.push(file_name);
            } else {
                let single = [(root_path.clone(), file_name)];
                scan_files_sequential(&single, &req, &query_lower, deadline, &mut state);
            }
        }
    } else if meta.is_dir() {
        let mut files: Vec<(PathBuf, String)> = Vec::new();
        collect_files(
            &root_path, &root_path, &req, deadline, &mut files, &mut state,
        );
        if !state.timed_out {
            if files.len() >= PARALLEL_FILE_THRESHOLD {
                scan_files_parallel(&files, &req, &query_lower, deadline, &mut state);
            } else {
                scan_files_sequential(&files, &req, &query_lower, deadline, &mut state);
            }
        }
    } else {
        return Err(format!(
            "Search path must be a file or directory: {}",
            req.path
        ));
    }

    let duration_ms = start.elapsed().as_millis();
    let mut out = String::with_capacity(512 + state.matches.len() * 128);
    out.push_str("{\"matches\":[");
    for (i, m) in state.matches.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"file\":");
        out.push_str(&json_escape(&m.file));
        out.push_str(&format!(
            ",\"line\":{},\"column\":{},\"preview\":",
            m.line, m.column
        ));
        out.push_str(&json_escape(&m.preview));
        out.push('}');
    }
    out.push_str(&format!(
        "],\"totalMatches\":{},\"totalFilesScanned\":{},\"durationMs\":{},\"truncated\":{}",
        state.matches.len(),
        state.total_files_scanned,
        duration_ms,
        state.truncated
    ));
    if state.timed_out {
        out.push_str(",\"timedOut\":true");
    }
    out.push_str(&format!(
        ",\"skippedLargeFileCount\":{}",
        state.skipped_large_file_count
    ));
    if state.skipped_large_file_count > 0 {
        out.push_str(",\"skippedLargeFiles\":[");
        for (i, f) in state.skipped_large_files.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&json_escape(f));
        }
        out.push_str(&format!("],\"maxFileSizeBytes\":{}", req.max_file_size));
    }
    out.push('}');
    println!("{out}");
    Ok(())
}
