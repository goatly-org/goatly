//! What gatsby-plugin-sharp does with sharp, with libvips: load an image once, then resize, crop,
//! transform and encode it for each requested output.

use crate::vips::{has_profile, one_thread, take_error, thumbnail_image, to_srgb8, trim_box, Ctx, Shared, VResult};
use libvips::ops::{self, CompassDirection, Extend, Interesting, Interpretation, Size};
use libvips::{VipsImage, VipsInterpolate};
use rayon::prelude::*;
use std::path::Path;

/// How an image fills the box of `width` × `height` when both are given (sharp's `fit`)
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Fit {
  /// covers the box, cropped to it at `position`
  Cover,
  /// fits into the box, which the background fills around it
  Contain,
  /// stretched to the box
  Fill,
  /// fits into the box (as large as possible, not larger)
  Inside,
  /// covers the box (as small as possible, not smaller)
  Outside,
}

/// Where a crop or a letterboxed image sits (sharp's `position`: a gravity or a strategy)
#[derive(Clone, Copy, Debug)]
pub enum Position {
  Compass(CompassDirection),
  Entropy,
  Attention,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Format {
  Jpeg,
  Png,
  Webp,
  Avif,
  Tiff,
  Gif,
}

impl Format {
  pub fn parse(name: &str) -> VResult<Format> {
    Ok(match name.to_ascii_lowercase().as_str() {
      "jpg" | "jpeg" => Format::Jpeg,
      "png" => Format::Png,
      "webp" => Format::Webp,
      "avif" => Format::Avif,
      "tif" | "tiff" => Format::Tiff,
      "gif" => Format::Gif,
      other => return Err(format!("Unsupported output format \"{other}\"")),
    })
  }
  /// as in a data: URL (`image/<name>`) and sharp's `info.format`
  pub fn name(self) -> &'static str {
    match self {
      Format::Jpeg => "jpeg",
      Format::Png => "png",
      Format::Webp => "webp",
      Format::Avif => "avif",
      Format::Tiff => "tiff",
      Format::Gif => "gif",
    }
  }
}

#[derive(Clone, Debug)]
pub struct Duotone {
  pub highlight: [u8; 3],
  pub shadow: [u8; 3],
  /// 0–100: how much of the duotone image covers the original (all of it when unset)
  pub opacity: Option<f64>,
}

/// One output of an image
#[derive(Clone, Debug)]
pub struct Operation {
  pub output_path: Option<String>,
  pub width: Option<u32>,
  pub height: Option<u32>,
  pub fit: Fit,
  pub position: Position,
  /// r, g, b (0–255) and alpha (0–1): around a contained image and in the corners of a rotation
  pub background: [f64; 4],
  pub format: Format,
  pub quality: Option<u32>,
  pub jpeg_progressive: bool,
  pub png_compression_level: u32,
  pub png_palette: bool,
  pub avif_lossless: bool,
  pub avif_effort: Option<u32>,
  pub grayscale: bool,
  pub rotate: f64,
  pub trim: f64,
  pub duotone: Option<Duotone>,
}

#[derive(Clone, Debug)]
pub struct Options {
  /// libvips' `fail_on` for loading: none, truncated, error or warning
  pub fail_on: String,
  pub strip_metadata: bool,
  /// mozjpeg's settings (only with a libvips built with mozjpeg)
  pub mozjpeg: bool,
}

pub struct Output {
  pub width: u32,
  pub height: u32,
  pub format: Format,
  pub size: u64,
  /// the encoded image, when the operation has no output path
  pub data: Option<Vec<u8>>,
}

/// The encoded file and the image it was decoded into. libvips reads the buffer while the image
/// is used (the buffer isn't copied), so they stay together.
pub struct Loaded {
  pub image: VipsImage,
  _bytes: Vec<u8>,
}

pub fn load(path: &str, fail_on: &str) -> VResult<Loaded> {
  let bytes = std::fs::read(path).map_err(|e| format!("Could not read {path}: {e}"))?;
  let image = VipsImage::new_from_buffer(&bytes, &format!("fail-on={fail_on}"))
    .ctx(&format!("Could not load {path}"))?;
  Ok(Loaded { image: one_thread(image), _bytes: bytes })
}

