use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// Where the addon (in @goatly/image/native/) looks for the libvips of sharp's package, in this
/// order: the first directory that has the library wins.
/// - next to @goatly/image, in the same node_modules (npm, Yarn and Bun hoist it there; pnpm, Bun's
///   and npm's isolated installs and Deno link it there in their stores)
/// - in @goatly/image's own node_modules (npm, when another version is hoisted; this repository)
/// - one node_modules up, where npm hoists it when @goatly/image is nested: in a package's
///   node_modules (another version of @goatly/image at the top), unscoped or scoped
/// - the node_modules of the directory one or two levels up, where npm workspaces hoist it when
///   @goatly/image is in a workspace's own node_modules (another version at the root)
const SEARCH: [&str; 6] = [
  "../../..",
  "../node_modules",
  "../../../../..",
  "../../../../../..",
  "../../../../../node_modules",
  "../../../../../../node_modules",
];

fn main() {
  napi_build::setup();
  println!("cargo::rustc-check-cfg=cfg(libvips_dll)");
  println!("cargo:rerun-if-env-changed=GOATLY_IMAGE_SHARP_LIBVIPS");
  let windows = env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows");
  match env::var_os("GOATLY_IMAGE_SHARP_LIBVIPS") {
    Some(dir) if windows => link_sharp_libvips_dll(Path::new(&dir)),
    Some(dir) => link_sharp_libvips(Path::new(&dir)),
    None => link_system_libvips(),
  }
}

/// the system's libvips: the libvips crate links `vips`, `glib-2.0` and `gobject-2.0` by name, and
/// pkg-config adds the directories they are in (e.g. Homebrew's /opt/homebrew/lib), when it knows
/// libvips. Without pkg-config (e.g. on Windows) LIB / RUSTFLAGS="-L ..." have to point to them.
fn link_system_libvips() {
  if let Err(e) = pkg_config::Config::new()
    .atleast_version("8.15")
    .cargo_metadata(true)
    .probe("vips")
  {
    // (on one line: cargo shows a warning's first line only)
    let reason = e.to_string().replace('\n', " ");
    println!("cargo:warning=pkg-config could not find libvips ({reason}); linking with the default search paths");
  }
}

/// the libvips of an @img/sharp-libvips-<platform> package (sharp's prebuilt libvips: one shared
/// library with libvips, glib and the image libraries in it), at `dir`
/// (scripts/build-native.mjs sets GOATLY_IMAGE_SHARP_LIBVIPS)
#[cfg(unix)]
fn link_sharp_libvips(dir: &Path) {
  let lib_dir = dir.join("lib");
  let library = fs::read_dir(&lib_dir)
    .unwrap_or_else(|e| panic!("{}: {e}", lib_dir.display()))
    .filter_map(|entry| entry.ok().map(|e| e.path()))
    .find(|p| {
      let name = p.file_name().unwrap().to_string_lossy();
      name.starts_with("libvips-cpp.") && (name.contains(".so.") || name.ends_with(".dylib"))
    })
    .unwrap_or_else(|| panic!("no libvips-cpp library in {}", lib_dir.display()));
  println!("cargo:rerun-if-changed={}", library.display());

  // the libvips crate links vips, glib-2.0 and gobject-2.0 by name: here the three names are that
  // one library, whose own name (soname / install name) is what the addon then needs
  let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("sharp-libvips");
  let _ = fs::remove_dir_all(&out);
  fs::create_dir_all(&out).unwrap();
  let ext = if cfg!(target_os = "macos") { "dylib" } else { "so" };
  for name in ["vips", "glib-2.0", "gobject-2.0"] {
    std::os::unix::fs::symlink(&library, out.join(format!("lib{name}.{ext}"))).unwrap();
  }
  println!("cargo:rustc-link-search=native={}", out.display());

  // where the addon finds the library at runtime (see SEARCH); its file name holds libvips'
  // version, so a library of another version is never taken
  let package = dir.file_name().unwrap().to_string_lossy().into_owned();
  let origin = if cfg!(target_os = "macos") { "@loader_path" } else { "$ORIGIN" };
  for prefix in SEARCH {
    println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,{origin}/{prefix}/@img/{package}/lib");
  }
}

#[cfg(not(unix))]
fn link_sharp_libvips(_dir: &Path) {
  panic!("GOATLY_IMAGE_SHARP_LIBVIPS: sharp's libvips packages are linked on Linux, macOS and Windows only");
}

