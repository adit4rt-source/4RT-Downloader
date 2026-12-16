//! The `.4rt` part file of a segmented download.
//!
//! Every connection writes at its own position in the file. On NTFS, writing
//! far beyond what has been written so far (the "valid data length") makes
//! Windows first fill the whole gap with zeros, synchronously. With 8 or 16
//! connections spread over the file that turned a 750 MB/s download into
//! 110 MB/s (measured with tests/bench/speed_bench.js). A *sparse* file has no
//! such gap to fill, so the part file is made sparse.
//!
//! It stays sparse when it is complete (like qBittorrent's files): every byte
//! is allocated by then, so it behaves like any other file. Turning the flag
//! off again would make Windows write the whole file to disk on the spot,
//! which delayed "complete" by seconds for big files.

use std::fs::File;
use std::path::Path;

const NO_SPACE: &str = "Disk write error: not enough free disk space for this file";

/// Gives a freshly created (empty) part file its final size.
pub fn prepare(file: &File, dir: &Path, total: u64) -> Result<(), String> {
    // A sparse file does not reserve its space, so ask the disk first.
    if let Some(free) = free_space(dir) {
        if free < total {
            return Err(NO_SPACE.to_string());
        }
    }
    set_sparse(file);
    file.set_len(total).map_err(|e| match e.raw_os_error() {
        Some(112) | Some(39) | Some(28) => NO_SPACE.to_string(),
        _ => format!("Preallocate failed: {e}"),
    })
}

#[cfg(windows)]
fn set_sparse(file: &File) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Ioctl::{FILE_SET_SPARSE_BUFFER, FSCTL_SET_SPARSE};
    use windows::Win32::System::IO::DeviceIoControl;

    let input = FILE_SET_SPARSE_BUFFER { SetSparse: true };
    let mut returned = 0u32;
    // Fails harmlessly on file systems without sparse files (FAT32, exFAT…).
    unsafe {
        DeviceIoControl(
            HANDLE(file.as_raw_handle()),
            FSCTL_SET_SPARSE,
            Some(&input as *const FILE_SET_SPARSE_BUFFER as *const core::ffi::c_void),
            std::mem::size_of::<FILE_SET_SPARSE_BUFFER>() as u32,
            None,
            0,
            Some(&mut returned),
            None,
        )
        .is_ok()
    }
}

/// Other systems create sparse files by themselves when a file is extended.
#[cfg(not(windows))]
fn set_sparse(_file: &File) -> bool {
    true
}

#[cfg(windows)]
fn free_space(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut free = 0u64;
    unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut free), None, None) }
        .ok()
        .map(|_| free)
}

#[cfg(not(windows))]
fn free_space(_dir: &Path) -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Seek, SeekFrom, Write};

    #[test]
    fn part_file_gets_its_size_and_reads_back_what_was_written() {
        let dir = std::env::temp_dir().join(format!("4rt-diskio-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("a.bin.4rt");
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        prepare(&f, &dir, 8 << 20).unwrap();
        assert_eq!(f.metadata().unwrap().len(), 8 << 20);
        // Far apart writes, as two connections would do.
        f.seek(SeekFrom::Start(6 << 20)).unwrap();
        f.write_all(b"tail").unwrap();
        f.seek(SeekFrom::Start(0)).unwrap();
        f.write_all(b"head").unwrap();
        drop(f);

        let mut data = Vec::new();
        std::fs::File::open(&path).unwrap().read_to_end(&mut data).unwrap();
        assert_eq!(data.len(), 8 << 20);
        assert_eq!(&data[..4], b"head");
        assert_eq!(&data[6 << 20..(6 << 20) + 4], b"tail");
        assert!(data[4..6 << 20].iter().all(|&b| b == 0), "the gap reads as zeros");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_file_bigger_than_the_disk_is_refused_up_front() {
        let dir = std::env::temp_dir();
        if free_space(&dir).is_none() {
            return; // not measurable here
        }
        let path = dir.join(format!("4rt-diskio-huge-{}.4rt", std::process::id()));
        let f = std::fs::File::create(&path).unwrap();
        let err = prepare(&f, &dir, u64::MAX / 2).unwrap_err();
        assert!(err.contains("not enough free disk space"), "{err}");
        drop(f);
        std::fs::remove_file(&path).ok();
    }
}