impl Loaded {
  /// The width and height of the upright image (swapped for EXIF orientations 5–8)
  fn upright_size(&self) -> (f64, f64) {
    let (width, height) = (self.image.get_width() as f64, self.image.get_height() as f64);
    if self.image.get_orientation() >= 5 {
      (height, width)
    } else {
      (width, height)
    }
  }

  /// The image decoded `shrink` (2, 4 or 8) times smaller by libjpeg's shrink-on-load, which
  /// skips most of the decoding work, when it is a JPEG
  fn shrunk(self, path: &str, fail_on: &str, shrink: i32) -> VResult<Loaded> {
    if shrink <= 1 || loader_format(&self.image) != "jpeg" {
      return Ok(self);
    }
    let Loaded { image, _bytes } = self;
    drop(image);
    let image = VipsImage::new_from_buffer(&_bytes, &format!("fail-on={fail_on},shrink={shrink}"))
      .ctx(&format!("Could not load {path}"))?;
    Ok(Loaded { image: one_thread(image), _bytes })
  }

  /// The image decoded into memory, `shrink` times smaller when it is a JPEG (see `shrunk`). It is
  /// read from the top down (`access=sequential`), so the decoding runs in the pipeline that
  /// copies it to memory, on one libvips worker (see `one_thread`): with random access, libvips'
  /// loader would decode it into an image of its own first, on as many workers as libvips has
  /// threads (one per CPU), which only take turns for the decoder.
  fn decoded(self, path: &str, fail_on: &str, shrink: i32) -> VResult<VipsImage> {
    let shrink = if shrink > 1 && loader_format(&self.image) == "jpeg" { shrink } else { 1 };
    let Loaded { image, _bytes } = self;
    drop(image);
    let shrink = if shrink > 1 { format!(",shrink={shrink}") } else { String::new() };
    let image =
      VipsImage::new_from_buffer(&_bytes, &format!("fail-on={fail_on},access=sequential{shrink}"))
        .ctx(&format!("Could not load {path}"))?;
    VipsImage::image_copy_memory(one_thread(image)).ctx(&format!("Could not decode {path}"))
  }
}

/// libjpeg's shrink-on-load for an image to be shrunk by `shrink`, as sharp chooses it (with its
/// default `fastShrinkOnLoad`): 8, 4 or 2, the largest that is not more than `shrink`, but half of
/// it when `shrink` is less than one more (libjpeg rounds the size), else 1
fn jpeg_shrink(shrink: f64) -> i32 {
  let mut factor = [8, 4, 2].into_iter().find(|&f| shrink >= f as f64).unwrap_or(1);
  if factor > 1 && shrink as i32 == factor {
    factor /= 2;
  }
  factor
}

/// The shrink-on-load for `operations` on an upright image of `width` × `height`: that of the
/// largest output, as they are all made from the same decoded image. An output that needs all
/// of the image (one without a size, a trim or a rotation) keeps it at 1.
fn shrink_for(width: f64, height: f64, operations: &[Operation]) -> i32 {
  let mut shrink = f64::INFINITY;
  for operation in operations {
    if operation.trim > 0.0 || operation.rotate.rem_euclid(360.0) != 0.0 {
      return 1;
    }
    let Some((w, h)) = target_size(width, height, operation) else {
      return 1;
    };
    shrink = shrink.min((width / w as f64).min(height / h as f64));
  }
  jpeg_shrink(shrink)
}

/// The image upright (EXIF orientation), the starting point of every operation
fn upright(loaded: &Loaded) -> VResult<VipsImage> {
  ops::autorot(&loaded.image).ctx("autorot")
}

