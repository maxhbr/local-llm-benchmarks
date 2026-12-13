{
  description = "Local LLM Benchmarks - unified runners for aider, llama-benchy, terminal-bench, tool-eval-bench, agent_bench and llmprobe";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/e9a7635a57597d9754eccebdfc7045e6c8600e6b";

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      lib = pkgs.lib;

      pyEnv = pkgs.python3.withPackages (ps: with ps; [ openai pydantic ]);

      # Interpreter for the dashboard dev server (nix run .#serve).
      servePython = pkgs.python3.withPackages (ps: with ps; [ aiohttp watchfiles ]);

      # Sources used by the bash drivers.  We assemble a tiny derivation
      # that contains the shell scripts plus lib/ and the python script,
      # so the wrappers below can reference stable paths in the store.
      src = pkgs.runCommand "local-llm-benchmarks-src" { } ''
        mkdir -p $out/lib $out/scripts
        cp ${./lib/common.sh}                            $out/lib/common.sh
        cp ${./lib/llmprobe_report.py}                   $out/lib/llmprobe_report.py
        cp ${./scripts/aider-polyglot-benchmarks.sh}     $out/scripts/aider-polyglot-benchmarks.sh
        cp ${./scripts/llama-benchy-benchmarks.sh}       $out/scripts/llama-benchy-benchmarks.sh
        cp ${./scripts/terminal-bench-benchmarks.sh}     $out/scripts/terminal-bench-benchmarks.sh
        cp ${./scripts/tool-eval-bench-benchmarks.sh}    $out/scripts/tool-eval-bench-benchmarks.sh
        cp ${./scripts/agent_bench.py}                   $out/scripts/agent_bench.py
        cp ${./scripts/llmprobe_bench.py}                $out/scripts/llmprobe_bench.py
        cp ${./scripts/run_benchmarks.py}                $out/scripts/run_benchmarks.py
        chmod +x $out/scripts/*.sh $out/scripts/*.py
      '';

      commonRuntime = with pkgs; [ bash coreutils curl jq git ];

      # llama-benchy installs pre-built wheels (numpy, tokenizers, ...) that
      # need libstdc++ and libz from a stable LD path.  Export the same
      # path the devShell uses so the wrappers work outside `nix develop`.
      benchLdLibraryPath = lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib pkgs.zlib ];

      # Wrap a bash benchmark script with the right PATH.  Each script
      # uses its own $SCRIPT_DIR to locate ../lib/common.sh; we point it at
      # the shared src/ derivation above.
      mkBenchScript = { name, srcFile, runtimeInputs }:
        pkgs.writeShellApplication {
          inherit name;
          runtimeInputs = runtimeInputs ++ commonRuntime;
          text = ''
            export LD_LIBRARY_PATH=${benchLdLibraryPath}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
            exec ${pkgs.bash}/bin/bash ${src}/scripts/${srcFile} "$@"
          '';
        };

      aider-bench = mkBenchScript {
        name = "aider-bench";
        srcFile = "aider-polyglot-benchmarks.sh";
        runtimeInputs = with pkgs; [ podman docker ];
      };

      llama-benchy-bench = mkBenchScript {
        name = "llama-benchy-bench";
        srcFile = "llama-benchy-benchmarks.sh";
        # llama-benchy needs uv + python at runtime to build/run its venv.
        runtimeInputs = with pkgs; [ uv python3 ];
      };

      terminal-bench = mkBenchScript {
        name = "terminal-bench";
        srcFile = "terminal-bench-benchmarks.sh";
        runtimeInputs = with pkgs; [ uv python3 ];
      };

      # tool-eval-bench: agentic tool-call quality benchmark (69 scenarios) +
      # integrated llama-bench-style throughput.  Installs/upgrades the tool via
      # `uv tool install` at runtime, so it needs uv + python3 like terminal-bench.
      tool-eval-bench-bench = mkBenchScript {
        name = "tool-eval-bench-bench";
        srcFile = "tool-eval-bench-benchmarks.sh";
        runtimeInputs = with pkgs; [ uv python3 ];
      };

      agent-bench = pkgs.writeShellApplication {
        name = "agent-bench";
        runtimeInputs = commonRuntime;
        text = ''
          exec ${pyEnv}/bin/python ${src}/scripts/agent_bench.py "$@"
        '';
      };

      # The driver installs the pinned npm release into work/ on first use.
      llmprobe-bench = pkgs.writeShellApplication {
        name = "llmprobe-bench";
        runtimeInputs = commonRuntime ++ [ pkgs.nodejs_24 ];
        text = ''
          exec ${pkgs.python3}/bin/python3 ${src}/scripts/llmprobe_bench.py "$@"
        '';
      };

      # Single entrypoint: reads a TOML matrix and dispatches to the
      # per-benchmark wrappers.  Needs python3 >= 3.11 for stdlib `tomllib`.
      run-benchmarks = pkgs.writeShellApplication {
        name = "run-benchmarks";
        runtimeInputs = commonRuntime ++ [
          pkgs.python3
          aider-bench
          llama-benchy-bench
          terminal-bench
          tool-eval-bench-bench
          agent-bench
          llmprobe-bench
        ];
        text = ''
          exec ${pkgs.python3}/bin/python3 ${src}/scripts/run_benchmarks.py "$@"
        '';
      };
      # Dashboard dev server: regenerates derived files under benchmarks/
      # whenever inputs change and serves the app/ frontend (falling back to
      # benchmarks/ for data files) with SSE live reload.  Prefers the working
      # tree's app/ when run from a checkout, so edited assets show up without
      # rebuilding the flake.
      # Dashboard frontend (app/: index.html, styles.css, overview.js, later
      # js/ modules).  Copied into the store so `nix run .#serve` works without
      # a checkout; tests/ and scripts/ keep using the working tree.
      appSrc = pkgs.runCommand "local-llm-benchmarks-app" { } ''
        mkdir -p $out
        cp -r ${./app}/. $out/
        chmod -R u+w $out
        chmod +x $out/server.py
      '';

      serve = pkgs.writeShellApplication {
        name = "serve";
        runtimeInputs = [ servePython pkgs.bash ];
        text = ''
          exec ${servePython}/bin/python ${appSrc}/server.py "$@"
        '';
      };
    in
    {
      packages.${system} = {
        inherit aider-bench llama-benchy-bench terminal-bench tool-eval-bench-bench agent-bench llmprobe-bench run-benchmarks serve;
        default = run-benchmarks;
      };

      apps.${system} = {
        aider-bench        = { type = "app"; program = "${aider-bench}/bin/aider-bench"; };
        llama-benchy-bench = { type = "app"; program = "${llama-benchy-bench}/bin/llama-benchy-bench"; };
        terminal-bench     = { type = "app"; program = "${terminal-bench}/bin/terminal-bench"; };
        tool-eval-bench-bench = { type = "app"; program = "${tool-eval-bench-bench}/bin/tool-eval-bench-bench"; };
        agent-bench        = { type = "app"; program = "${agent-bench}/bin/agent-bench"; };
        llmprobe-bench     = { type = "app"; program = "${llmprobe-bench}/bin/llmprobe-bench"; };
        run-benchmarks     = { type = "app"; program = "${run-benchmarks}/bin/run-benchmarks"; };
        serve              = { type = "app"; program = "${serve}/bin/serve"; };
        default            = { type = "app"; program = "${run-benchmarks}/bin/run-benchmarks"; };
      };

      devShells.${system}.default = pkgs.mkShell {
        packages = commonRuntime ++ (with pkgs; [
          uv
          python3
          pyEnv
          podman
          docker
          entr
          nodejs_24
        ]);
        # llama-benchy installs pre-built wheels (numpy, tokenizers, ...) that
        # need libstdc++ and libz from a stable LD path.
        shellHook = ''
          export LD_LIBRARY_PATH=${benchLdLibraryPath}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
        '';
      };
    };
}
