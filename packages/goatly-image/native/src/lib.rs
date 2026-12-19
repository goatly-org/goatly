//! The Node-API addon of @goatly/image: image processing with libvips (through the libvips
//! crate), for the gatsby-plugin-sharp-compatible API in JavaScript.
//!
//! Work runs on a thread pool of its own (`GOATLY_IMAGE_THREADS`), not on libuv's: its four
//! threads also do Node's file system work, which long image jobs would hold up. The promise is
//! settled from the pool's thread.
//!
//! The pool has four threads per CPU: a thread mostly waits while its output's pipeline runs on
//! libvips' threads (one worker that decodes and resizes, and one that encodes, which take turns),
//! so with one per CPU, the CPUs were idle about 30% of the time.

mod pipeline;
mod vips;

use napi::bindgen_prelude::*;
use napi::Env;
use napi_derive::napi;
use pipeline::{Duotone, Fit, Format, Position};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::OnceLock;

static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();

fn threads() -> usize {
  std::env::var("GOATLY_IMAGE_THREADS")
    .ok()
    .and_then(|v| v.parse::<usize>().ok())
    .filter(|n| *n > 0)
    .unwrap_or_else(|| 4 * std::thread::available_parallelism().map_or(1, |n| n.get()))
}

fn pool() -> &'static rayon::ThreadPool {
  POOL.get_or_init(|| {
    rayon::ThreadPoolBuilder::new()
      .num_threads(threads())
      .thread_name(|i| format!("goatly-image-{i}"))
      .build()
      .expect("could not start the image threads")
  })
}

/// Runs `work` on the pool and settles the returned promise with its result
fn spawn<T, F>(env: &Env, work: F) -> Result<Object<'_>>
where
  T: ToNapiValue + Send + 'static,
  F: FnOnce() -> std::result::Result<T, String> + Send + 'static,
{
  vips::init().map_err(Error::from_reason)?;
  let (deferred, promise) = env.create_deferred()?;
  pool().spawn(move || {
    let result = catch_unwind(AssertUnwindSafe(work)).unwrap_or_else(|panic| {
      let message = panic
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| panic.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".into());
      Err(format!("@goatly/image: the image thread panicked: {message}"))
    });
    match result {
      Ok(value) => deferred.resolve(move |_| Ok(value)),
      Err(message) => deferred.reject(Error::from_reason(message)),
    }
  });
  Ok(promise)
}

#[napi(object)]
pub struct JsDuotone {
  /// [r, g, b]
  pub highlight: Vec<u32>,
  pub shadow: Vec<u32>,
  pub opacity: Option<f64>,
}

/// One output of an image (see Operation in src/node/native.ts)
#[napi(object)]
pub struct JsOperation {
  pub output_path: Option<String>,
  pub width: Option<u32>,
  pub height: Option<u32>,
  pub fit: Option<String>,
  pub position: Option<String>,
  /// [r, g, b, alpha 0–1]
  pub background: Option<Vec<f64>>,
  pub format: String,
  pub quality: Option<u32>,
  pub jpeg_progressive: Option<bool>,
  pub png_compression_level: Option<u32>,
  pub png_palette: Option<bool>,
  pub avif_lossless: Option<bool>,
  pub avif_effort: Option<u32>,
  pub grayscale: Option<bool>,
  pub rotate: Option<f64>,
  pub trim: Option<f64>,
  pub duotone: Option<JsDuotone>,
}

#[napi(object)]
pub struct JsOptions {
  pub fail_on: Option<String>,
  pub strip_metadata: Option<bool>,
  pub mozjpeg: Option<bool>,
}

#[napi(object)]
pub struct JsOutput {
  pub width: u32,
  pub height: u32,
  pub format: String,
  pub size: f64,
  pub data: Option<Buffer>,
}

#[napi(object)]
pub struct JsMetadata {
  pub width: u32,
  pub height: u32,
  pub format: String,
  pub orientation: u32,
  pub has_alpha: bool,
  pub density: Option<f64>,
  pub pages: u32,
  /// #rrggbb, when asked for
  pub dominant_color: Option<String>,
  /// whether every pixel is opaque (no alpha channel, or all of it at its maximum), when asked for
  pub opaque: Option<bool>,
}

#[napi(object)]
pub struct JsMetadataOptions {
  pub fail_on: Option<String>,
  /// also the dominant colour (like sharp's `stats().dominant`): decodes the image
  pub dominant_color: Option<bool>,
  /// also whether every pixel is opaque (like sharp's `stats().isOpaque`): decodes the image
  pub opaque: Option<bool>,
}

fn parse_fail_on(value: Option<String>) -> String {
  match value.as_deref() {
    Some("none" | "truncated" | "error" | "warning") => value.unwrap(),
    _ => "warning".into(),
  }
}

fn parse_fit(value: Option<&str>) -> std::result::Result<Fit, String> {
  Ok(match value.unwrap_or("cover") {
    "cover" => Fit::Cover,
    "contain" => Fit::Contain,
    "fill" => Fit::Fill,
    "inside" => Fit::Inside,
    "outside" => Fit::Outside,
    other => return Err(format!("Unknown fit \"{other}\"")),
  })
}