pub fn process(path: &str, operations: &[Operation], options: &Options) -> VResult<Vec<Output>> {
  let loaded = load(path, &options.fail_on)?;
  let (width, height) = loaded.upright_size();
  let shrink = shrink_for(width, height, operations);
  // decoded once for all of them
  let decoded = loaded.decoded(path, &options.fail_on, shrink)?;
  let rotated = decoded.get_orientation() > 1;
  let image = ops::autorot(&decoded).ctx("autorot")?;
  // the sizes of the outputs are those for the image as it is, not as it was decoded
  let size = if shrink > 1 { Some((width, height)) } else { None };
  if operations.len() == 1 {
    return Ok(vec![run(&image, &operations[0], options, size)
      .map_err(|e| format!("Processing {path} failed: {e}"))?]);
  }
  // (turned upright once for all of them too)
  let image = if rotated {
    VipsImage::image_copy_memory(image).ctx(&format!("Could not decode {path}"))?
  } else {
    image
  };
  let image = Shared(image);
  operations
    .par_iter()
    .map(|operation| run(image.get(), operation, options, size))
    .collect::<VResult<Vec<_>>>()
    .map_err(|e| format!("Processing {path} failed: {e}"))
}

fn run(
  source: &VipsImage,
  operation: &Operation,
  options: &Options,
  size: Option<(f64, f64)>,
) -> VResult<Output> {
  let image = transform(source, operation, size)?;
  let width = image.get_width() as u32;
  let height = image.get_height() as u32;
  let data = encode(&image, operation, options)?;
  let size = data.len() as u64;
  let data = match &operation.output_path {
    Some(output) => {
      write_file(Path::new(output), &data)?;
      None
    }
    None => Some(data),
  };
  Ok(Output {
    width,
    height,
    format: operation.format,
    size,
    data,
  })
}

/// Everything but the encoding, in sharp's order: trim, rotate, resize (and crop or letterbox),
/// greyscale, then duotone (gatsby-plugin-sharp's, on the result). `size`: the size of the image
/// that the output's size is computed from, when `source` was decoded smaller (shrink-on-load).
pub fn transform(
  source: &VipsImage,
  operation: &Operation,
  size: Option<(f64, f64)>,
) -> VResult<VipsImage> {
  let mut image = ops::copy(source).ctx("copy")?;
  if operation.trim > 0.0 {
    if let Some((left, top, width, height)) = trim_box(&image, operation.trim)? {
      image = ops::extract_area(&image, left, top, width, height).ctx("extract_area")?;
    }
  }
  image = rotate(image, operation.rotate, &operation.background)?;
  image = resize(image, operation, size)?;
  if operation.grayscale {
    image = ops::colourspace(&image, Interpretation::BW).ctx("colourspace")?;
  }
  if let Some(duotone) = &operation.duotone {
    image = apply_duotone(&image, duotone)?;
  }
  Ok(image)
}

fn rotate(image: VipsImage, degrees: f64, background: &[f64; 4]) -> VResult<VipsImage> {
  let degrees = degrees.rem_euclid(360.0);
  if degrees == 0.0 {
    return Ok(image);
  }
  let right_angle = match degrees as u32 {
    90 if degrees == 90.0 => Some(ops::Angle::D90),
    180 if degrees == 180.0 => Some(ops::Angle::D180),
    270 if degrees == 270.0 => Some(ops::Angle::D270),
    _ => None,
  };
  if let Some(angle) = right_angle {
    return ops::rot(&image, angle).ctx("rot");
  }
  let image = to_srgb8(image)?;
  let background = background_for(&image, background);
  // (built by hand: RotateOptions::default() holds a static interpolator that its Drop unrefs)
  let options = ops::RotateOptions {
    interpolate: VipsInterpolate::new_from_name("bicubic").ctx("interpolator")?,
    background,
    odx: 0.0,
    ody: 0.0,
    idx: 0.0,
    idy: 0.0,
  };
  ops::rotate_with_opts(&image, degrees, &options).ctx("rotate")
}

fn round_dimension(value: f64) -> i32 {
  (value.round() as i32).max(1)
}

