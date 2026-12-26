# The Rust workspace: the crate2nix build of every crate, and the
# derivations that run cargo on a crate directly. flake.nix calls this with
# callPackage once per system.
{
  lib,
  pkgs,
  pkgsStatic,
  stdenv,
  stdenvNoCC,
  runCommand,
  cargo-nextest,
  jq,
  writeShellApplication,
  git,
  prettier,
  wasm-bindgen-cli,
}:
let
  # Pin rustc from rust-toolchain.toml so nix and rustup builds match.
  toolchainFor = p: p.rust-bin.fromRustupToolchainFile ./rust-toolchain.toml;

  cargoToml = fromTOML (builtins.readFile ./Cargo.toml);

  cargoPkgs = if stdenv.hostPlatform.isLinux then pkgsStatic else pkgs;
  cargoToolchain = toolchainFor cargoPkgs.buildPackages;

  buildRustCrateForPkgs =
    p:
    p.buildRustCrate.override {
      rustc = cargoToolchain;
      cargo = cargoToolchain;
      clippy = cargoToolchain;
      # buildRustCrate defaults to codegen-units=1 (serial codegen),
      # ~3x slower per crate than cargo's release default. Match cargo.
      defaultCodegenUnits = 16;
    };

  crate2nixConfig.localCrates = {
    lints = "cargo";
    checks = {
      clippy = {
        enable = true;
        tests = true;
      };
      docs.enable = true;
      doctests.enable = true;
    };
  };
