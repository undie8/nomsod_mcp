fn main() {
    #[cfg(target_os = "macos")]
    {
        // CommandLineTools stores Swift compatibility static libs directly under
        // /Library/Developer/CommandLineTools/usr/lib/swift/macosx rather than
        // inside Toolchains/XcodeDefault.xctoolchain.
        let clt_swift_lib = "/Library/Developer/CommandLineTools/usr/lib/swift/macosx";
        if std::path::Path::new(clt_swift_lib).is_dir() {
            println!("cargo:rustc-link-search=native={clt_swift_lib}");
        }
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    }
}