/// The dimensions of the image in the box, and whether it is to be cropped (cover) or letterboxed
/// (contain) to the box afterwards
fn target_size(width: f64, height: f64, operation: &Operation) -> Option<(i32, i32)> {
  let (w, h) = match (operation.width, operation.height) {
    (None, None) => return None,
    (Some(w), None) => {
      return Some((w as i32, round_dimension(w as f64 * height / width)));
    }
    (None, Some(h)) => {
      return Some((round_dimension(h as f64 * width / height), h as i32));
    }
    (Some(w), Some(h)) => (w as f64, h as f64),
  };
  let scale = match operation.fit {
    Fit::Fill => return Some((w as i32, h as i32)),
    Fit::Inside | Fit::Contain => (w / width).min(h / height),
    Fit::Outside | Fit::Cover => (w / width).max(h / height),
  };
  let mut size = (round_dimension(width * scale), round_dimension(height * scale));
  if operation.fit == Fit::Cover {
    // never smaller than the box it is cropped to
    size = (size.0.max(w as i32), size.1.max(h as i32));
  } else if operation.fit == Fit::Contain {
    size = (size.0.min(w as i32), size.1.min(h as i32));
  }
  Some(size)
}

/// `thumbnail_image` to exactly `width` × `height`: it premultiplies alpha and converts images
/// with an embedded profile to sRGB, like sharp
fn scale(image: &VipsImage, width: i32, height: i32, crop: Interesting) -> VResult<VipsImage> {
  let size = if matches!(crop, Interesting::None) { Size::Force } else { Size::Both };
  let resized = thumbnail_image(image, width, height, size, crop, has_profile(image))?;
  to_srgb8(resized)
}

fn resize(image: VipsImage, operation: &Operation, size: Option<(f64, f64)>) -> VResult<VipsImage> {
  let (width, height) =
    size.unwrap_or((image.get_width() as f64, image.get_height() as f64));
  let Some((w, h)) = target_size(width, height, operation) else {
    return to_srgb8(image);
  };
  let both = operation.width.is_some() && operation.height.is_some();
  if !both {
    return scale(&image, w, h, Interesting::None);
  }
  let (box_w, box_h) = (operation.width.unwrap() as i32, operation.height.unwrap() as i32);
  match operation.fit {
    Fit::Fill | Fit::Inside | Fit::Outside => scale(&image, w, h, Interesting::None),
    Fit::Cover => match operation.position {
      // libvips crops to the box itself, at what it finds interesting
      Position::Entropy => scale(&image, box_w, box_h, Interesting::Entropy),
      Position::Attention => scale(&image, box_w, box_h, Interesting::Attention),
      Position::Compass(direction) => {
        let resized = scale(&image, w, h, Interesting::None)?;
        if (w, h) == (box_w, box_h) {
          return Ok(resized);
        }
        let (left, top) = gravity_offset(direction, w - box_w, h - box_h);
        ops::extract_area(&resized, left, top, box_w, box_h).ctx("extract_area")
      }
    },
    Fit::Contain => {
      let mut resized = scale(&image, w, h, Interesting::None)?;
      if (w, h) == (box_w, box_h) {
        return Ok(resized);
      }
      // a translucent background needs an alpha channel
      if operation.background[3] < 1.0 && !resized.image_hasalpha() {
        resized = ops::bandjoin_const(&resized, &mut [255.0]).ctx("bandjoin_const")?;
      }
      let direction = match operation.position {
        Position::Compass(direction) => direction,
        _ => CompassDirection::Centre,
      };
      let options = ops::GravityOptions {
        extend: Extend::Background,
        background: background_for(&resized, &operation.background),
      };
      ops::gravity_with_opts(&resized, direction, box_w, box_h, &options).ctx("gravity")
    }
  }
}

/// Where the box starts in an image that is `extra_w` and `extra_h` larger
fn gravity_offset(direction: CompassDirection, extra_w: i32, extra_h: i32) -> (i32, i32) {
  use CompassDirection::*;
  let x = match direction {
    West | NorthWest | SouthWest => 0,
    East | NorthEast | SouthEast => extra_w,
    _ => extra_w / 2,
  };
  let y = match direction {
    North | NorthEast | NorthWest => 0,
    South | SouthEast | SouthWest => extra_h,
    _ => extra_h / 2,
  };
  (x.max(0), y.max(0))
}

