//! libvips through the libvips crate: setup, error messages, and the few calls whose generated
//! `*_with_opts` functions can't be used.
//!
//! The crate is generated from libvips 8.18, and each `*_with_opts` function passes *every*
//! optional argument that 8.18 knows. libvips rejects an argument it doesn't have, so an operation
//! that gained or renamed an argument after the oldest libvips this addon supports (8.15, Ubuntu
//! 24.04 and Debian 13) must not be called that way:
//!
//! - `thumbnail_image_with_opts` passes `input-profile` and `output-profile` (named
//!   `import-profile` and `export-profile` before 8.16): `thumbnail_image` here calls libvips'
//!   variadic function from the crate's `bindings` with only the arguments it sets.
//! - `find_trim_with_opts` passes `line_art` (8.16): trimming is built from older operations (see
//!   `trim_box`).
//!
//! Savers and loaders take their options as a string (`.jpg[Q=80]`), which names only the options
//! given and works with every version.
//!
//! Two more things to keep in mind with this crate: `VipsImage` derives `Clone` without taking a
//! reference (a clone unrefs the same object twice when both are dropped), so images are never
//! cloned here; and the `Default` of the option structs that hold a `VipsInterpolate` takes one of
//! libvips' static interpolators, which their `Drop` then unrefs: those structs are built by hand.

use libvips::bindings;
use libvips::ops::{self, Interesting, Interpretation, OperationBoolean, OperationRelational, Size};
use libvips::{VipsApp, VipsImage};
use std::ffi::{c_char, c_int, CStr};
use std::ptr::{null, null_mut};
use std::sync::{Mutex, OnceLock};

pub type VResult<T> = Result<T, String>;

static APP: OnceLock<Result<VipsApp, String>> = OnceLock::new();
static MMAP_THRESHOLD: OnceLock<u32> = OnceLock::new();
/// libvips' error buffer is one per process: reading and clearing it is one step
static ERRORS: Mutex<()> = Mutex::new(());

/// Starts libvips once (on the first call, from any thread)
pub fn init() -> VResult<&'static VipsApp> {
  APP
    .get_or_init(|| {
      #[cfg(libvips_dll)]
      load_libvips()?;
      MMAP_THRESHOLD.get_or_init(set_mmap_threshold);
      // libvips loads its modules (AVIF and HEIF, JPEG XL, PDF… in Debian's and Homebrew's
      // builds) from the libdir it works out when it starts, from the environment variable
      // VIPSHOME first. Another libvips sets VIPSHOME when it starts: sharp's to its build prefix
      // (/target), so in a process that had loaded sharp (a plugin such as
      // gatsby-plugin-manifest, or a parent process) this libvips would find no modules and
      // could not write AVIF. It keeps the first libdir it works out: work it out first, from a
      // variable of this addon (GOATLY_IMAGE_VIPSHOME, unset: libvips' own location).
      unsafe {
        bindings::vips_guess_libdir(c"goatly-image".as_ptr(), c"GOATLY_IMAGE_VIPSHOME".as_ptr());
      }
      let app = VipsApp::new("goatly-image", false)
        .map_err(|e| format!("Could not start libvips: {e:?}"))?;
      // libvips prints its warnings (e.g. "heifload: ignoring nclx profile") to stderr: failOn
      // turns those that matter into errors. Like libvips does when VIPS_WARNING is set when it
      // starts (as sharp sets it, which doesn't reach this addon from JavaScript under Bun), they
      // go to a handler that drops them.
      unsafe extern "C" fn drop_warning(
        _: *const c_char,
        _: bindings::GLogLevelFlags,
        _: *const c_char,
        _: bindings::gpointer,
      ) {
      }
      unsafe {
        bindings::g_log_set_handler(
          c"VIPS".as_ptr(),
          bindings::GLogLevelFlags_G_LOG_LEVEL_WARNING,
          Some(drop_warning),
          null_mut(),
        );
      }
      // Outputs run side by side on our own threads (see lib.rs), each pipeline on one libvips
      // worker: images are marked so when they are loaded (see one_thread). libvips' own thread
      // count stays as it is (one per CPU, or VIPS_CONCURRENCY): from 8.16, heifsave gives it to
      // the AV1 encoder, which would otherwise encode each AVIF on one thread.
      // the operation cache keeps references to images (and their memory) for reuse: images are
      // processed once here
      app.cache_set_max(0);
      app.cache_set_max_mem(0);
      app.cache_set_max_files(0);
      Ok(app)
    })
    .as_ref()
    .map_err(|e| e.clone())
}

