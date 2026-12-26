{
  description = "nit — commit-level code review for AI coding agents";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # The source of pkgs.buildRustCrate. Its version must equal that of
    # pkgs.crate2nix, which generates Cargo.nix.
    crate2nix = {
      url = "github:nix-community/crate2nix/0.16.0";
      flake = false;
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      rust-overlay,
      crate2nix,
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      # The outputs of a system share one evaluation of nixpkgs, of the Rust
      # workspace and of the web frontend.
      perSystem = nixpkgs.lib.genAttrs systems (
        system:
        let
          pkgs = import nixpkgs {
            inherit system;
            overlays = [
              rust-overlay.overlays.default
              # The checks of crate2nix need its variant of buildRustCrate.
              (final: _: {
                buildRustCrate = (import "${crate2nix}/nix/build-rust-crate" { }).buildRustCrateForPkgs final;
              })
              # Build the npm-deps prefetcher with the pinned toolchain, so
              # the build closure contains one rustc. cargo-auditable is
              # built with the stock rustc, so auditable is off.
              (final: prev: {
                prefetch-npm-deps = prev.prefetch-npm-deps.override {
                  rustPlatform =
                    let
                      tc = final.rust-bin.fromRustupToolchainFile ./rust-toolchain.toml;
                      base = final.makeRustPlatform {
                        cargo = tc;
                        rustc = tc;
                      };
                    in
                    base
                    // {
                      buildRustPackage = args: base.buildRustPackage (args // { auditable = false; });
                    };
                };
              })
            ];
          };
          rust = pkgs.callPackage ./rust.nix { };
          web = pkgs.callPackage ./web { inherit (rust) version wasm; };
        in
        {
          inherit pkgs rust web;
        }
      );
      forAllSystems = f: nixpkgs.lib.mapAttrs (_: f) perSystem;

      # Build metadata for `nit --version`: `+<sha>[.dirty]` from the flake's
      # git state, which the build sandbox can't reach itself (no `.git`).
      # `rev` is set only on a clean tree, `dirtyRev` only on a dirty one;
      # neither on a revless tarball, leaving a bare semver.
      gitSuffix =
        if self ? rev then
          "+${builtins.substring 0 12 self.rev}"
        else if self ? dirtyRev then
          "+${builtins.substring 0 12 self.dirtyRev}.dirty"
        else
          "";
    in
    {
      devShells = forAllSystems (
        {
          pkgs,
          rust,
          web,
        }:
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              rust.toolchain
              pkg-config
              sqlite
              zlib

              # `cargo nextest run` applies the per-test time limit of the
              # flake checks (.config/nextest.toml).
              cargo-nextest
              # Regenerates Cargo.nix
              pkgs.crate2nix
              # Regenerates crates/workspace-hack (docs/generated.md).
              cargo-hakari

              # `gen-wasm`, on PATH here, writes web/src/wasm (docs/generated.md).
              # wasm-bindgen-cli's version is pinned to nit-wasm's
              # wasm-bindgen dep.
              wasm-bindgen-cli
              rust.genWasm

              # Web frontend. Every npm derivation below takes this same
              # `pkgs.nodejs`, so the shell and the build share an npm and
              # read each other's lock file.
              nodejs

              # Formatting — treefmt drives the per-language formatters
              # configured in treefmt.toml (rustfmt from the toolchain above)
              treefmt
              nixfmt
              prettier
              shfmt
              taplo

              playwright-driver
            ];

            env = {
              PLAYWRIGHT_BROWSERS_PATH = web.playwrightBrowsers;
              PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "true";
              # Pin for package.json: npm playwright must match the driver.
              PLAYWRIGHT_DRIVER_VERSION = pkgs.playwright-driver.version;
            };
          };
        }
      );

      packages = forAllSystems (
        {
          pkgs,
          rust,
          web,
        }:
        let
          nit-web = web.bundle;
        in
        rec {
          inherit nit-web;
          # Build only; tests live in the `test` check. The crate's build.rs
          # uses the git suffix, and it compiles in the web UI at NIT_WEB_DIST.
          nit = rust.cargoNix.workspaceMembers."nit".build.overrideAttrs (_: {
            NIT_GIT_SUFFIX = gitSuffix;
            NIT_WEB_DIST = nit-web;
          });
          default = nit;
          nit-release = nit.overrideAttrs { NIT_GIT_SUFFIX = ""; };
          contract = rust.contract;
          claude-plugin = pkgs.runCommandLocal "nit-claude-plugin" { } "cp -r ${./crates/nit/plugin} $out";
        }
      );

      checks = forAllSystems (
        {
          pkgs,
          rust,
          web,
        }:
        {
          # The release build carries no `+<sha>` suffix, so a commit that
          # leaves the source unchanged reuses the cached build.
          build = self.packages.${pkgs.stdenv.hostPlatform.system}.nit-release;
          # Compile the WebAssembly fold — surfaces a wasm32 build break or a
          # wasm-bindgen version skew independently of the web build.
          wasm-build = rust.wasm;
          # The host build of nit-wasm covers the code that wasm32 compiles,
          # because its lib has no `cfg(target_arch)` branch.
          test-nit-wasm = rust.nextest "nit-wasm";
          treefmt = pkgs.stdenvNoCC.mkDerivation {
            name = "treefmt-check";
            src = self;
            nativeBuildInputs = [ self.formatter.${pkgs.stdenv.hostPlatform.system} ];
            buildPhase = "HOME=$TMPDIR treefmt --ci --tree-root .";
            installPhase = "touch $out";
          };
          # Rustdoc runs in the test build (rustdocPostBuild in rust.nix): the
          # docs render and the doc tests run.
          test = rust.nextest "nit";
          # Build and round-trip-test nit-types with NO optional features —
          # the no-feature baseline an optional feature (the server's
          # `features = ["clap"]`, the web's `features = ["ts"]`) would mask.
          test-nit-types = rust.nextest "nit-types";
          test-nit-document = rust.nextest "nit-document";
          contract = rust.contract;
          types-drift = pkgs.runCommand "types-drift-check" { } ''
            if ! diff -u ${./web/src/api/types.gen.ts} ${rust.wireTypes} ||
              ! diff -u ${./web/src/api/document.gen.ts} ${rust.documentTypes}; then
              echo "the generated types in web/src/api are stale — run: nix run .#gen-types" >&2
              exit 1
            fi
            touch $out
          '';
          # crate2nix resolves features once per root crate, so without the
          # workspace-hack crate, a dependency that two roots use with
          # different features compiles twice.
          hakari = pkgs.stdenvNoCC.mkDerivation {
            name = "hakari-check";
            src = rust.workspaceSrc;
            nativeBuildInputs = [
              rust.toolchain
              pkgs.cargo-hakari
              pkgs.rustPlatform.cargoSetupHook
            ];
            cargoDeps = pkgs.rustPlatform.importCargoLock { lockFile = ./Cargo.lock; };
            buildPhase = ''
              cargo hakari generate --diff
              cargo hakari manage-deps --dry-run
            '';
            installPhase = "touch $out";
          };
        }
        // rust.checks
        // web.checks
      );

      # `nix run .#gen-types` regenerates the web's wire types into the tree.
      apps = forAllSystems (
        { pkgs, rust, ... }: {
          gen-types = {
            type = "app";
            program = "${
              pkgs.writeShellApplication {
                name = "gen-types";
                text = ''
                  if [ ! -e Cargo.toml ] || [ ! -d crates/nit-types ]; then
                    echo "run from the repo root" >&2
                    exit 1
                  fi
                  install -m644 ${rust.wireTypes} web/src/api/types.gen.ts
                  install -m644 ${rust.documentTypes} web/src/api/document.gen.ts
                  echo "wrote web/src/api/types.gen.ts and web/src/api/document.gen.ts"
                '';
              }
            }/bin/gen-types";
          };

          gen-wasm = {
            type = "app";
            program = "${rust.genWasm}/bin/gen-wasm";
          };

          release-check = {
            type = "app";
            program = "${
              pkgs.writeShellApplication {
                name = "release-check";
                runtimeInputs = [
                  pkgs.git
                  pkgs.taplo
                ];
                text = builtins.readFile ./release/check.sh;
              }
            }/bin/release-check";
          };
          bump-oasdiff = {
            type = "app";
            program = "${
              pkgs.writeShellApplication {
                name = "bump-oasdiff";
                runtimeInputs = [
                  pkgs.curl
                  pkgs.git
                  pkgs.jq
                ];
                text = builtins.readFile ./release/bump-oasdiff.sh;
              }
            }/bin/bump-oasdiff";
          };
        }
      );

      homeManagerModules.default = import ./home-manager.nix self;

      # `nix fmt` = the same whole-tree treefmt the devShell runs,
      # self-contained (formatters on PATH without entering the shell).
      formatter = forAllSystems (
        { pkgs, ... }:
        pkgs.writeShellApplication {
          name = "treefmt";
          runtimeInputs = with pkgs; [
            treefmt
            rustfmt
            nixfmt
            prettier
            shfmt
            taplo
          ];
          text = ''exec treefmt "$@"'';
        }
      );
    };
}