/// The background colour as the image's bands (8-bit grey or sRGB, with or without alpha)
fn background_for(image: &VipsImage, rgba: &[f64; 4]) -> Vec<f64> {
  let [r, g, b, a] = *rgba;
  let alpha = (a.clamp(0.0, 1.0) * 255.0).round();
  let grey = (0.2126 * r + 0.7152 * g + 0.0722 * b).round();
  match image.get_bands() {
    1 => vec![grey],
    2 => vec![grey, alpha],
    3 => vec![r, g, b],
    _ => vec![r, g, b, alpha],
  }
}

/// gatsby-plugin-sharp's duotone: each pixel's relative luminance picks its colour on the
/// gradient from `shadow` to `highlight`; with `opacity`, the result covers the image that much
fn apply_duotone(image: &VipsImage, duotone: &Duotone) -> VResult<VipsImage> {
  let image = to_srgb8(ops::copy(image).ctx("copy")?)?;
  let image = if image.get_bands() < 3 {
    ops::colourspace(&image, Interpretation::Srgb).ctx("colourspace")?
  } else {
    image
  };
  let alpha = if image.get_bands() > 3 {
    Some(ops::extract_band(&image, 3).ctx("extract_band")?)
  } else {
    None
  };
  let rgb = ops::extract_band_with_opts(&image, 0, &ops::ExtractBandOptions { n: 3 })
    .ctx("extract_band")?;
  let weights = VipsImage::image_new_matrix_from_array(3, 1, &[0.2126, 0.7152, 0.0722])
    .ctx("matrix")?;
  let luminance = ops::recomb(&rgb, &weights).ctx("recomb")?;
  let luminance = ops::cast(
    &ops::round(&luminance, ops::OperationRound::Rint).ctx("round")?,
    ops::BandFormat::Uchar,
  )
  .ctx("cast")?;
  let mut gradient = Vec::with_capacity(256 * 3);
  for i in 0..256 {
    let ratio = i as f64 / 255.0;
    for c in 0..3 {
      let value = duotone.highlight[c] as f64 * ratio + duotone.shadow[c] as f64 * (1.0 - ratio);
      gradient.push(value.round() as u8);
    }
  }
  let lut = VipsImage::new_from_memory_copy(&gradient, 256, 1, 3, ops::BandFormat::Uchar)
    .ctx("lookup table")?;
  let toned = ops::maplut(&luminance, &lut).ctx("maplut")?;
  // as gatsby-plugin-sharp composites it with opacity: an alpha of round(opacity% of 255). The
  // original's part comes first: the result takes its header (sRGB) from the first image.
  let a = match duotone.opacity.filter(|o| *o > 0.0 && *o < 100.0) {
    Some(opacity) => (opacity / 100.0 * 255.0).round() / 255.0,
    None => 1.0,
  };
  let under = ops::linear(&rgb, &mut [1.0 - a], &mut [0.0]).ctx("linear")?;
  let over = ops::linear(&toned, &mut [a], &mut [0.0]).ctx("linear")?;
  let mixed = ops::add(&under, &over).ctx("add")?;
  let toned = ops::cast(
    &ops::round(&mixed, ops::OperationRound::Rint).ctx("round")?,
    ops::BandFormat::Uchar,
  )
  .ctx("cast")?;
  match alpha {
    Some(alpha) => ops::bandjoin(&mut [toned, alpha]).ctx("bandjoin"),
    None => Ok(toned),
  }
}

