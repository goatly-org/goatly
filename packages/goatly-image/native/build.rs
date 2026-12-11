use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn main() {
  napi_build::setup();
  println!("cargo:rerun-if-env-changed=GOATLY_IMAGE_SHARP_LIBVIPS");
  match env::var_os("GOATLY_IMAGE_SHARP_LIBVIPS") {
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

  // where the addon finds the library at runtime (the addon is in @goatly/image/native/; the first
  // directory that has the library wins, and its file name holds libvips' version, so a library of
  // another version is never taken):
  // - next to @goatly/image, in the same node_modules (npm, Yarn and Bun hoist it there; pnpm, Bun's
  //   and npm's isolated installs and Deno link it there in their stores)
  // - in @goatly/image's own node_modules (npm, when another version is hoisted; this repository)
  // - one node_modules up, where npm hoists it when @goatly/image is nested: in a package's
  //   node_modules (another version of @goatly/image at the top), unscoped or scoped
  // - the node_modules of the directory one or two levels up, where npm workspaces hoist it when
  //   @goatly/image is in a workspace's own node_modules (another version at the root)
  let package = dir.file_name().unwrap().to_string_lossy().into_owned();
  let origin = if cfg!(target_os = "macos") { "@loader_path" } else { "$ORIGIN" };
  for prefix in [
    "../../..",
    "../node_modules",
    "../../../../..",
    "../../../../../..",
    "../../../../../node_modules",
    "../../../../../../node_modules",
  ] {
    println!("cargo:rustc-cdylib-link-arg=-Wl,-rpath,{origin}/{prefix}/@img/{package}/lib");
  }
}

#[cfg(not(unix))]
fn link_sharp_libvips(_dir: &Path) {
  panic!("GOATLY_IMAGE_SHARP_LIBVIPS: sharp's libvips packages are linked on Linux and macOS only");
}
