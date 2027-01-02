# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

@AGENTS.md

AGENTS.md (imported above) holds the binding rules: PRs only ever target `trafgals/parparpar`, how to watch CI, and a regression test for every fix that comes from a PR comment.

## What this is

A fork of `animetosho/ParPar` (PAR2 creation, GF(2^16)) that adds PAR3 create/verify/repair over GF(2^64). The two halves are nearly independent:

| | PAR2 (upstream code) | PAR3 (this fork) |
| --- | --- | --- |
| CLI | `bin/parpar.js` | `bin/par3.js` |
| JS | `lib/par2gen.js` → `lib/par2.js` | `lib/par3gen.js` |
| Native addon | `parpar_gf.node` (`src/gf.cc`, `gf16/`, `hasher/`) | `parpar_gf64.node` (`src/gf64_addon.cc`, `src/par3_engine*.cc`, `gf64/`) |

A third tool, `dmid` (`bin/dmid.js`, `lib/dmid/`), streams files from Usenet; see "DMID" below. It shares no code with them.

Shared: `lib/filescan.js`, `lib/arg_parser.js`, `lib/utils.js`. `gf16/`, `hasher/` and the `lib/par2*` files are periodically re-synced from upstream, so keep changes there minimal.

## Commands

Node >= 22 and a C++ toolchain are required.

```bash
npm install                  # installs deps and builds both addons
npx node-gyp rebuild         # rebuild only the addons (needed after any C/C++/binding.gyp change)

node test/par3-golden.js     # run a single JS test from the repo root: each test/*.js is standalone, exit 0 = pass
npm run test:e2e             # test/e2e-*.js

cd gf64/test && make -j all && bash run-all-tests.sh   # C kernel tests (~5 min); logs go to /tmp/suite-<name>.log
cd gf64/test && make test_gf64_fenger_kernel && ./test_gf64_fenger_kernel   # a single C test

# PAR2 kernels and hashers (same pattern for test/hasher)
cmake -Btest/gf16/build -Stest/gf16 -DCMAKE_BUILD_TYPE=Release && cmake --build test/gf16/build && test/gf16/build/test
```

There is no linter; CI's "lint" job is `node --check` on `lib/par3gen.js`, `bin/par3.js`, `bin/dmid.js`, `lib/dmid/*.js` and `lib/dmid/wasm/*.js`.

Testing pitfalls:

- `npm test` cannot currently pass, so run the relevant files individually. It runs `test/*.js` alphabetically from inside `test/` and stops at the first failure. `par-compare.js` comes early, needs `par2` (par2cmdline) on `PATH`, and writes about 6 GB of fixtures to `$TMP` (or `test/`).
- CI does not run `npm test`. `.github/workflows/par3-tests.yml` runs a named list of tests, so a new JS test runs in CI only if you add it there (or name it `e2e-*.js`). For C tests, CI builds everything but runs only `test`, `test_cpuid` and `test_cpu_detect`.
- `par3-native-perf.js` asserts throughput and fails on slow hosts. `par3-cpu-detect.js` wants to find AVX-512 with VPCLMULQDQ, so it fails on processors without.
- `par3-kernel-parity.js`, `par3-dispatch-preservation.js`, `par3-barycentric-parallel-parity.js`, `par3-fenger-padded-engine.js` and `par3-repair-4100-hash.js` each took more than 3 minutes on a 4-core machine. Run them in the background.
- `unit-par3-dispatch.js` moves the built addon away while it runs, so run no other test at the same time.
- `e2e-par3-cross-compat.js` skips its reference checks unless `test/fixtures/par3cmdline-bin/build.sh` has built `par3cmdline`.
- The husky pre-commit hook runs `npm install`, which rebuilds the addons (about a minute) and can modify `package-lock.json`.

Benchmarks: `node test/bench/par3-create-bench.js --size=1G --slices=32768 --block-size=32768 --recovery=8`. Follow the protocol in `BENCHMARKING.md` before publishing a number; `BENCH_GOALS.md` holds the locked baselines.

## PAR3 architecture