/// The saver's options, as the suffix that names the format (`.jpg[Q=50,...]`): only the options
/// given reach libvips
fn save_suffix(operation: &Operation, options: &Options) -> String {
  let strip = if options.strip_metadata { "true" } else { "false" };
  let quality = operation.quality.map(|q| q.clamp(1, 100));
  let mut args: Vec<String> = vec![format!("strip={strip}")];
  let ext = match operation.format {
    Format::Jpeg => {
      if let Some(q) = quality {
        args.push(format!("Q={q}"));
      }
      args.push("optimize-coding=true".into());
      if operation.jpeg_progressive {
        args.push("interlace=true".into());
      }
      if options.mozjpeg {
        args.extend(
          [
            "trellis-quant=true",
            "overshoot-deringing=true",
            "optimize-scans=true",
            "quant-table=3",
          ]
          .map(String::from),
        );
      }
      ".jpg"
    }
    Format::Png => {
      args.push(format!("compression={}", operation.png_compression_level.min(9)));
      // sharp's adaptiveFiltering: false
      args.push("filter=none".into());
      if operation.png_palette {
        args.push("palette=true".into());
        if let Some(q) = quality {
          args.push(format!("Q={q}"));
        }
      }
      ".png"
    }
    Format::Webp => {
      if let Some(q) = quality {
        args.push(format!("Q={q}"));
      }
      ".webp"
    }
    Format::Avif => {
      if let Some(q) = quality {
        args.push(format!("Q={q}"));
      }
      args.push("compression=av1".into());
      if operation.avif_lossless {
        args.push("lossless=true".into());
      }
      args.push(format!("effort={}", operation.avif_effort.unwrap_or(4).min(9)));
      // sharp's default chromaSubsampling: "4:4:4"
      args.push("subsample-mode=off".into());
      ".avif"
    }
    Format::Tiff => {
      if let Some(q) = quality {
        args.push(format!("Q={q}"));
      }
      ".tif"
    }
    Format::Gif => ".gif",
  };
  format!("{ext}[{}]", args.join(","))
}

pub fn encode(image: &VipsImage, operation: &Operation, options: &Options) -> VResult<Vec<u8>> {
  let suffix = save_suffix(operation, options);
  image
    .image_write_to_buffer(&suffix)
    .ctx(&format!("Could not encode {}", operation.format.name()))
}

/// Written next to the file and then renamed over it, so that no one (e.g. the develop server)
/// reads half of it
fn write_file(path: &Path, data: &[u8]) -> VResult<()> {
  if let Some(dir) = path.parent() {
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
  }
  let file_name = path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default();
  let temp = path.with_file_name(format!(
    ".{file_name}.{}-{:?}.tmp",
    std::process::id(),
    std::thread::current().id()
  ));
  let written = std::fs::write(&temp, data).and_then(|_| std::fs::rename(&temp, path));
  if written.is_err() {
    let _ = std::fs::remove_file(&temp);
    // (e.g. Windows, where a file another handle has open can't be replaced by a rename)
    std::fs::write(path, data).map_err(|e| format!("Could not write {}: {e}", path.display()))?;
  }
  Ok(())
}

pub struct Metadata {
  pub width: u32,
  pub height: u32,
  pub format: String,
  pub orientation: u32,
  pub has_alpha: bool,
  pub density: Option<f64>,
  pub pages: u32,
  /// when asked for (see `dominant_color`)
  pub dominant_color: Option<[u8; 3]>,
  /// when asked for (see `is_opaque`)
  pub opaque: Option<bool>,
}

/// The format of an image from the loader libvips picked ("jpegload_buffer" → "jpeg")
fn loader_format(image: &VipsImage) -> String {
  let loader = image.get_as_string("vips-loader").unwrap_or_else(|_| {
    take_error();
    String::new()
  });
  let name = loader.split("load").next().unwrap_or_default();
  match name {
    "heif" => {
      let compression = image.get_as_string("heif-compression").unwrap_or_else(|_| {
        take_error();
        String::new()
      });
      if compression == "av1" { "avif" } else { "heif" }.to_owned()
    }
    "" => "unknown".to_owned(),
    other => other.to_owned(),
  }
}

