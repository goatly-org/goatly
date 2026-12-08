fn main() {
  napi_build::setup();
  // the libvips crate links `vips`, `glib-2.0` and `gobject-2.0` by name: pkg-config adds the
  // directories they are in (e.g. Homebrew's /opt/homebrew/lib), when it knows libvips. Without
  // pkg-config (e.g. on Windows) LIB / RUSTFLAGS="-L ..." have to point to them.
  if let Err(e) = pkg_config::Config::new()
    .atleast_version("8.15")
    .cargo_metadata(true)
    .probe("vips")
  {
    println!("cargo:warning=pkg-config could not find libvips ({e}); linking with the default search paths");
  }
}
