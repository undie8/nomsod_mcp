use std::env;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_MAX_RESULTS: usize = 50;
const ABSOLUTE_MAX_RESULTS: usize = 200;
const DEFAULT_MAX_FILE_SIZE: u64 = 10 * 1024 * 1024;
const MAX_REPORTED_SKIPPED_LARGE_FILES: usize = 20;
const BINARY_CHECK_BYTES: usize = 8192;
const DEFAULT_TIMEOUT_MS: u64 = 15_000;
const PARALLEL_FILE_THRESHOLD: usize = 12;
const MAX_WORKER_THREADS: usize = 8;

const IGNORED_DIRS: &[&str] = &[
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

struct SearchRequest {
    path: String,
    query: String,
    pattern: Option<String>,
    case_sensitive: bool,
    max_results: usize,
    max_file_size: u64,
    include_hidden: bool,
    timeout_ms: u64,
}

struct SearchMatch {
    file: String,
    line: usize,
    column: usize,
    preview: String,
}

struct SearchState {
    total_files_scanned: usize,
    matches: Vec<SearchMatch>,
    truncated: bool,
    timed_out: bool,
    skipped_large_file_count: usize,
    skipped_large_files: Vec<String>,
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

enum JsonValue {
    Str(String),
    Num(f64),
    Bool(bool),
    Null,
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(input: &'a str) -> Self {
        Self {
            bytes: input.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn parse_string(&mut self) -> Result<String, String> {
        self.skip_ws();
        if self.pos >= self.bytes.len() || self.bytes[self.pos] != b'"' {
            return Err("expected '\"'".to_string());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == b'"' {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                if self.pos >= self.bytes.len() {
                    return Err("unterminated escape".to_string());
                }
                match self.bytes[self.pos] {
                    b'"' => {
                        out.push('"');
                        self.pos += 1;
                    }
                    b'\\' => {
                        out.push('\\');
                        self.pos += 1;
                    }
                    b'/' => {
                        out.push('/');
                        self.pos += 1;
                    }
                    b'b' => {
                        out.push('\x08');
                        self.pos += 1;
                    }
                    b'f' => {
                        out.push('\x0c');
                        self.pos += 1;
                    }
                    b'n' => {
                        out.push('\n');
                        self.pos += 1;
                    }
                    b'r' => {
                        out.push('\r');
                        self.pos += 1;
                    }
                    b't' => {
                        out.push('\t');
                        self.pos += 1;
                    }
                    b'u' => {
                        self.pos += 1;
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.pos + 2 <= self.bytes.len()
                                && self.bytes[self.pos] == b'\\'
                                && self.bytes[self.pos + 1] == b'u'
                            {
                                self.pos += 2;
                                let low = self.parse_hex4()?;
                                if (0xDC00..=0xDFFF).contains(&low) {
                                    let combined = 0x10000
                                        + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                                    if let Some(ch) = char::from_u32(combined) {
                                        out.push(ch);
                                    }
                                }
                            }
                        } else if let Some(ch) = char::from_u32(code as u32) {
                            out.push(ch);
                        }
                    }
                    other => {
                        out.push(other as char);
                        self.pos += 1;
                    }
                }
            } else {
                let rest = std::str::from_utf8(&self.bytes[self.pos..])
                    .map_err(|_| "invalid utf8 in json string".to_string())?;
                let ch = rest.chars().next().ok_or("unexpected eof")?;
                out.push(ch);
                self.pos += ch.len_utf8();
            }
        }
        Err("unterminated string".to_string())
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.bytes.len() {
            return Err("short unicode escape".to_string());
        }
        let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4])
            .map_err(|_| "bad unicode escape".to_string())?;
        self.pos += 4;
        u16::from_str_radix(hex, 16).map_err(|_| "invalid hex escape".to_string())
    }

    fn parse_value(&mut self) -> Result<JsonValue, String> {
        self.skip_ws();
        if self.pos >= self.bytes.len() {
            return Err("unexpected eof".to_string());
        }
        match self.bytes[self.pos] {
            b'"' => Ok(JsonValue::Str(self.parse_string()?)),
            b't' if self.bytes[self.pos..].starts_with(b"true") => {
                self.pos += 4;
                Ok(JsonValue::Bool(true))
            }
            b'f' if self.bytes[self.pos..].starts_with(b"false") => {
                self.pos += 5;
                Ok(JsonValue::Bool(false))
            }
            b'n' if self.bytes[self.pos..].starts_with(b"null") => {
                self.pos += 4;
                Ok(JsonValue::Null)
            }
            b'-' | b'0'..=b'9' => {
                let start = self.pos;
                while self.pos < self.bytes.len() {
                    match self.bytes[self.pos] {
                        b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9' => self.pos += 1,
                        _ => break,
                    }
                }
                let s = std::str::from_utf8(&self.bytes[start..self.pos])
                    .map_err(|_| "invalid number".to_string())?;
                let n = s.parse::<f64>().map_err(|_| "invalid number".to_string())?;
                Ok(JsonValue::Num(n))
            }
            _ => Err("unsupported json value".to_string()),
        }
    }

    fn parse_flat_object(&mut self) -> Result<Vec<(String, JsonValue)>, String> {
        self.skip_ws();
        if self.pos >= self.bytes.len() || self.bytes[self.pos] != b'{' {
            return Err("expected '{'".to_string());
        }
        self.pos += 1;
        let mut entries = Vec::new();
        loop {
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                return Err("unterminated object".to_string());
            }
            if self.bytes[self.pos] == b'}' {
                self.pos += 1;
                return Ok(entries);
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if self.pos >= self.bytes.len() || self.bytes[self.pos] != b':' {
                return Err("expected ':'".to_string());
            }
            self.pos += 1;
            let val = self.parse_value()?;
            entries.push((key, val));
            self.skip_ws();
            if self.pos < self.bytes.len() && self.bytes[self.pos] == b',' {
                self.pos += 1;
                continue;
            }
            if self.pos < self.bytes.len() && self.bytes[self.pos] == b'}' {
                self.pos += 1;
                return Ok(entries);
            }
            return Err("expected ',' or '}'".to_string());
        }
    }
}

fn parse_request(input: &str) -> Result<SearchRequest, String> {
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

fn glob_match_ci(pattern: &str, text: &str) -> bool {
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

fn matches_file_pattern(file_name: &str, pattern: Option<&str>) -> bool {
    let Some(raw) = pattern else {
        return true;
    };
    let parts: Vec<&str> = raw.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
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

fn is_binary(bytes: &[u8]) -> bool {
    let check_len = bytes.len().min(BINARY_CHECK_BYTES);
    bytes[..check_len].contains(&0)
}

fn normalize_rel(file_path: &Path, root_path: &Path) -> String {
    let rel = file_path.strip_prefix(root_path).unwrap_or(file_path);
    rel.to_string_lossy().replace('\\', "/")
}

fn truncate_preview(line: &str) -> String {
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

fn find_column_utf16(line: &str, query: &str, query_lower: &str, case_sensitive: bool) -> Option<usize> {
    if case_sensitive {
        let byte_idx = line.find(query)?;
        return Some(line[..byte_idx].encode_utf16().count() + 1);
    }
    let line_lower = line.to_lowercase();
    let byte_idx = line_lower.find(query_lower)?;
    Some(line_lower[..byte_idx].encode_utf16().count() + 1)
}

#[allow(clippy::too_many_arguments)]
fn scan_file_into(
    full_path: &Path,
    rel_name: &str,
    req: &SearchRequest,
    query_lower: &str,
    deadline: Instant,
    max_for_file: usize,
    out_matches: &mut Vec<SearchMatch>,
    timed_out: &mut bool,
    hit_limit: &mut bool,
) {
    let bytes = match fs::read(full_path) {
        Ok(b) => b,
        Err(_) => return,
    };
    if is_binary(&bytes) {
        return;
    }
    let content = String::from_utf8_lossy(&bytes);
    for (line_idx, raw_line) in content.split('\n').enumerate() {
        if out_matches.len() >= max_for_file {
            *hit_limit = true;
            break;
        }
        if (line_idx & 1023) == 1023 && Instant::now() >= deadline {
            *timed_out = true;
            *hit_limit = true;
            break;
        }
        let line_text = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(column) = find_column_utf16(line_text, &req.query, query_lower, req.case_sensitive) {
            out_matches.push(SearchMatch {
                file: rel_name.to_string(),
                line: line_idx + 1,
                column,
                preview: truncate_preview(line_text),
            });
            if out_matches.len() >= max_for_file {
                *hit_limit = true;
                break;
            }
        }
    }
}

fn collect_files(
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

fn scan_files_sequential(
    files: &[(PathBuf, String)],
    req: &SearchRequest,
    query_lower: &str,
    deadline: Instant,
    state: &mut SearchState,
) {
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
        let mut file_matches = Vec::new();
        let mut timed_out = false;
        let mut hit_limit = false;
        scan_file_into(
            full_path,
            rel,
            req,
            query_lower,
            deadline,
            remaining,
            &mut file_matches,
            &mut timed_out,
            &mut hit_limit,
        );
        state.matches.extend(file_matches);
        if timed_out {
            state.timed_out = true;
            state.truncated = true;
            break;
        }
        if hit_limit || state.matches.len() >= req.max_results {
            state.truncated = true;
            break;
        }
    }
}

fn scan_files_parallel(
    files: &[(PathBuf, String)],
    req: &SearchRequest,
    query_lower: &str,
    deadline: Instant,
    state: &mut SearchState,
) {
    let available = thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    let worker_count = available.clamp(2, MAX_WORKER_THREADS).min(files.len());

    let next_idx = AtomicUsize::new(0);
    let approx_matches = AtomicUsize::new(0);
    let stop_flag = AtomicBool::new(false);
    let timed_out_flag = AtomicBool::new(false);

    // Allow a small match budget headroom so deterministic ordering by file index
    // still yields exact top-N matches from earlier files when workers race.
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
                    let mut file_matches = Vec::new();
                    let mut file_timed_out = false;
                    let mut file_hit_limit = false;
                    scan_file_into(
                        full_path,
                        rel,
                        req,
                        query_lower,
                        deadline,
                        req.max_results,
                        &mut file_matches,
                        &mut file_timed_out,
                        &mut file_hit_limit,
                    );
                    if file_timed_out {
                        timed_out_ref.store(true, Ordering::Relaxed);
                        stop_ref.store(true, Ordering::Relaxed);
                    }
                    if !file_matches.is_empty() {
                        let prev = approx_ref.fetch_add(file_matches.len(), Ordering::Relaxed);
                        if prev.saturating_add(file_matches.len()) >= stop_threshold {
                            stop_ref.store(true, Ordering::Relaxed);
                        }
                        local_batches.push((idx, file_matches));
                    }
                }
                (local_scanned, local_batches)
            }));
        }
        handles
            .into_iter()
            .filter_map(|h| h.join().ok())
            .collect()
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

fn run_search() -> Result<(), String> {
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
        collect_files(&root_path, &root_path, &req, deadline, &mut files, &mut state);
        if !state.timed_out {
            if files.len() >= PARALLEL_FILE_THRESHOLD {
                scan_files_parallel(&files, &req, &query_lower, deadline, &mut state);
            } else {
                scan_files_sequential(&files, &req, &query_lower, deadline, &mut state);
            }
        }
    } else {
        return Err(format!("Search path must be a file or directory: {}", req.path));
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
        out.push_str(&format!(",\"line\":{},\"column\":{},\"preview\":", m.line, m.column));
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

fn main() {
    let args: Vec<String> = env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("version");
    match cmd {
        "version" | "--version" | "-V" => {
            println!(
                "{{\"name\":\"nomsod-native\",\"version\":{},\"capabilities\":[\"search\",\"search_parallel\"]}}",
                json_escape(VERSION)
            );
        }
        "search" => {
            if let Err(err) = run_search() {
                eprintln!("{err}");
                std::process::exit(1);
            }
        }
        _ => {
            eprintln!("Usage: nomsod-native <version|search>");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = env::temp_dir().join(format!(
            "nomsod-native-test-{}-{}-{}",
            label,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn json_escape_handles_special_control_and_thai_chars() {
        let escaped = json_escape("hello \"world\" \\\n\r\t\x01 สวัสดี");
        assert_eq!(escaped, "\"hello \\\"world\\\" \\\\\\n\\r\\t\\u0001 สวัสดี\"");
    }

    #[test]
    fn parse_request_validates_and_clamps_fields() {
        let req = parse_request(
            r#"{"path":"/tmp","query":"needle","maxResults":9999,"caseSensitive":true,"includeHidden":true}"#,
        )
        .expect("parse valid request");
        assert_eq!(req.path, "/tmp");
        assert_eq!(req.query, "needle");
        assert_eq!(req.max_results, ABSOLUTE_MAX_RESULTS);
        assert!(req.case_sensitive);
        assert!(req.include_hidden);

        assert!(parse_request(r#"{"path":"/tmp"}"#).is_err());
        assert!(parse_request(r#"{"query":"abc"}"#).is_err());
    }

    #[test]
    fn matches_file_pattern_supports_globs_extensions_and_lists() {
        assert!(matches_file_pattern("app.ts", None));
        assert!(matches_file_pattern("app.TS", Some("*.ts")));
        assert!(matches_file_pattern("app.tsx", Some("*.ts,*.tsx")));
        assert!(!matches_file_pattern("app.js", Some("*.ts,*.tsx")));
        assert!(matches_file_pattern("Cargo.toml", Some("cargo.toml")));
        assert!(matches_file_pattern("note.md", Some(".md")));
    }

    #[test]
    fn is_binary_detects_nul_byte_in_prefix() {
        assert!(!is_binary(b"plain utf-8 text \xe0\xb8\xaa\xe0\xb8\xa7\xe0\xb8\xb1\xe0\xb8\xaa\xe0\xb8\x94\xe0\xb8\xb5"));
        assert!(is_binary(b"PNG\x89\x00header"));
    }

    #[test]
    fn truncate_preview_respects_utf16_budget() {
        let short = "   hello world   ";
        assert_eq!(truncate_preview(short), "hello world");

        let long = "a".repeat(200);
        let truncated = truncate_preview(&long);
        assert!(truncated.ends_with("..."));
        assert_eq!(truncated.len(), 163);
    }

    #[test]
    fn find_column_utf16_handles_case_and_unicode() {
        assert_eq!(find_column_utf16("alpha BETA gamma", "beta", "beta", false), Some(7));
        assert_eq!(find_column_utf16("alpha BETA gamma", "beta", "beta", true), None);
        // Emoji '🚀' takes 2 UTF-16 code units, so 'ok' starts at column 4 (1-based)
        assert_eq!(find_column_utf16("🚀 ok", "ok", "ok", true), Some(4));
        assert_eq!(find_column_utf16("สวัสดี Nomsod", "nomsod", "nomsod", false), Some(8));
    }

    #[test]
    fn collect_and_scan_skips_ignored_dirs_binary_and_large_files() {
        let dir = make_temp_dir("scan");
        fs::create_dir_all(dir.join("node_modules")).unwrap();
        fs::create_dir_all(dir.join(".hidden")).unwrap();
        fs::write(dir.join("node_modules/ignored.ts"), "needle here").unwrap();
        fs::write(dir.join(".hidden/secret.ts"), "needle hidden").unwrap();
        fs::write(dir.join("binary.ts"), b"needle\x00binary").unwrap();
        fs::write(dir.join("large.ts"), "needle ".repeat(500)).unwrap();
        fs::write(dir.join("match.ts"), "line1\nfind NEEDLE here\n").unwrap();

        let req = SearchRequest {
            path: dir.to_string_lossy().to_string(),
            query: "needle".to_string(),
            pattern: Some("*.ts".to_string()),
            case_sensitive: false,
            max_results: 10,
            max_file_size: 1024,
            include_hidden: false,
            timeout_ms: 5_000,
        };
        let deadline = Instant::now() + Duration::from_millis(req.timeout_ms);
        let mut files = Vec::new();
        let mut state = SearchState {
            total_files_scanned: 0,
            matches: Vec::new(),
            truncated: false,
            timed_out: false,
            skipped_large_file_count: 0,
            skipped_large_files: Vec::new(),
        };
        collect_files(&dir, &dir, &req, deadline, &mut files, &mut state);
        scan_files_sequential(&files, &req, "needle", deadline, &mut state);

        assert_eq!(state.skipped_large_file_count, 1);
        assert_eq!(state.matches.len(), 1);
        assert_eq!(state.matches[0].file, "match.ts");
        assert_eq!(state.matches[0].line, 2);
        assert_eq!(state.matches[0].column, 6);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parallel_scan_matches_sequential_deterministically() {
        let dir = make_temp_dir("parallel");
        for i in 0..18 {
            let name = format!("file_{i:02}.txt");
            fs::write(dir.join(name), format!("header\ntarget token #{i}\n")).unwrap();
        }
        let req = SearchRequest {
            path: dir.to_string_lossy().to_string(),
            query: "target token".to_string(),
            pattern: Some("*.txt".to_string()),
            case_sensitive: true,
            max_results: 10,
            max_file_size: DEFAULT_MAX_FILE_SIZE,
            include_hidden: false,
            timeout_ms: 5_000,
        };
        let deadline = Instant::now() + Duration::from_millis(req.timeout_ms);
        let mut files = Vec::new();
        let mut collect_state = SearchState {
            total_files_scanned: 0,
            matches: Vec::new(),
            truncated: false,
            timed_out: false,
            skipped_large_file_count: 0,
            skipped_large_files: Vec::new(),
        };
        collect_files(&dir, &dir, &req, deadline, &mut files, &mut collect_state);
        assert_eq!(files.len(), 18);

        let mut seq_state = SearchState {
            total_files_scanned: 0,
            matches: Vec::new(),
            truncated: false,
            timed_out: false,
            skipped_large_file_count: 0,
            skipped_large_files: Vec::new(),
        };
        scan_files_sequential(&files, &req, "target token", deadline, &mut seq_state);

        let mut par_state = SearchState {
            total_files_scanned: 0,
            matches: Vec::new(),
            truncated: false,
            timed_out: false,
            skipped_large_file_count: 0,
            skipped_large_files: Vec::new(),
        };
        scan_files_parallel(&files, &req, "target token", deadline, &mut par_state);

        assert_eq!(seq_state.matches.len(), 10);
        assert_eq!(par_state.matches.len(), 10);
        assert!(par_state.truncated);
        let seq_files: Vec<&str> = seq_state.matches.iter().map(|m| m.file.as_str()).collect();
        let par_files: Vec<&str> = par_state.matches.iter().map(|m| m.file.as_str()).collect();
        assert_eq!(seq_files, par_files);

        let _ = fs::remove_dir_all(&dir);
    }
}

