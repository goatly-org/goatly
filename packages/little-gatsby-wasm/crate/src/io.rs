//! Positional reads of the data file: the `env.lg_pread` import in WASM (the host does
//! `fs.readSync(fd, view, 0, len, pos)` on one read-only fd, valid in every thread), a std file
//! natively (tests).

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
extern "C" {
    /// reads up to `len` bytes at file position `pos` into `ptr`; the bytes read, -1 on an error
    fn lg_pread(ptr: u32, len: u32, pos: f64) -> i32;
}

#[cfg(not(target_arch = "wasm32"))]
static NATIVE_FILE: std::sync::Mutex<Option<std::fs::File>> = std::sync::Mutex::new(None);

/// natively: the data file the reads go to (tests)
#[cfg(not(target_arch = "wasm32"))]
pub fn set_native_file(path: &std::path::Path) -> std::io::Result<()> {
    *NATIVE_FILE.lock().unwrap() = Some(std::fs::File::open(path)?);
    Ok(())
}

/// one read: the bytes read (0 at the end of the file), Err on an I/O error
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
        use std::os::unix::fs::FileExt;
        let g = NATIVE_FILE.lock().unwrap();
        let f = g.as_ref().ok_or(())?;
        f.read_at(buf, pos).map_err(|_| ())
    }
}

/// reads as much of `buf` as the file has at `pos`: the bytes read
pub fn pread(buf: &mut [u8], pos: u64) -> Result<usize, ()> {
    let mut done = 0;
    while done < buf.len() {
        let n = pread_once(&mut buf[done..], pos + done as u64)?;
        if n == 0 {
            break;
        }
        done += n;
    }
    Ok(done)
}