fn parse_position(value: Option<&str>) -> std::result::Result<Position, String> {
  use libvips::ops::CompassDirection::*;
  Ok(match value.unwrap_or("attention") {
    "centre" | "center" => Position::Compass(Centre),
    "north" | "top" => Position::Compass(North),
    "northeast" | "right top" | "top right" => Position::Compass(NorthEast),
    "east" | "right" => Position::Compass(East),
    "southeast" | "right bottom" | "bottom right" => Position::Compass(SouthEast),
    "south" | "bottom" => Position::Compass(South),
    "southwest" | "left bottom" | "bottom left" => Position::Compass(SouthWest),
    "west" | "left" => Position::Compass(West),
    "northwest" | "left top" | "top left" => Position::Compass(NorthWest),
    "entropy" => Position::Entropy,
    "attention" => Position::Attention,
    other => return Err(format!("Unknown position \"{other}\"")),
  })
}

fn rgb(values: &[u32]) -> std::result::Result<[u8; 3], String> {
  match values {
    [r, g, b] => Ok([(*r).min(255) as u8, (*g).min(255) as u8, (*b).min(255) as u8]),
    _ => Err("A duotone colour has to be [r, g, b]".into()),
  }
}

fn to_operation(op: JsOperation) -> std::result::Result<pipeline::Operation, String> {
  let background = match op.background.as_deref() {
    Some([r, g, b, a]) => [*r, *g, *b, *a],
    Some([r, g, b]) => [*r, *g, *b, 1.0],
    Some(_) => return Err("background has to be [r, g, b, alpha]".into()),
    None => [0.0, 0.0, 0.0, 1.0],
  };
  let duotone = match op.duotone {
    Some(d) => Some(Duotone {
      highlight: rgb(&d.highlight)?,
      shadow: rgb(&d.shadow)?,
      opacity: d.opacity,
    }),
    None => None,
  };
  Ok(pipeline::Operation {
    output_path: op.output_path,
    width: op.width.filter(|w| *w > 0),
    height: op.height.filter(|h| *h > 0),
    fit: parse_fit(op.fit.as_deref())?,
    position: parse_position(op.position.as_deref())?,
    background,
    format: Format::parse(&op.format)?,
    quality: op.quality,
    jpeg_progressive: op.jpeg_progressive.unwrap_or(true),
    png_compression_level: op.png_compression_level.unwrap_or(9),
    png_palette: op.png_palette.unwrap_or(false),
    avif_lossless: op.avif_lossless.unwrap_or(false),
    avif_effort: op.avif_effort,
    grayscale: op.grayscale.unwrap_or(false),
    rotate: op.rotate.unwrap_or(0.0),
    trim: op.trim.unwrap_or(0.0),
    duotone,
  })
}

/// Processes an image file into the outputs `operations` describe: written to their
/// `outputPath`, or returned as `data` when they have none
#[napi(ts_return_type = "Promise<JsOutput[]>")]
pub fn process_image(
  env: &Env,
  input: String,
  operations: Vec<JsOperation>,
  options: Option<JsOptions>,
) -> Result<Object<'_>> {
  let options_ = pipeline::Options {
    fail_on: parse_fail_on(options.as_ref().and_then(|o| o.fail_on.clone())),
    strip_metadata: options.as_ref().and_then(|o| o.strip_metadata).unwrap_or(true),
    mozjpeg: options.as_ref().and_then(|o| o.mozjpeg).unwrap_or(false),
  };
  let operations = operations
    .into_iter()
    .map(to_operation)
    .collect::<std::result::Result<Vec<_>, _>>()
    .map_err(Error::from_reason)?;
  spawn(env, move || {
    let outputs = pipeline::process(&input, &operations, &options_)?;
    Ok(
      outputs
        .into_iter()
        .map(|o| JsOutput {
          width: o.width,
          height: o.height,
          format: o.format.name().to_owned(),
          size: o.size as f64,
          data: o.data.map(Buffer::from),
        })
        .collect::<Vec<_>>(),
    )
  })
}

/// The dimensions (upright), format and other header fields of an image file, and its dominant
/// colour when asked for
#[napi(ts_return_type = "Promise<JsMetadata>")]
pub fn metadata(
  env: &Env,
  input: String,
  options: Option<JsMetadataOptions>,
) -> Result<Object<'_>> {
  let fail_on = parse_fail_on(options.as_ref().and_then(|o| o.fail_on.clone()));
  let with_dominant_color = options.as_ref().and_then(|o| o.dominant_color).unwrap_or(false);
  let with_opaque = options.as_ref().and_then(|o| o.opaque).unwrap_or(false);
  spawn(env, move || {
    let m = pipeline::metadata(&input, &fail_on, with_dominant_color, with_opaque)?;
    Ok(JsMetadata {
      width: m.width,
      height: m.height,
      format: m.format,
      orientation: m.orientation,
      has_alpha: m.has_alpha,
      density: m.density,
      pages: m.pages,
      dominant_color: m.dominant_color.map(|[r, g, b]| format!("#{r:02x}{g:02x}{b:02x}")),
      opaque: m.opaque,
    })
  })
}

#[napi(object)]
pub struct JsInfo {
  /// the version of the libvips the addon runs with
  pub vips: String,
  /// the output formats it can write
  pub formats: Vec<String>,
  pub threads: u32,
  /// the size in bytes from which glibc's malloc maps a block of its own, as the addon set it
  /// (0: it didn't; see `set_mmap_threshold` in vips.rs)
  pub mmap_threshold: u32,
}

/// The libvips version and what it can write
#[napi]
pub fn info() -> Result<JsInfo> {
  vips::init().map_err(Error::from_reason)?;
  Ok(JsInfo {
    vips: vips::version(),
    formats: pipeline::writable_formats().into_iter().map(String::from).collect(),
    threads: threads() as u32,
    mmap_threshold: vips::mmap_threshold(),
  })
}
