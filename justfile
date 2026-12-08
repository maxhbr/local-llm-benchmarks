# List available recipes.
default:
    @just --list

# Regenerate the benchmarks.*.toml configs from the configured endpoints.
tomls *args:
    ./scripts/benchmarks.toml.update.sh {{ args }}

# Run the benchmarks described by a TOML config, e.g. `just run benchmarks.4000.toml`.
run toml *args:
    nix run .# -- --conf {{ toml }} {{ args }}

# Regenerate derived files under benchmarks/ and serve them over HTTP.
serve *args:
    ./scripts/benchmarks.update.sh {{ args }}

# Commit benchmarks/, sync with origin/main, and push.
push *message="Update benchmarks":
    git add benchmarks/
    -git commit -m "{{ message }}"
    git fetch origin
    git merge origin/main
    git push origin HEAD:main