/// The size from which glibc's malloc maps memory of its own for a block (`mallopt`'s
/// `M_MMAP_THRESHOLD`), as this addon set it (glibc accepted it): 0 when it didn't (not glibc on a
/// 64-bit system, `GOATLY_IMAGE_MMAP_THRESHOLD=0`, or the user's own malloc settings).
/// Windows, linked to sharp's libvips-42.dll (build.rs): the addon loads the DLL with delay
/// loading, and Windows has no rpath. Loaded here first, by its path, from sharp's
/// @img/sharp-win32-<arch> package where package managers put it (the directories of `SEARCH` in
/// build.rs, from the addon's own directory), the DLL's first call then finds it loaded. Its own
/// dependencies are Windows' (and the DLLs next to it).
#[cfg(libvips_dll)]
fn load_libvips() -> VResult<()> {
  use std::ffi::{c_void, OsString};
  use std::os::windows::ffi::{OsStrExt, OsStringExt};
  use std::path::PathBuf;

  type Module = *mut c_void;
  #[link(name = "kernel32")]
  extern "system" {
    fn GetModuleHandleExW(flags: u32, name: *const u16, module: *mut Module) -> i32;
    fn GetModuleFileNameW(module: Module, name: *mut u16, size: u32) -> u32;
    fn LoadLibraryExW(name: *const u16, file: *mut c_void, flags: u32) -> Module;
  }
  const FROM_ADDRESS: u32 = 0x4;
  const UNCHANGED_REFCOUNT: u32 = 0x2;
  // (the DLL's own dependencies are looked for in its directory first)
  const LOAD_WITH_ALTERED_SEARCH_PATH: u32 = 0x8;

  // the addon's file, from the address of this function
  let mut module: Module = null_mut();
  let address = load_libvips as fn() -> VResult<()> as *const u16;
  if unsafe { GetModuleHandleExW(FROM_ADDRESS | UNCHANGED_REFCOUNT, address, &mut module) } == 0 {
    return Err("libvips-42.dll: could not find the addon's own file".into());
  }
  let mut name = vec![0u16; 32768];
  let length = unsafe { GetModuleFileNameW(module, name.as_mut_ptr(), name.len() as u32) };
  let addon = PathBuf::from(OsString::from_wide(&name[..length as usize]));
  let native = addon.parent().ok_or("libvips-42.dll: the addon's file has no directory")?;

  let dirs: Vec<PathBuf> = env!("GOATLY_IMAGE_LIBVIPS_DIRS")
    .split(';')
    .map(|dir| native.join(dir.replace('/', "\\")))
    .collect();
  for dir in &dirs {
    let dll = dir.join("libvips-42.dll");
    if !dll.is_file() {
      continue;
    }
    let wide: Vec<u16> = dll.as_os_str().encode_wide().chain([0]).collect();
    if unsafe { LoadLibraryExW(wide.as_ptr(), null_mut(), LOAD_WITH_ALTERED_SEARCH_PATH) }.is_null() {
      return Err(format!(
        "libvips-42.dll: could not load {}: {}",
        dll.display(),
        std::io::Error::last_os_error()
      ));
    }
    return Ok(());
  }
  Err(format!(
    "libvips-42.dll: not found in {}",
    dirs.iter().map(|d| d.display().to_string()).collect::<Vec<_>>().join(", ")
  ))
}

