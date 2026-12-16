//! Crash-safe JSON persistence.
//!
//! The previous code used `fs::write` directly, so a crash or power loss in the
//! middle of a write left a truncated `downloads.json` and the whole list was
//! silently replaced by an empty one on the next start. Writes now go to a
//! temporary file that is flushed to disk and then renamed over the target, and
//! a known-good `.bak` copy is kept as a fallback.

use serde::de::DeserializeOwned;
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn sibling(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

pub fn atomic_write(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = sibling(path, ".tmp");
    let written = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()
    })();
    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    // An antivirus or indexer can hold the target for a moment: try again
    // before giving up, and never leave the temporary file behind.
    let mut last = None;
    for attempt in 0..5u64 {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(10 << attempt));
            }
        }
    }
    let _ = fs::remove_file(&tmp);
    Err(last.expect("at least one attempt"))
}

pub fn write_json<T: Serialize>(path: &Path, value: &T, pretty: bool) -> std::io::Result<()> {
    let data = if pretty {
        serde_json::to_vec_pretty(value)
    } else {
        serde_json::to_vec(value)
    }
    .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    atomic_write(path, &data)
}

/// Copies the current file to `<file>.bak` (best effort).
pub fn backup_copy(path: &Path) {
    if path.exists() {
        let _ = fs::copy(path, sibling(path, ".bak"));
    }
}

fn parse<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str::<T>(text.trim_start_matches('\u{feff}')).ok()
}

/// Loads `path`, falling back to `<path>.bak` when the main file is missing or
/// corrupt. The boolean is `true` when the backup had to be used.
pub fn load_json<T: DeserializeOwned>(path: &Path) -> Option<(T, bool)> {
    // Loading happens at start-up: a `.tmp` beside the file is a write that was
    // interrupted (the app was killed mid-save). The file itself is still the
    // last complete version, so the leftover is only clutter.
    let _ = fs::remove_file(sibling(path, ".tmp"));
    if let Some(v) = parse::<T>(path) {
        return Some((v, false));
    }
    parse::<T>(&sibling(path, ".bak")).map(|v| (v, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Debug, PartialEq, Serialize, Deserialize)]
    struct Sample {
        name: String,
        n: u32,
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "four-rt-test-{tag}-{}-{}",
            std::process::id(),
            crate::util::now_secs()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn roundtrip_and_no_tmp_left_behind() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("data.json");
        let value = Sample { name: "a".into(), n: 7 };
        write_json(&path, &value, true).unwrap();
        let (loaded, from_bak): (Sample, bool) = load_json(&path).unwrap();
        assert_eq!(loaded, value);
        assert!(!from_bak);
        assert!(!sibling(&path, ".tmp").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupt_main_file_falls_back_to_backup() {
        let dir = temp_dir("fallback");
        let path = dir.join("data.json");
        write_json(&path, &Sample { name: "good".into(), n: 1 }, false).unwrap();
        backup_copy(&path);
        fs::write(&path, b"{ this is not json").unwrap();

        let (loaded, from_bak): (Sample, bool) = load_json(&path).unwrap();
        assert_eq!(loaded.name, "good");
        assert!(from_bak);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_everything_gives_none() {
        let dir = temp_dir("missing");
        assert!(load_json::<Sample>(&dir.join("nope.json")).is_none());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn utf8_bom_is_tolerated() {
        let dir = temp_dir("bom");
        let path = dir.join("data.json");
        fs::write(&path, "\u{feff}{\"name\":\"bom\",\"n\":3}").unwrap();
        let (loaded, _): (Sample, bool) = load_json(&path).unwrap();
        assert_eq!(loaded.n, 3);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_leftover_tmp_from_an_interrupted_save_is_removed_at_load() {
        let dir = temp_dir("leftover");
        let path = dir.join("data.json");
        write_json(&path, &Sample { name: "kept".into(), n: 5 }, false).unwrap();
        fs::write(sibling(&path, ".tmp"), b"{ half written").unwrap();
        let (loaded, from_bak): (Sample, bool) = load_json(&path).unwrap();
        assert_eq!(loaded.name, "kept");
        assert!(!from_bak);
        assert!(!sibling(&path, ".tmp").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn a_failed_save_leaves_no_tmp() {
        let dir = temp_dir("failed");
        // The target is a folder: the rename can never succeed.
        let path = dir.join("data.json");
        fs::create_dir_all(&path).unwrap();
        assert!(write_json(&path, &Sample { name: "x".into(), n: 1 }, false).is_err());
        assert!(!sibling(&path, ".tmp").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn overwrite_replaces_existing_file() {
        let dir = temp_dir("overwrite");
        let path = dir.join("data.json");
        write_json(&path, &Sample { name: "old".into(), n: 1 }, false).unwrap();
        write_json(&path, &Sample { name: "new".into(), n: 2 }, false).unwrap();
        let (loaded, _): (Sample, bool) = load_json(&path).unwrap();
        assert_eq!(loaded.name, "new");
        let _ = fs::remove_dir_all(dir);
    }
}