**Archive model.** A `.par3` file embeds the input as DATA packets alongside the recovery packets. `verify` and `repair` read only the archive, never the original files on disk. `repair` writes `block_0.dat` (all inputs concatenated and zero-padded to whole blocks) plus a `block_N.dat` per rebuilt block; it does not restore filenames. The code spans the whole archive, so rebuilding any one block needs every surviving input block.

**Constraints enforced by `PAR3Gen`.** Block size must be a power of 2 and >= 1024. Explicit recovery counts must be 0 or a power of 2 (the CLI rejects 0); `ratio` and `bytes` specs such as `{unit: 'ratio', value: 0.1}` round up to the next power of 2. The native `compute_recovery*` functions are less strict: they accept any recovery count and block sizes that are a multiple of 8.

**Create pipeline (`PAR3Gen.run`).** There are two paths:

1. Single-call, the default. If the input fits the chunk cap it is read whole; otherwise it is streamed in chunks (16–64 MiB by default, sized from L3 by `decideChunkCapBytes`) that XOR-accumulate into the recovery buffer.
2. Per-batch, used when recovery data exceeds 512 MiB or the memory budget, or when `PAR3_BATCH_SIZE` or `PAR3_USE_JS_KERNEL=1` is set.

In both, DATA packet hashes come from a `worker_threads` pool (`lib/par3_hasher_worker.js`) by default. `PAR3_GF64_PARALLEL_HASH=0` or a failed pool start switches to inline hashing (`_inlineHashBlock`). The hash input layout of both must stay byte-identical to `finalizePacketHeader`.

**Kernel routing.** `decideRecoveryKernel` in `lib/par3gen.js` works out which kernels are eligible for N inputs, R recovery blocks and the block size, then picks the one with the lowest estimated cost:

- `matvec`: dense Cauchy matrix; eligible when the matrix is <= 128 MiB
- `barycentric`: matrix-free Cauchy product; eligible for N > 10000 (`PAR3_BF64_MIN_INPUTS` overrides)
- `fenger`: subquadratic; eligible for a power-of-2 R when R >= 8192 (`PAR3_FENGER_MIN_R` overrides) or the matrix is too big for `matvec`

All of them compute the same Cauchy product and must produce identical bytes; most `*-parity.js` tests exist to pin that. `dispatchRecovery` is an older, separate gate still used by the per-batch and fallback paths, so routing changes usually have to be made in both. `PAR3_ROUTING_DEBUG=1` prints each decision.

**Threading.** `ComputeRecoveryBlocksWithCoeff` in `src/par3_engine.cc` splits work by input range (scratch buffers plus XOR reduction) or by output and byte range. CPU counts and cache sizes come from `src/par3_topology.cc`.

**SIMD dispatch.** `gf64/gf64_dispatch.c` binds global function pointers from CPUID plus a SIGILL probe, then rebinds per workload.

- `--gf-method` / `gfMethod` only changes the reported name; it does not select the kernel. Use `PAR3_GF64_USE_AVX512` or `PAR3_AVX512_FORCE`.
- The AVX2 kernels need the 256-bit VPCLMULQDQ. Intel's processors have it since Ice Lake (Comet Lake, although newer, does not) and AMD's since Zen 3; `gf64_detect_method` gives older ones SSSE3. A new kernel must only use what its method is checked for in `gf64/cpu_detect.c`; `gf64/test/test_cpu_detect.c` lists real processors.
- Method numbering differs between layers: C uses 0 = AVX-512 … 3 = scalar, while `_detectGfMethod` in JS uses 0 = scalar … 3 = AVX-512.
- `binding.gyp` isolates AVX-512 code in its own targets because whole-file `/arch:AVX512` made MSVC emit AVX-512 into scalar code and crash older CPUs. Never add a source file to `gf64_avx512*` unless it runs only under AVX-512 dispatch.
- A new `gf64/*.c` file must be added to both `binding.gyp` and `gf64/test/Makefile`.

**Non-x86.** `parpar_gf64` builds as an empty stub (`src/gf64_stub.cc`) and PAR3 falls back to `lib/gf64_js.js`. On x86 an addon with too few exports throws instead of falling back.

