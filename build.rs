fn main() {
    napi_build::setup();
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // Do not embed the maintainer's checkout path as the library's install name.
        println!("cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/acp_rs.node");
    }
}
