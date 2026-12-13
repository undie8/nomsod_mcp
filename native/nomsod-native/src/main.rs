mod json;
mod search;
mod tree;

use std::env;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn main() {
    let args: Vec<String> = env::args().collect();
    let cmd = args.get(1).map(|s| s.as_str()).unwrap_or("version");
    match cmd {
        "version" | "--version" | "-V" => {
            println!(
                "{{\"name\":\"nomsod-native\",\"version\":{},\"capabilities\":[\"search\",\"search_parallel\",\"tree\"]}}",
                json::json_escape(VERSION)
            );
        }
        "search" => {
            if let Err(err) = search::run_search() {
                eprintln!("{err}");
                std::process::exit(1);
            }
        }
        "tree" => {
            if let Err(err) = tree::run_tree() {
                eprintln!("{err}");
                std::process::exit(1);
            }
        }
        _ => {
            eprintln!("Usage: nomsod-native <version|search|tree>");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::json::json_escape;
    use super::search::*;
    use std::env;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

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
        assert_eq!(
            find_column_utf16("alpha BETA gamma", "beta", "beta", false),
            Some(7)
        );
        assert_eq!(
            find_column_utf16("alpha BETA gamma", "beta", "beta", true),
            None
        );
        assert_eq!(find_column_utf16("🚀 ok", "ok", "ok", true), Some(4));
        assert_eq!(
            find_column_utf16("สวัสดี Nomsod", "nomsod", "nomsod", false),
            Some(8)
        );
    }

    #[test]
    fn find_column_utf16_handles_expanding_lowercase_chars() {
        // Turkish capital dotted I ('İ', U+0130, 1 UTF-16 unit) expands to "i\u{307}" (2 UTF-16 units)
        // when lowercased; column of "foo" in "İ foo" must still be 3 (not 4).
        assert_eq!(
            find_column_utf16("İ foo", "foo", "foo", false),
            Some(3)
        );
        assert_eq!(
            find_column_utf16("İİİ TARGET", "target", "target", false),
            Some(5)
        );
        // Combined surrogate pair ('🚀' = 2 UTF-16 units) + expanding 'İ' (1 UTF-16 unit) + ' ' (1) => col 5
        assert_eq!(
            find_column_utf16("🚀İ foo", "foo", "foo", false),
            Some(5)
        );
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

    #[test]
    fn tree_request_validates_and_clamps_bounds() {
        use super::tree::*;
        let req = parse_tree_request(
            r#"{"path":"/tmp","includeHidden":true,"maxDepth":999,"maxEntries":999999,"topLargest":999,"timeoutMs":999999}"#,
        )
        .expect("parse valid tree request");
        assert_eq!(req.path, "/tmp");
        assert!(req.include_hidden);
        assert_eq!(req.max_depth, ABSOLUTE_MAX_DEPTH);
        assert_eq!(req.max_entries, ABSOLUTE_MAX_ENTRIES);
        assert_eq!(req.top_largest, ABSOLUTE_TOP_LARGEST);
        assert_eq!(req.timeout_ms, MAX_TREE_TIMEOUT_MS);

        assert!(parse_tree_request(r#"{}"#).is_err());
        assert!(parse_tree_request(r#"{"path":"   "}"#).is_err());
    }

    #[test]
    fn tree_summary_counts_extensions_ignores_dirs_and_ranks_largest() {
        use super::tree::*;
        let dir = make_temp_dir("tree");
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        fs::create_dir_all(dir.join(".hidden")).unwrap();
        fs::write(dir.join("README.md"), "hello").unwrap();
        fs::write(dir.join("src/a.ts"), "a".repeat(120)).unwrap();
        fs::write(dir.join("src/b.ts"), "b".repeat(40)).unwrap();
        fs::write(dir.join("node_modules/pkg/ignored.js"), "x".repeat(500)).unwrap();
        fs::write(dir.join(".hidden/secret.txt"), "secret").unwrap();

        let req = TreeRequest {
            path: dir.to_string_lossy().to_string(),
            include_hidden: false,
            max_depth: 8,
            max_entries: 1000,
            top_largest: 2,
            timeout_ms: 5_000,
        };
        let summary = summarize_directory(&req).expect("summarize dir");
        assert_eq!(summary.file_count, 3);
        assert_eq!(summary.dir_count, 1);
        assert_eq!(summary.total_bytes, 165);
        assert_eq!(summary.skipped_ignored_dirs, 1);
        assert!(!summary.truncated);
        assert!(!summary.timed_out);
        assert_eq!(summary.extension_counts.get(".ts"), Some(&2));
        assert_eq!(summary.extension_counts.get(".md"), Some(&1));
        assert_eq!(summary.top_largest_files.len(), 2);
        assert_eq!(summary.top_largest_files[0].path, "src/a.ts");
        assert_eq!(summary.top_largest_files[0].bytes, 120);

        let json = format_tree_json(&summary);
        assert!(json.contains("\"fileCount\":3"));
        assert!(json.contains("\"src/a.ts\""));

        let _ = fs::remove_dir_all(&dir);
    }
}