pub fn mmap_threshold() -> u32 {
  MMAP_THRESHOLD.get().copied().unwrap_or(0)
}

/// glibc's malloc gives a block of `M_MMAP_THRESHOLD` bytes or more memory mapped for it alone,
/// which goes back to the system when it's freed. The threshold starts at 128 KiB but follows the
/// largest mapped block freed so far (up to 32 MiB), and so does the trim threshold (twice that),
/// below which the free memory at the top of a heap is kept: after the first decoded image, the
/// next ones (megabytes each) come from the heaps, one per thread that allocates (up to 8 per CPU),
/// where freed memory mostly stays with the process. Fixed thresholds (which also turn the
/// adjusting off) return image memory when an image is done: in the benchmarks (BENCHMARKS.md),
/// the peak memory of a cold build, develop and processing images on all CPUs was 39–53% lower,
/// for 2–5% more CPU time processing images (2% less in a cold build). They apply to the whole
/// process, where blocks of 1 MiB and more are rare outside of images.
///
/// `GOATLY_IMAGE_MMAP_THRESHOLD` sets another size in bytes (0: glibc's own thresholds). glibc's
/// own settings that fix the thresholds (`MALLOC_MMAP_THRESHOLD_`, `MALLOC_TRIM_THRESHOLD_`,
/// `MALLOC_TOP_PAD_`, `MALLOC_MMAP_MAX_` and their `GLIBC_TUNABLES`) are left as they are. Not on
/// 32-bit systems, where glibc's own threshold stays below 512 KiB.
#[cfg(all(target_os = "linux", target_env = "gnu", target_pointer_width = "64"))]
fn set_mmap_threshold() -> u32 {
  extern "C" {
    fn mallopt(param: c_int, value: c_int) -> c_int;
  }
  const M_TRIM_THRESHOLD: c_int = -1;
  const M_MMAP_THRESHOLD: c_int = -3;
  const DEFAULT: u32 = 1 << 20;
  /// (the trim threshold, twice as much, is a C int; glibc 2.34 and older refuse more than 32 MiB)
  const MAX: u32 = 1 << 29;
  const OWN: [(&str, &str); 4] = [
    ("MALLOC_MMAP_THRESHOLD_", "glibc.malloc.mmap_threshold"),
    ("MALLOC_TRIM_THRESHOLD_", "glibc.malloc.trim_threshold"),
    ("MALLOC_TOP_PAD_", "glibc.malloc.top_pad"),
    ("MALLOC_MMAP_MAX_", "glibc.malloc.mmap_max"),
  ];
  let tunables = std::env::var("GLIBC_TUNABLES").unwrap_or_default();
  if OWN
    .iter()
    .any(|(variable, tunable)| std::env::var_os(variable).is_some() || tunables.contains(tunable))
  {
    return 0;
  }
  let bytes = std::env::var("GOATLY_IMAGE_MMAP_THRESHOLD")
    .ok()
    .and_then(|value| value.trim().parse::<u64>().ok())
    .map_or(DEFAULT, |bytes| bytes.min(MAX as u64) as u32);
  if bytes == 0 || unsafe { mallopt(M_MMAP_THRESHOLD, bytes as c_int) } != 1 {
    return 0;
  }
  unsafe { mallopt(M_TRIM_THRESHOLD, (bytes * 2) as c_int) };
  bytes
}

#[cfg(not(all(target_os = "linux", target_env = "gnu", target_pointer_width = "64")))]
fn set_mmap_threshold() -> u32 {
  0
}

pub fn version() -> String {
  init()
    .ok()
    .and_then(|app| app.version_string().ok().map(str::to_owned))
    .unwrap_or_default()
}

/// The message in libvips' error buffer (cleared), for an operation that failed
pub fn take_error() -> String {
  let _guard = ERRORS.lock().unwrap_or_else(|e| e.into_inner());
  unsafe {
    let ptr = bindings::vips_error_buffer();
    let message = if ptr.is_null() {
      String::new()
    } else {
      CStr::from_ptr(ptr).to_string_lossy().trim().to_owned()
    };
    bindings::vips_error_clear();
    message
  }
}

