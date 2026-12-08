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