## DMID

Posts a file as encrypted Usenet articles and streams it back from a single link. `docs/dmid/PROTOCOL.md` is the specification: links and articles already posted cannot be changed, so any change to addressing, encryption, layout or the repair code needs a new protocol version. `test/fixtures/dmid-vectors.json` pins the current one. New article types that old readers never ask for, like the list of small versions, are fine.

- `lib/dmid/` has no npm dependencies and nothing that has to be built. What every byte goes through (yEnc in `yenc.js`, the repair code in `parity.js`) is done in WebAssembly, from `wasm/fast.c`. After a change to that file, run `node lib/dmid/wasm/build.js` (needs clang and lld) and commit `code.js` too. It holds two versions, with and without SIMD, because Node.js 12 on TVs does not know SIMD; without either, the JavaScript in those two files does it (`DMID_FORCE_JS=1` forces that). All three must give identical bytes. `node test/bench/dmid-bench.js` measures uploads, downloads and repairs, and `cd android && ./gradlew :core:bench` does the same with the Android app's code.
- `nntp.js` (connection pool) ← `reader.js` (fetch, repair, read-ahead) and `poster.js` (upload, resume) ← `server.js` (local HTTP), `download.js`, `health.js` (check, heal, add extra rows) and `bin/dmid.js`. `care.js` does all of `health.js` for everything that belongs to a link.
- There are two kinds of repair data: articles in each group, for repairs while playing, and extra rows across up to 400 groups (`rows.js`, section 9 of the protocol). `rescue.js` works out in which order both together bring back what is missing; `holes.js` does that for a download that had to leave gaps. The link does not say whether there are extra rows: readers look for them.
- `small.js` uploads a video together with small versions for slow connections: `convert.js` makes them with ffmpeg (graphics chip or processor), `versions.js` reads and writes the list that ties them to the original's link. An option that an older graphics card or ffmpeg does not know makes that way of converting fail, and the next one is tried, in the end the processor. A way that works for a sample can still crash later: see issue 139 before changing what is used for AMD. HDR is turned into ordinary colours by the processor (`ordinary`), if ffmpeg has `zscale`; without, it stays as it is and is marked as HDR. The Windows app has to keep an ffmpeg that takes NVIDIA driver 580, the last one for a GeForce GTX 10 (`desktop/scripts/tools.js`, checked in `desktop/test/engine.js`). `page/main.js` picks a version.
- `page.js` puts the web page together from the parts in `lib/dmid/page/` (its scripts share one global scope, in the order given there). The colours behind the glass come from the footage: `TONES` in `page/backdrop.js` keeps them within limits so that text stays readable, and `node test/e2e-dmid-page.js` checks that, the controls and small screens. The page's Content-Security-Policy ignores `style` and `on…` attributes: use classes, the CSSOM and listeners.
- A library is a second kind of link, for many files. `library.js` is its format and what readers do: signed, numbered articles that lead to the newest list. `curate.js` is the owner's side: the library file with the signing key, tables, covers, publishing. Only `postCatalogue` may choose the number of a new list, because readers look for it at certain steps only. A link for one person is a head of its own that names the same list. Change a library file only with `curate.edit`, which takes turns with other programs. An older copy of it must never take out what was published since (`catchUp`): of files that were moved into the library there is no other trace. An album is a series of sounds: `isAlbum` in `page/series.js` tells them apart, and `media.js` reads titles, series and music from the files themselves.
- A library shows its files in four sections: TV, movies, music and other. `usualCategory` in `library.js` decides by file ending and series unless the owner has said something else; `Category` in Kotlin has to do the same. A list of more than 5,000 files is posted in parts, each with files of one section (`splitFiles`, "Long lists" in section 8). Readers only fetch the parts of the section that is looked at, so nothing may assume that `files` is all there is: `sections` says how many there are. The limit is 50,000 files in each section. On the page, `#<library>/~<section>/<series>` is the address of what is shown.
- A library can also hold whole folders with millions of files. `tree.js` is the format of their list, which comes in pages ("Folders" in section 8), and `folders.js` uploads them: small files are packed into one upload, unfinished work is kept in `<library file>.work/`. Nothing there may keep all files in memory: everything is read side by side in the order of the list. Videos of 4 MiB and more in there are uploads of their own, so that small versions can belong to their link; one that cannot be made never stops the upload. `node test/dmid-tree.js` and `node test/e2e-dmid-folders.js` test it (`DMID_TREE=100000000` and `DMID_FOLDERS=1000000` at full size, which takes some minutes). On the page, `page/folders.js` shows them, with `api/folder/<library>/<path>`; `#<library>/~folders/<path>` is the address. A file in there can share its upload with others: its item has `at`, `size` and `part`, and no link of its own.
- `move.js` is "move into the library": it deletes a file only after the published list has it and it was read back and compared (`Proof`). A folder with `moved` in the library file keeps what the last list says although it is gone from the disk, so nothing may build the list from the disk alone, and `--restart` must not forget `posted.folders` then. `node test/e2e-dmid-move.js` tests it.
- `drive/` shows libraries as a drive (`dmid drive`, and the desktop app's Drive tab). `volume.js` says what a volume has to be able to do, `libraries.js` is the one for libraries, `files.js` reads ahead for programs that never say what they want. `posix.js` has macOS (and Linux for root) mount an NFS server that `nfs.js` runs in the same process; `windows.js` starts `windows/bridge.cs`, which speaks to WinFsp and is compiled by the `csc.exe` that Windows brings, so it has to stay C# 5. `intake.js` is the writable part, for the owner of a library: what is pasted waits in a folder on this computer until `move.js` has it in the library, so a file that a program was told is written is always complete somewhere. Whatever is not certain to be complete keeps its `.dmid-….part` name and is never uploaded, and nothing is deleted before the drive has read the list that has it (`onlisted`). `node test/e2e-dmid-paste.js` tests it. An error is never "not found" there: programs would believe that a file was deleted. `node test/e2e-dmid-drive.js` tests all of it, and opens a real drive where that is possible (`.github/workflows/drive.yml` does so on each system, `apple-chip.yml` on Macs with an Apple chip).
- `diary.js` is what somebody has watched, on all of their devices: a small state in which the newest entry wins. `keeper.js` posts and reads it as encrypted notes (section 10). The page only ever changes it through the server. "Send to my TV" is the field `sent` of an entry: whoever sends sets it and posts at once. The TV takes it out when it is opened there (`arrived`), and any device when it was watched to the end (`watched`).
- `tracks.js` finds sound tracks and subtitles. A browser cannot choose a sound track, so the server hides the others at `/v/<id>+<n>/`.
- `updates.js` offers new versions of the apps from a library whose files carry `release` (section 11). The link of that library is never committed: it comes from the settings or, when a package is built, from `DMID_UPDATES`.
- Links and article contents are untrusted input. Limits belong in `link.js`; the web server must never serve content as HTML.
- An article that cannot be fetched because a server is unreachable is an error, never "missing". Mixing the two up would report healthy data as lost.
- `desktop/` is an Electron app for Windows and macOS (Linux too, mostly for tests). `engine/engine.js` does the work and needs no Electron, `engine/care.js` checks and repairs earlier uploads by itself, `engine/process.js` runs it in a process of its own; the window shows the web page of `lib/dmid/page/` with the parts of `desktop/page/` added. `node desktop/test/engine.js` tests the engine, `node desktop/test/app.js` the whole app in its window; `DMID_APP` names a packaged app to test instead. A package can only be made on its own system, so all of them come from `.github/workflows/desktop.yml`. Macs with an Apple chip have a workflow of their own, `apple-chip.yml`, which runs the steps of `desktop.yml` and `drive.yml` on them: if GitHub has no such machine, its jobs end as cancelled after 15 minutes without having begun, and the run has to be started again. `desktop.yml` builds a package for them too, but cannot try it out. `engine/drive.js` keeps the drive with the libraries on it; `scripts/winfsp.js` gets the installer of WinFsp, which has to stay unmodified, and compiles the bridge for the package. WinFsp's licence wants its notice in the window and in both guides. Never call `setProgressBar` on a Mac: it can hang the app for good.
- `android/` is an app with its own Kotlin implementation of the protocol. `android/core` has no Android code and holds everything that can be tested without a phone: `cd android && ./gradlew :core:test` checks it against this repository's uploader. `android/app` is only tested by `android/test/on-device.js`, which drives a phone or emulator by what is on its screen (`ONLY=part,part` for some of it, `SLOW=3` for emulators without hardware support; CI does so on Android 8, 14 and 16). Keep Android 8 working: lint finds most mistakes, `node android/test/casts.js` finds in the built app what would crash older phones although it is never reached there, which is also why `app/rules.pro` keeps R8 from optimising. `android/README.md` covers building. `Folders.kt` reads the paged lists of folders as `tree.js` does. `Shelves.kt` is what other apps see through `LibrariesProvider` (Android's Storage Access Framework): the same folders and names as in `lib/dmid/drive/libraries.js`, which `ShelvesTest` compares. The phone ends an app that keeps its file manager waiting for 20 seconds, so lists that take longer than a moment are answered with "loading". A file in a pack has a link that is `shared`: it only means something inside of this app, so it must never be shown, shared or stored in the diary, and is read back with `Link.recall`.
- `tv/` is an app for Samsung TVs, which only plays. `tv/build.js` packs the web server of `lib/dmid` into one file for the TV's own Node.js, and that with the page in `tv/page/` into a `.wgt`. A TV of 2021 has Node.js 12.4 and Chrome 76: what `lib/dmid` uses of later versions has to be in `tv/service/node12.js`. The same goes for the scripts of `lib/dmid/page/` that the TV's page shares (`SCRIPTS` in `tv/build.js`): no `?.`, `??` or `replaceChildren` there. Its CSS grid ends after 1,000 rows, so long lists have to be laid out in another way. A TV app cannot keep files in its service, so `tv/page/seen.js` keeps the diary and brings it along at every start. `tv/test/` has to pass with both (`DMID_TV_NODE`, `DMID_TV_BROWSER`; `.github/workflows/tv.yml` shows where to get them). Samsung's emulator cannot be used there, so `tv/test/support/device.js` plays the part of the TV and its player.
- `node test/dmid-unit.js` covers the building blocks. `node test/e2e-dmid.js` runs everything against `test/support/mock-nntp.js`, which can drop, lose, damage and refuse articles, and `node test/e2e-dmid-rows.js` everything about extra rows. `node test/e2e-dmid-video.js` takes a real video through upload, loss, playback in Chrome or Chromium, download and heal; without either browser it skips the playback part. `node test/e2e-dmid-small.js` does the same for small versions on a simulated slow line; it needs ffmpeg. `node test/e2e-dmid-library.js` takes a library from its owner to a viewer, and `e2e-dmid-large.js` one with 18,900 files (`DMID_LARGE=50000` for as many as there can be in each section). `e2e-dmid-private.js` covers links per person, notes and updates, `e2e-dmid-watching.js` going on where one stopped and the next episode, `e2e-dmid-tracks.js` subtitles and sound tracks, `e2e-dmid-music.js` albums (both need ffmpeg). Run these one at a time: `e2e-dmid-small.js` measures time and fails on a busy machine. `test/support/fake-ffmpeg.js` stands in for ffmpeg to test the choice of graphics hardware.
- `npm run test:live` goes through the whole journey on a real news server, with the settings of `dmid setup`. It posts about 10 MB for good. In CI, `.github/workflows/dmid-live.yml` runs it if the repository secrets `DMID_HOST`, `DMID_USER` and `DMID_PASS` are set, and otherwise passes with a notice. The repository is public: never print the login, and never give the secrets to pull requests from forks.

## Stale documents

- `REVIEW.md` reviews a `gf32/` directory that no longer exists.
- Percentage strings such as `'8%'` only work on the CLI. The JS API needs a power-of-2 number or `{unit: 'ratio', value: 0.08}`.