/// Windows: the libvips-42.dll of sharp's @img/sharp-win32-<arch> package at `dir` (libvips, glib
/// and the image libraries in one DLL; sharp's own addon is next to it). The package has no import
/// library: one is made from the DLL's exports with MSVC's lib.exe, for the three names the libvips
/// crate links. Windows has no rpath: the addon loads the DLL with delay loading, and finds and
/// loads it itself before the first call into libvips (`load_libvips` in src/vips.rs), in the
/// directories of SEARCH.
fn link_sharp_libvips_dll(dir: &Path) {
  let dll = dir.join("lib").join("libvips-42.dll");
  println!("cargo:rerun-if-changed={}", dll.display());
  let data = fs::read(&dll).unwrap_or_else(|e| panic!("{}: {e}", dll.display()));
  let names = pe_exports(&data).unwrap_or_else(|| panic!("{}: no export table", dll.display()));

  let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("sharp-libvips");
  let _ = fs::remove_dir_all(&out);
  fs::create_dir_all(&out).unwrap();
  let def = out.join("libvips-42.def");
  fs::write(&def, format!("LIBRARY libvips-42.dll\nEXPORTS\n{}\n", names.join("\n"))).unwrap();
  let target = env::var("TARGET").unwrap();
  let machine = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
    "x86_64" => "X64",
    "aarch64" => "ARM64",
    arch => panic!("GOATLY_IMAGE_SHARP_LIBVIPS: no prebuilt libvips for Windows on {arch}"),
  };
  let mut lib = cc::windows_registry::find(&target, "lib.exe")
    .expect("MSVC's lib.exe (Visual Studio's C++ build tools), to make libvips' import library");
  let status = lib
    .arg("/NOLOGO")
    .arg(format!("/DEF:{}", def.display()))
    .arg(format!("/MACHINE:{machine}"))
    .arg(format!("/OUT:{}", out.join("vips.lib").display()))
    .status()
    .expect("lib.exe");
  assert!(status.success(), "lib.exe failed to make libvips' import library");
  for name in ["glib-2.0", "gobject-2.0"] {
    fs::copy(out.join("vips.lib"), out.join(format!("{name}.lib"))).unwrap();
  }
  println!("cargo:rustc-link-search=native={}", out.display());
  println!("cargo:rustc-cdylib-link-arg=/DELAYLOAD:libvips-42.dll");
  println!("cargo:rustc-link-lib=delayimp");

  let package = dir.file_name().unwrap().to_string_lossy().into_owned();
  let dirs: Vec<String> = SEARCH.iter().map(|p| format!("{p}/@img/{package}/lib")).collect();
  println!("cargo:rustc-cfg=libvips_dll");
  println!("cargo:rustc-env=GOATLY_IMAGE_LIBVIPS_DIRS={}", dirs.join(";"));
}

/// The names a PE (Windows DLL) file exports, from its export directory
fn pe_exports(data: &[u8]) -> Option<Vec<String>> {
  let u16_at = |at: usize| Some(u16::from_le_bytes(data.get(at..at + 2)?.try_into().ok()?));
  let u32_at = |at: usize| Some(u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?));
  let pe = u32_at(0x3c)? as usize;
  if data.get(pe..pe + 4)? != b"PE\0\0" {
    return None;
  }
  let coff = pe + 4;
  let sections = u16_at(coff + 2)? as usize;
  let optional = coff + 20;
  let optional_size = u16_at(coff + 16)? as usize;
  // the data directories follow the PE32+ (0x20b) or PE32 (0x10b) fields; the first is exports
  let directories = optional + if u16_at(optional)? == 0x20b { 112 } else { 96 };
  let export_rva = u32_at(directories)?;
  // a relative virtual address to its offset in the file, by the section that holds it
  let offset = |rva: u32| -> Option<usize> {
    (0..sections).find_map(|i| {
      let section = optional + optional_size + i * 40;
      let (size, address, raw) = (u32_at(section + 8)?, u32_at(section + 12)?, u32_at(section + 20)?);
      (rva >= address && rva < address + size).then(|| (rva - address + raw) as usize)
    })
  };
  let exports = offset(export_rva)?;
  let count = u32_at(exports + 24)? as usize;
  let names = offset(u32_at(exports + 32)?)?;
  (0..count)
    .map(|i| {
      let start = offset(u32_at(names + i * 4)?)?;
      let end = start + data.get(start..)?.iter().position(|&b| b == 0)?;
      Some(String::from_utf8_lossy(&data[start..end]).into_owned())
    })
    .collect()
}