in
rec {
  inherit (cargoToml.workspace.package) version;
  toolchain = toolchainFor pkgs;

  # Cargo.nix is generated — don't hand-edit (regen: docs/generated.md). Build
  # with our pinned rustc, not nixpkgs'; the virtual workspace has no
  # rootCrate, so callers select a member via `workspaceMembers."<name>"`.
  # On Linux every crate links statically against musl, as the release
  # binary does, so the checks test what ships. Darwin has no
  # pkgsStatic and builds natively.
  cargoNix = cargoPkgs.callPackage ./Cargo.nix { inherit buildRustCrateForPkgs crate2nixConfig; };

  tsNix = cargoNix.override { rootFeatures = [ "ts" ]; };

  # The crate2nix checks of each member. nit-types and nit-document have
  # code behind the `ts` feature, so their checks enable it.
  checks =
    let
      hasTs = name: _: lib.hasPrefix "nit-types-" name || lib.hasPrefix "nit-document-" name;
    in
    cargoNix.allWorkspaceMembersChecks.checks
    // lib.filterAttrs hasTs tsNix.allWorkspaceMembersChecks.checks;

  # The test targets of a workspace member, compiled but not run. The
  # doctests check runs the same build, so the tests compile once.
  testBuild =
    cargoNix: packageId: cargoNix.allWorkspaceMembersChecks.checks."${packageId}-doctests".testCrate;
  libTest =
    build: "${build}/tests/${lib.replaceStrings [ "-" ] [ "_" ] build.libName}-${build.metadata}";

  # The workspace that `cargoMetadata`, the test runs and the `hakari`
  # check load: the manifests, the lock file, the configs in `.config`,
  # and every Rust source as an empty file. cargo finds a target by its
  # file name. No test loads a source file. An edit to a source file thus
  # leaves this tree unchanged. Only a new or removed source file causes
  # the tests to run again.
  workspaceSrc =
    let
      manifests = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.unions [
          ./Cargo.toml
          ./Cargo.lock
          ./.config
          (lib.fileset.fileFilter (f: f.name == "Cargo.toml") ./crates)
        ];
      };
      sources = map (lib.path.removePrefix ./.) (
        lib.fileset.toList (lib.fileset.fileFilter (f: f.hasExt "rs") ./crates)
      );
    in
    runCommand "nit-workspace" { } ''
      cp -r ${manifests} $out
      chmod -R u+w $out
      cd $out
      for f in ${lib.escapeShellArgs sources}; do
        mkdir -p "$(dirname "$f")"
        touch "$f"
      done
    '';

  # The package graph that nextest loads. Without it, nextest runs
  # `cargo metadata` itself. With `--no-deps`, cargo resolves no
  # dependency, so this derivation needs no vendored crates.
  cargoMetadata = runCommand "nit-cargo-metadata.json" { nativeBuildInputs = [ toolchain ]; } ''
    cd ${workspaceSrc}
    CARGO_HOME=$TMPDIR cargo metadata --no-deps --format-version 1 > $out
  '';

  # Runs the tests of a workspace member under nextest. The binary list
  # that nextest loads comes from the targets in `cargoMetadata` and the
  # files of the test build, so no cargo build runs.
  nextest =
    packageId:
    let
      build = testBuild cargoNix packageId;
    in
    stdenvNoCC.mkDerivation {
      name = "nextest-${packageId}";
      src = workspaceSrc;
      nativeBuildInputs = [
        cargo-nextest
        jq
      ];
      RUST_BACKTRACE = 1;
      buildPhase = ''
        jq --arg pkg ${packageId} --arg dir ${build}/tests \
          --slurpfile tests ${build}/tests.json --arg target "$PWD/target" '
          (.packages[] | select(.name == $pkg)) as $p
          | {
              "rust-build-meta": {
                "target-directory": $target,
                "base-output-directories": [],
                "non-test-binaries": {},
                "linked-paths": []
              },
              "rust-binaries": INDEX(
                $p.targets[]
                | select(.test)
                | (if any(.kind[]; test("lib$")) then "lib" else .kind[0] end) as $kind
                | {name, kind: $kind} as $target
                | ([$tests[0] | to_entries[] | select(.value == $target) | .key][0]
                    // error("no test binary for \($target)")) as $file
                | {
                    "binary-id": (
                      if $kind == "lib" then $pkg
                      elif $kind == "test" then "\($pkg)::\(.name)"
                      else "\($pkg)::\($kind)/\(.name)" end),
                    "binary-name": .name,
                    "package-id": $p.id,
                    kind: $kind,
                    "binary-path": "\($dir)/\($file)",
                    "build-platform": "target"
                  };
                ."binary-id")
            }' ${cargoMetadata} > binaries.json
        cargo-nextest nextest run \
          --cargo-metadata ${cargoMetadata} \
          --binaries-metadata binaries.json \
          --workspace-remap "$PWD" \
          --no-fail-fast \
          --show-progress none
      '';
      installPhase = "touch $out";
    };

  # The web's wire types, generated from nit-types: the test binary of
  # the `ts`-feature build runs the ts-rs exporter, which writes every
  # web-facing type's declaration into one module, prettier-formatted like
  # any source file. `gen-types` writes it and `types-drift` diffs it.
  # `TS_RS_LARGE_INT=number` maps u64/i64 to the wire's `number`, not
  # bigint.
  wireTypesOf =
    packageId:
    runCommand "${packageId}-wire-types.gen.ts" { nativeBuildInputs = [ prettier ]; } ''
      TS_RS_LARGE_INT=number TYPES_GEN_OUT="$PWD/types.gen.ts" \
        ${libTest (testBuild tsNix packageId)} --exact export::write_wire_types
      prettier --write types.gen.ts
      mv types.gen.ts $out
    '';
  wireTypes = wireTypesOf "nit-types";
  documentTypes = wireTypesOf "nit-document";

  contract = runCommand "nit-contract" { } ''
    CONTRACT_OUT=$out ${libTest (testBuild cargoNix "nit")} --exact contract::write_contract --ignored
  '';

  # The shared change fold compiled to WebAssembly: the crate2nix build of
  # nit-wasm for wasm32, run through wasm-bindgen (`--target web`) into
  # the JS glue + `.wasm` the web imports. The wasm-bindgen-cli version
  # must match nit-wasm's `wasm-bindgen` dep.
  wasm =
    let
      wasmPkgs = pkgs.pkgsCross.wasm32-unknown-none;
      # With rust-src in the sysroot, rustc writes its store path into
      # std's panic locations, and the server binary embeds this wasm.
      rustToolchain = cargoToolchain.override { extensions = [ ]; };
      cargoNixWasm = wasmPkgs.callPackage ./Cargo.nix {
        # The proc-macros and build scripts run on the build platform, so
        # they reuse the derivations of the host build.
        buildRustCrateForPkgs =
          p:
          if !p.stdenv.hostPlatform.isWasm then
            buildRustCrateForPkgs p
          else
            crate:
            p.buildRustCrate.override
              {
                rustc = rustToolchain;
                cargo = rustToolchain;
                defaultCodegenUnits = 16;
              }
              (
                crate
                # getrandom selects its JavaScript backend by this cfg.
                // lib.optionalAttrs (crate.crateName == "getrandom") {
                  extraRustcOpts = (crate.extraRustcOpts or [ ]) ++ [
                    "--cfg"
                    ''getrandom_backend=\"wasm_js\"''
                  ];
                }
                // {
                  # buildRustCrate leaves CARGO_CFG_TARGET_FEATURE unset, so
                  # without this, wasm-bindgen's build script disables the
                  # externref support that rustc enables on wasm32.
                  preConfigure = ''
                    export CARGO_CFG_TARGET_FEATURE=$(
                      rustc --print cfg --target ${p.stdenv.hostPlatform.rust.rustcTarget} |
                        sed -n 's/^target_feature="\(.*\)"$/\1/p' | paste -sd, -
                    )
                  '';
                }
              );
      };
    in
    runCommand "nit-wasm-pkg" { nativeBuildInputs = [ wasm-bindgen-cli ]; } ''
      wasm-bindgen ${cargoNixWasm.workspaceMembers."nit-wasm".build.lib}/lib/nit_wasm-*.wasm \
        --target web --out-name nit_wasm --out-dir $out
    '';

  # Writes the WebAssembly fold into web/src/wasm for local dev, through
  # `nix run .#gen-wasm` or as `gen-wasm` on the devShell's PATH. Finds the
  # tree via git so it also works from a worktree or the web/ subdir
  # (`npm run` scripts shell out to it with that cwd).
  genWasm = writeShellApplication {
    name = "gen-wasm";
    runtimeInputs = [ git ];
    text = ''
      cd "$(git rev-parse --show-toplevel)"
      rm -rf web/src/wasm
      install -d web/src/wasm
      install -m644 ${wasm}/* web/src/wasm/
      echo "wrote web/src/wasm/"
    '';
  };
}
