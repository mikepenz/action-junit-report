# Pressure benchmarks

Runs the **built action** (`dist/index.js`) against generated JUnit fixtures and records, per case:

- wall time, peak RSS and CPU (median of N runs, plus min/max)
- a **behavior digest**: sha256 over stdout, the `GITHUB_OUTPUT` file, the step summary and every request the
  action sent to the (mocked) GitHub API, in order. Temp paths, the repo location and the random file-command
  delimiter are normalized, so digests are machine independent.

The digests (`digests.json`) are the exact-behavior gate for performance work: an optimization must keep every
digest identical. The numbers in `BASELINE.md` are indicative only (one machine, one Node version).

## Usage

```sh
npm run build && npm run package           # the bench runs dist/index.js
npm run bench                              # 1k, 10k, 100k x all scenarios x both input profiles
npm run bench -- --sizes 1k,10k --scenarios fail-heavy,many-classes --runs 3
npm run bench -- --compare benchmarks/digests.json     # exit 1 if any output changed
npm run bench -- --label after --baseline benchmarks/results/before.json   # adds delta columns
npm run bench -- --sizes 100k --scenarios fail-heavy --profile   # one run with --cpu-prof/--heap-prof
node benchmarks/profile-summary.mjs benchmarks/profiles/<case>   # top self-time functions
```

| flag | meaning |
|---|---|
| `--sizes` | `1k,10k,100k` (default), `250k` is opt-in |
| `--scenarios` | see `scenarios.mjs` (default: all) |
| `--profiles` | input profiles: `default`, `all-in`, `limited` (default: all, `limited` only runs where it applies) |
| `--runs`, `--warmup` | measured runs (default 5, 3 from 100k) and warmup runs (default 1) |
| `--entry <file>` | benchmark another bundle (it needs `package.json` and `sourcemap-register.cjs` of `dist/` next to it) |
| `--versus <file>` | run another bundle alternately with `--entry` for every case (same noise for both), compare time, CPU, RSS and require identical outputs. Use it on a busy machine |
| `--label <name>` | results go to `benchmarks/results/<name>.json` |
| `--baseline <file>` | a results file to show deltas against |
| `--compare <file>` | a digests file, any mismatch (or unstable output) exits with 1 |
| `--update-digests` | write the digests of this run into `benchmarks/digests.json` |
| `--profile` | one run per case with the V8 CPU and heap profiler |
| `--summary-file` | append the markdown table to a file (used by the workflow) |

Fixtures are generated on first use into `benchmarks/.fixtures/` (deterministic, seeded; regenerated when
`scenarios.mjs` changes). Results and profiles are git-ignored.

## A/B against another build

```sh
mkdir -p "$TMPDIR/main-dist" && cp dist/package.json dist/sourcemap-register.cjs "$TMPDIR/main-dist/"
git show origin/main:dist/index.js > "$TMPDIR/main-dist/index.js"
npm run bench -- --entry "$TMPDIR/main-dist/index.js" --label main
npm run bench -- --label branch --baseline benchmarks/results/main.json --compare benchmarks/digests.json
```

## Scenarios

| scenario | stresses |
|---|---|
| `pass-heavy` | XML parsing of a big, mostly passing report |
| `fail-heavy` | 30% failures: annotation creation, file/line resolution, logging, check requests |
| `many-classes` | failures across thousands of classes resolved against a generated source tree (path globbing) |
| `many-files` | many report files with nested suites |
| `retries` | `check_retries`, surefire `flakyFailure`/`rerunFailure` |
| `big-output` | a few failures with multi-MB output (memory) |
| `captured-output` | large `<system-out>`, `<system-err>` and `<properties>`, which the action does not read |
| `surefire-like` | the shape of real Maven Surefire reports: 848 files of ~250 KB at 100k tests, almost all properties and output (~220 MB) |

Each runs with these input profiles, because the inputs change which code runs: `default` (the action defaults),
`all-in` (`include_passed`, `detailed_summary`, `flaky_summary`, `check_retries`, `failed_summary_logs`,
`include_time_in_summary`, `comment`) and `limited` (a high `annotations_limit`, exercises the limit bookkeeping,
only for `fail-heavy`, `many-files` and `retries`).

To add a scenario, add an entry to `SCENARIOS` in `scenarios.mjs` (write fixtures into `dir`, return the action
inputs), run it, and `--update-digests` for the new keys.

## Notes

- The `::debug::Matched file:` log lines are left out of the stdout digest: glob returns candidates in a
  non-deterministic order, and the resolved path (which is covered) does not depend on it.
- Digests must be identical across the runs of a case; the runner flags (and fails on) unstable outputs.
- The child gets a clean environment: no real `GITHUB_*` variables, summary or token leak in.
- `maxRSS` is read from `process.resourceUsage()` (kilobytes, verified against `/usr/bin/time -l`).
- Digests only change legitimately with a deliberate behavior change: review the diff, then `--update-digests`.