/// `.ctx("resize")?`: an error of the crate becomes "resize: <libvips' message>"
pub trait Ctx<T> {
  fn ctx(self, what: &str) -> VResult<T>;
}

impl<T> Ctx<T> for libvips::Result<T> {
  fn ctx(self, what: &str) -> VResult<T> {
    self.map_err(|e| {
      let message = take_error();
      if message.is_empty() {
        format!("{what}: {e:?}")
      } else {
        format!("{what}: {message}")
      }
    })
  }
}

/// An image that several threads read. libvips images are immutable once built and their
/// reference counts are atomic, so reading one from many threads is what libvips is made for;
/// the crate only lacks the marker traits.
pub struct Shared(pub VipsImage);
unsafe impl Send for Shared {}
unsafe impl Sync for Shared {}

impl Shared {
  /// (a method: a closure that used `.0` would capture the image itself, which isn't Sync)
  pub fn get(&self) -> &VipsImage {
    &self.0
  }
}

/// The values of the pixel at (x, y), one per band
pub fn pixel(image: &VipsImage, x: i32, y: i32) -> VResult<Vec<f64>> {
  let area = ops::extract_area(image, x, y, 1, 1).ctx("extract_area")?;
  let doubles = ops::cast(&area, ops::BandFormat::Double).ctx("cast")?;
  let bytes = doubles.image_write_to_memory();
  Ok(
    bytes
      .chunks_exact(8)
      .map(|c| f64::from_ne_bytes(c.try_into().unwrap()))
      .collect(),
  )
}

/// The area that differs from the top-left pixel by more than `threshold` (like sharp's `trim`),
/// as (left, top, width, height), or None when every pixel is like it. `find_trim` with its
/// defaults (background 255, threshold 10) runs on a mask of the differing pixels, so the call
/// passes no optional argument.
pub fn trim_box(image: &VipsImage, threshold: f64) -> VResult<Option<(i32, i32, i32, i32)>> {
  let colour_bands = if image.image_hasalpha() {
    image.get_bands() - 1
  } else {
    image.get_bands()
  };
  let colour = if colour_bands == image.get_bands() {
    ops::copy(image).ctx("copy")?
  } else {
    ops::extract_band_with_opts(image, 0, &ops::ExtractBandOptions { n: colour_bands })
      .ctx("extract_band")?
  };
  let background = pixel(&colour, 0, 0)?;
  let mut ones = vec![1.0; background.len()];
  let mut offsets: Vec<f64> = background.iter().map(|b| -b).collect();
  let difference = ops::abs(&ops::linear(&colour, &mut ones, &mut offsets).ctx("linear")?)
    .ctx("abs")?;
  let differs = ops::relational_const(
    &difference,
    OperationRelational::More,
    &mut vec![threshold; background.len()],
  )
  .ctx("relational_const")?;
  let any = if background.len() > 1 {
    ops::bandbool(&differs, OperationBoolean::Or).ctx("bandbool")?
  } else {
    differs
  };
  // the pixels to keep 0, the others 255 (find_trim's default background)
  let mask = ops::invert(&any).ctx("invert")?;
  let (left, top, width, height) = ops::find_trim(&mask).ctx("find_trim")?;
  Ok(if width > 0 && height > 0 { Some((left, top, width, height)) } else { None })
}

/// The image in 8-bit sRGB (or 8-bit grey, with its alpha), what web formats and the background
/// colours here expect
pub fn to_srgb8(image: VipsImage) -> VResult<VipsImage> {
  let interpretation = image.get_interpretation().unwrap_or(Interpretation::Srgb);
  let mut image = match interpretation {
    Interpretation::Srgb | Interpretation::BW => image,
    Interpretation::Grey16 => ops::colourspace(&image, Interpretation::BW).ctx("colourspace")?,
    // (CMYK with the image's profile, else libvips' built-in one)
    _ => ops::colourspace(&image, Interpretation::Srgb).ctx("colourspace")?,
  };
  if !matches!(image.get_format(), Ok(ops::BandFormat::Uchar)) {
    image = ops::cast(&image, ops::BandFormat::Uchar).ctx("cast")?;
  }
  Ok(image)
}

