# third-party

License texts that `scripts/notices.mjs` cannot read from an installed package. Retrieved 2026-12-07.

| File | Applies to | Source |
|---|---|---|
| `gtcrn.LICENSE.txt` | GTCRN model and weights in `gtcrn.wasm` | https://github.com/Xiaobin-Rong/gtcrn (LICENSE) |
| `gtcrn-wasm.LICENSE.txt` | gtcrn-wasm build of `gtcrn.wasm` | https://github.com/sapphi-red/gtcrn-wasm (LICENSE) |
| `onnx2c.LICENSE.txt` | onnx2c-generated code in `gtcrn.wasm` | https://github.com/kraiskil/onnx2c (LICENSE.txt) |
| `pffft.LICENSE.txt` | PFFFT in `gtcrn.wasm` | https://github.com/marton78/pffft (LICENSE.txt) |
| `emscripten.LICENSE.txt` | Emscripten runtime (emmalloc) in `gtcrn.wasm` | https://github.com/emscripten-core/emscripten (LICENSE) |
| `musl.COPYRIGHT.txt` | musl libc parts in `gtcrn.wasm` | https://github.com/emscripten-core/emscripten (system/lib/libc/musl/COPYRIGHT) |
| `rust-std.LICENSE.txt` | Rust standard library | https://github.com/rust-lang/rust (LICENSE-MIT at the toolchain's tag) with a short note |
| `rust-alloc-no-stdlib.LICENSE.txt` | alloc-stdlib crate (published without a license file) | https://github.com/dropbox/rust-alloc-no-stdlib (LICENSE, same as the alloc-no-stdlib crate) |
| `webview2-rs.LICENSE.txt` | webview2-com, webview2-com-sys crates (published without a license file) | https://github.com/wravery/webview2-rs (LICENSE) |
| `webview2-sdk.LICENSE.txt` | WebView2LoaderStatic.lib, linked statically | NuGet Microsoft.Web.WebView2 (LICENSE.txt, referenced by the .nuspec `<license type="file">`) |

`gtcrn.wasm` comes from `@sapphi-red/web-noise-suppressor` 0.4.2; how it is built: gtcrn-wasm's `build/build-wasm.sh` (onnx2c, then `emcc` with `-s MALLOC=emmalloc`).
