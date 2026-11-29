//! Positional reads of the store's records: the `env.lg_pread` import in WASM, a table of std
//! files natively (tests).
//!
//! Positions are virtual offsets (the records' addresses / 65536). The host maps them to its files:
//! one data file, or the segment files of a partitioned store, each holding [base, base + length)
//! at `offset - base` (runtime.ts, `makePread`). A read never crosses a file: it is short at the end
//! of the file that holds `pos` (also when the next one starts right there), and reads fully
//! otherwise. Records never cross a file either, so a short read only ever cuts read-ahead.

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
extern "C" {
    /// reads up to `len` bytes at virtual offset `pos` into `ptr`, never past the end of the file
    /// that holds `pos`: the bytes read (0: no file holds `pos`), -1 on an error
    fn lg_pread(ptr: u32, len: u32, pos: f64) -> i32;
}

/// natively: (base, length, file) by base
#[cfg(not(target_arch = "wasm32"))]
type NativeSegments = Vec<(u64, u64, std::fs::File)>;

#[cfg(not(target_arch = "wasm32"))]
static NATIVE: std::sync::Mutex<NativeSegments> = std::sync::Mutex::new(Vec::new());

/// natively: the data file the reads go to (tests): one segment at base 0
#[cfg(not(target_arch = "wasm32"))]
pub fn set_native_file(path: &std::path::Path) -> std::io::Result<()> {
    set_native_segments(&[(0, u64::MAX, path)])
}

/// natively: the segment files the reads go to, as (base, length, path) sorted by base (tests)
#[cfg(not(target_arch = "wasm32"))]
pub fn set_native_segments(segments: &[(u64, u64, &std::path::Path)]) -> std::io::Result<()> {
    let mut table = Vec::new();
    for &(base, length, path) in segments {
        table.push((base, length, std::fs::File::open(path)?));
    }
    *NATIVE.lock().unwrap() = table;
    Ok(())
}

/// one read: the bytes read (0: past the end), Err on an I/O error. Short at the end of the file
/// that holds `pos`.
pub fn pread_once(buf: &mut [u8], pos: u64) -> Result<usize, ()> {
    #[cfg(target_arch = "wasm32")]
    {
        // SAFETY: buf is a live region of this memory; the host writes at most len bytes into it.
        let n = unsafe {
            lg_pread(
                buf.as_mut_ptr() as usize as u32,
                buf.len() as u32,
                pos as f64,
            )
        };
        if n < 0 {
            Err(())
        } else {
            Ok(n as usize)
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        // (what the host does: the segment that holds pos, clamped to its end, read fully)
        #[cfg(unix)]
        use std::os::unix::fs::FileExt;
        #[cfg(windows)]
        use std::os::windows::fs::FileExt;
        let table = NATIVE.lock().unwrap();
        let Some((base, length, file)) = table
            .iter()
            .rev()
            .find(|(base, _, _)| *base <= pos)
            .filter(|(base, length, _)| pos - base < *length)
        else {
            return Ok(0);
        };
        let n = (buf.len() as u64).min(length - (pos - base)) as usize;
        let mut done = 0;
        while done < n {
            let at = pos - base + done as u64;
            // (Windows has no pread: seek_read moves the file's cursor, which nothing else uses –
            // the table is behind the lock)
            #[cfg(unix)]
            let k = file.read_at(&mut buf[done..n], at);
            #[cfg(windows)]
            let k = file.seek_read(&mut buf[done..n], at);
            let k = k.map_err(|_| ())?;
            if k == 0 {
                break;
            }
            done += k;
        }
        Ok(done)
    }
}

/// reads what the file that holds `pos` has of `buf` there: the bytes read. Stops after a short
/// read – the end of that file – and never continues into the next one: the bytes after it are of
/// another segment (`buf` holds the bytes of one file only, as the callers' record bounds assume).
pub fn pread(buf: &mut [u8], pos: u64) -> Result<usize, ()> {
    let mut done = 0;
    while done < buf.len() {
        let want = buf.len() - done;
        let n = pread_once(&mut buf[done..], pos + done as u64)?;
        done += n;
        if n < want {
            break;
        }
    }
    Ok(done)
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;

    #[test]
    fn short_reads_stop_at_a_segment_end() {
        let dir = std::env::temp_dir().join(format!("lg-data-io-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (a, b, c) = (dir.join("a"), dir.join("b"), dir.join("c"));
        std::fs::write(&a, b"0123456789").unwrap();
        std::fs::write(&b, b"abcdefghij").unwrap();
        // (a file longer than its segment: bytes after the length are not the segment's)
        std::fs::write(&c, b"KLMNOPxxxx").unwrap();
        // a at 100..110, b right after it (110..120), c after a gap (200..206)
        set_native_segments(&[(100, 10, &a), (110, 10, &b), (200, 6, &c)]).unwrap();
        let read = |pos: u64, len: usize| {
            let mut buf = vec![b'.'; len];
            let n = pread(&mut buf, pos).unwrap();
            buf.truncate(n);
            String::from_utf8(buf).unwrap()
        };
        // within a segment, and up to its very end
        assert_eq!(read(102, 4), "2345");
        assert_eq!(read(106, 4), "6789");
        // past its end: short, not continued into the next segment (contiguous bases)
        assert_eq!(read(106, 8), "6789");
        assert_eq!(read(109, 100), "9");
        // the next segment's first and last bytes
        assert_eq!(read(110, 3), "abc");
        assert_eq!(read(119, 3), "j");
        // the segment's length, not the file's
        assert_eq!(read(204, 10), "OP");
        // no segment: before the first one, in a gap, past the last one
        assert_eq!(read(99, 4), "");
        assert_eq!(read(150, 4), "");
        assert_eq!(read(206, 4), "");
        // one file at base 0 (set_native_file): reads up to the end of the file
        set_native_file(&a).unwrap();
        assert_eq!(read(8, 10), "89");
        assert_eq!(read(10, 10), "");
        // (closes the files first: Windows may refuse to delete open ones)
        set_native_segments(&[]).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