/// Whether the image has an embedded ICC profile
pub fn has_profile(image: &VipsImage) -> bool {
  let found = image.get_as_string("icc-profile-data").is_ok();
  if !found {
    // (the failed lookup left a message)
    take_error();
  }
  found
}

// The crate's `VipsImage` is a struct with one field, the `*mut bindings::VipsImage` it owns (a
// reference it unrefs on drop), and has no way to hand it out or to take one: these two convert,
// for the calls that go to `bindings` directly.
const _: () = assert!(
  std::mem::size_of::<VipsImage>() == std::mem::size_of::<*mut bindings::VipsImage>()
);

fn raw(image: &VipsImage) -> *mut bindings::VipsImage {
  // SAFETY: the struct's only field is the pointer (see above); the image keeps its reference
  unsafe { *(image as *const VipsImage as *const *mut bindings::VipsImage) }
}

fn from_raw(image: *mut bindings::VipsImage) -> VipsImage {
  // SAFETY: as above; the new `VipsImage` owns the reference the operation returned
  unsafe { std::mem::transmute::<*mut bindings::VipsImage, VipsImage>(image) }
}

/// Marks `image` to be computed on one libvips worker (`VIPS_META_CONCURRENCY`, which libvips'
/// pipelines read before their thread count): the images made from it carry the mark too. Where
/// several outputs run on our threads at once, more workers would only take turns for the CPUs.
pub fn one_thread(image: VipsImage) -> VipsImage {
  // SAFETY: the image was just made: no other thread reads its metadata yet
  unsafe { bindings::vips_image_set_int(raw(&image), c"concurrency".as_ptr(), 1) };
  image
}

/// The name of `thumbnail_image`'s option for the profile to convert to: `output-profile` from
/// 8.16, `export-profile` before (8.16 and later still take it, but may drop it)
fn output_profile_option() -> &'static CStr {
  // SAFETY: returns a version number of the libvips the addon runs with
  let version = unsafe { (bindings::vips_version(0), bindings::vips_version(1)) };
  if version >= (8, 16) {
    c"output-profile"
  } else {
    c"export-profile"
  }
}

/// libvips' `thumbnail_image` with only the arguments given (see the top of this file): to
/// `width` × `height` (`Size::Force`: exactly), cropped to it at what `crop` finds interesting,
/// and with `srgb`, converted from the image's embedded profile to sRGB
pub fn thumbnail_image(
  image: &VipsImage,
  width: i32,
  height: i32,
  size: Size,
  crop: Interesting,
  srgb: bool,
) -> VResult<VipsImage> {
  let call = |profile_option: Option<&CStr>| {
    let mut out: *mut bindings::VipsImage = null_mut();
    // SAFETY: a list of (name, value) pairs of the types libvips reads them as, which ends at the
    // first NULL name: without a profile option, the NULL in its place
    let status = unsafe {
      bindings::vips_thumbnail_image(
        raw(image),
        &mut out,
        width as c_int,
        c"height".as_ptr(),
        height as c_int,
        c"size".as_ptr(),
        size as c_int,
        c"crop".as_ptr(),
        crop as c_int,
        c"no-rotate".as_ptr(),
        1 as c_int,
        profile_option.map_or(null(), CStr::as_ptr),
        c"srgb".as_ptr(),
        null::<c_char>(),
      )
    };
    if status == 0 && !out.is_null() {
      Ok(from_raw(out))
    } else {
      Err(take_error())
    }
  };
  // (not by retrying on libvips' message: the error buffer is the process's, and another thread
  // can take the message first)
  call(srgb.then(output_profile_option)).map_err(|message| format!("thumbnail_image: {message}"))
}