/// Header fields only (libvips reads the pixels when an operation needs them), and the dominant
/// colour when asked for. Width and height are those of the upright image: swapped for EXIF
/// orientations 5–8.
pub fn metadata(
  path: &str,
  fail_on: &str,
  with_dominant_color: bool,
  with_opaque: bool,
) -> VResult<Metadata> {
  let loaded = load(path, fail_on)?;
  let image = &loaded.image;
  let orientation = image.get_orientation().clamp(1, 8) as u32;
  let (mut width, mut height) = (image.get_width() as u32, image.get_height() as u32);
  let pages = image.get_n_pages().max(1) as u32;
  let page_height = image.get_page_height();
  if pages > 1 && page_height > 0 {
    height = page_height as u32;
  }
  if orientation >= 5 {
    std::mem::swap(&mut width, &mut height);
  }
  let xres = image.get_xres();
  let format = loader_format(image);
  let has_alpha = image.image_hasalpha();
  let opaque = if with_opaque { Some(!has_alpha || is_opaque(image)?) } else { None };
  Ok(Metadata {
    width,
    height,
    format,
    orientation,
    has_alpha,
    // pixels per mm → dpi (libvips' default of 1 pixel/mm means none was stored)
    density: if xres > 0.0 && (xres - 1.0).abs() > f64::EPSILON {
      Some((xres * 25.4).round())
    } else {
      None
    },
    pages,
    dominant_color: if with_dominant_color {
      Some(dominant_color(loaded, path, fail_on)?)
    } else {
      None
    },
    opaque,
  })
}

/// sharp's `stats().isOpaque` of an image with an alpha channel: every pixel's alpha is the
/// largest value of the image's interpretation (decodes the image)
fn is_opaque(image: &VipsImage) -> VResult<bool> {
  let alpha = ops::extract_band(image, image.get_bands() - 1).ctx("extract_band")?;
  let min = ops::min(&alpha).ctx("min")?;
  let max_alpha = match image.get_interpretation() {
    Ok(Interpretation::Rgb16 | Interpretation::Grey16) => 65535.0,
    Ok(Interpretation::Scrgb) => 1.0,
    _ => 255.0,
  };
  Ok(min >= max_alpha)
}

/// sharp's `stats().dominant` of the image made to fit 200 × 200 (gatsby-plugin-sharp's way): the
/// fullest bin of a 16 × 16 × 16 histogram of its sRGB pixels, at the bin's middle
fn dominant_color(loaded: Loaded, path: &str, fail_on: &str) -> VResult<[u8; 3]> {
  let (width, height) = loaded.upright_size();
  let loaded = loaded.shrunk(path, fail_on, jpeg_shrink((width / 200.0).max(height / 200.0)))?;
  let image = upright(&loaded)?;
  let srgb = has_profile(&image);
  let small =
    to_srgb8(thumbnail_image(&image, 200, 200, Size::Down, Interesting::None, srgb)?)?;
  let small = if small.get_bands() < 3 {
    ops::colourspace(&small, Interpretation::Srgb).ctx("colourspace")?
  } else {
    small
  };
  let bands = small.get_bands() as usize;
  let pixels = small.image_write_to_memory();
  let mut histogram = vec![0u32; 4096];
  for p in pixels.chunks_exact(bands) {
    let bin = ((p[0] as usize >> 4) << 8) | ((p[1] as usize >> 4) << 4) | (p[2] as usize >> 4);
    histogram[bin] += 1;
  }
  let (bin, _) = histogram
    .iter()
    .enumerate()
    .fold((0, 0), |best, (i, &n)| if n > best.1 { (i, n) } else { best });
  Ok([
    ((bin >> 8) as u8) * 16 + 8,
    (((bin >> 4) & 15) as u8) * 16 + 8,
    ((bin & 15) as u8) * 16 + 8,
  ])
}

/// The output formats this libvips can write, each tried on a small image (AVIF needs libheif
/// with an AV1 encoder, which isn't always installed)
pub fn writable_formats() -> Vec<&'static str> {
  let probe = match VipsImage::new_from_memory_copy(&[128u8; 16 * 16 * 3], 16, 16, 3, ops::BandFormat::Uchar) {
    Ok(image) => image,
    Err(_) => {
      take_error();
      return vec![];
    }
  };
  [".jpg", ".png", ".webp", ".avif", ".tif", ".gif"]
    .iter()
    .zip(["jpg", "png", "webp", "avif", "tiff", "gif"])
    .filter(|(suffix, _)| {
      let ok = probe.image_write_to_buffer(suffix).is_ok();
      if !ok {
        take_error();
      }
      ok
    })
    .map(|(_, name)| name)
    .collect()
}

