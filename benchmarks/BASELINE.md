# Baseline

Measured on the committed `dist/index.js` of `origin/main` (3477d60), **before any optimization**.
Apple M1 Max (10 cores), Node v26.14.0, macOS. Indicative only: absolute numbers depend on the machine, CI runners
are slower and noisier. The output digests in `digests.json` are what gate behavior, not these numbers.

Wall time is the median of 5 runs (3 from 100k, 2 for 250k) after one warmup, peak RSS is the median of the runs.
Reproduce with `npm run bench` (see [README](README.md)).

## Findings

1. **Path resolution dominates at scale.** `many-classes` (failures across 2,000 distinct classes, resolved against a
   source tree) takes **~26 s wall and ~96 s CPU at 100k tests**, against 0.6–2.5 s for every other scenario of the
   same size. `resolvePath` runs one `glob(**/<Name>.*)` over the whole workspace per distinct file, and the main
   thread is ~70% idle waiting for the directory walks.
2. **The action fails on huge suites.** At 250k tests with `include_passed` (`all-in`), five of the six scenarios
   end with `Maximum call stack size exceeded` and publish nothing: `globalAnnotations.push(...annotations)` in
   `parseSuite` spreads one argument per annotation. These cases are listed as `knownCrashes` in
   `digests.json`, they are not behavior to preserve.
3. **`annotations_limit` makes the parse quadratic.** `fail-heavy` at 100k takes 1.9 s by default and 4.7 s with a
   (never reached) limit set, as the limit bookkeeping re-filters the annotations repeatedly (`limited` rows).
4. **XML parsing is not the bottleneck, memory is the cost.** At 100k tests the parser (`xml-js`, plus the
   `JSON.stringify`/`JSON.parse` round trip) is roughly 10% of the CPU profile. Peak RSS is 150–790 MB for 100k tests
   and up to ~1.2–1.4 GB at 250k (`fail-heavy`, `many-classes`): the whole tree and all annotations are held at once.
5. **Synchronous log output is ~25% of `fail-heavy`**: one `core.info` per annotation, twice (parser and annotator),
   plus two `fs.existsSync` calls per annotation (~5%).

## 1k / 10k / 100k

| scenario | size | inputs | wall (median, min–max) | peak RSS | CPU | exit |
|---|---|---|---|---|---|---|
| pass-heavy | 1k | default | 0.12s (0.11s–0.12s) | 94 MB | 0.15s | ok |
| pass-heavy | 1k | all-in | 0.15s (0.14s–0.22s) | 106 MB | 0.18s | ok |
| pass-heavy | 10k | default | 0.17s (0.17s–0.18s) | 118 MB | 0.22s | ok |
| pass-heavy | 10k | all-in | 0.32s (0.28s–0.42s) | 168 MB | 0.41s | ok |
| pass-heavy | 100k | default | 0.61s (0.59s–0.62s) | 330 MB | 0.94s | ok |
| pass-heavy | 100k | all-in | 1.33s (1.27s–1.33s) | 580 MB | 1.92s | ok |
| fail-heavy | 1k | default | 0.19s (0.18s–0.20s) | 110 MB | 0.25s | ok |
| fail-heavy | 1k | all-in | 0.20s (0.19s–0.20s) | 121 MB | 0.28s | ok |
| fail-heavy | 10k | default | 0.39s (0.38s–0.45s) | 178 MB | 0.53s | ok |
| fail-heavy | 10k | all-in | 0.49s (0.45s–0.56s) | 210 MB | 0.66s | ok |
| fail-heavy | 100k | default | 1.90s (1.89s–2.05s) | 598 MB | 2.34s | ok |
| fail-heavy | 100k | all-in | 2.46s (2.24s–2.53s) | 664 MB | 3.11s | ok |
| many-classes | 1k | default | 0.22s (0.22s–0.29s) | 116 MB | 0.43s | ok |
| many-classes | 1k | all-in | 0.24s (0.24s–0.38s) | 131 MB | 0.47s | ok |
| many-classes | 10k | default | 4.55s (4.13s–5.25s) | 238 MB | 15.73s | ok |
| many-classes | 10k | all-in | 4.60s (4.52s–4.69s) | 254 MB | 16.94s | ok |
| many-classes | 100k | default | 26.07s (25.17s–33.98s) | 614 MB | 96.36s | ok |
| many-classes | 100k | all-in | 27.09s (25.83s–27.85s) | 789 MB | 94.42s | ok |
| many-files | 1k | default | 0.14s (0.14s–0.14s) | 100 MB | 0.16s | ok |
| many-files | 1k | all-in | 0.14s (0.14s–0.15s) | 105 MB | 0.19s | ok |
| many-files | 10k | default | 0.21s (0.21s–0.22s) | 108 MB | 0.28s | ok |
| many-files | 10k | all-in | 0.30s (0.30s–0.33s) | 147 MB | 0.42s | ok |
| many-files | 100k | default | 0.72s (0.71s–0.72s) | 150 MB | 0.87s | ok |
| many-files | 100k | all-in | 1.50s (1.47s–1.52s) | 381 MB | 1.93s | ok |
| retries | 1k | default | 0.12s (0.12s–0.13s) | 95 MB | 0.16s | ok |
| retries | 1k | all-in | 0.15s (0.15s–0.16s) | 105 MB | 0.18s | ok |
| retries | 10k | default | 0.23s (0.22s–0.24s) | 140 MB | 0.30s | ok |
| retries | 10k | all-in | 0.30s (0.29s–0.32s) | 184 MB | 0.43s | ok |
| retries | 100k | default | 0.82s (0.81s–0.82s) | 364 MB | 1.15s | ok |
| retries | 100k | all-in | 1.44s (1.40s–1.44s) | 532 MB | 2.12s | ok |
| big-output | 1k | default | 0.19s (0.18s–0.19s) | 134 MB | 0.24s | ok |
| big-output | 1k | all-in | 0.22s (0.22s–0.25s) | 150 MB | 0.27s | ok |
| big-output | 10k | default | 0.22s (0.22s–0.23s) | 164 MB | 0.29s | ok |
| big-output | 10k | all-in | 0.33s (0.32s–0.33s) | 225 MB | 0.46s | ok |
| big-output | 100k | default | 0.72s (0.72s–0.73s) | 508 MB | 0.91s | ok |
| big-output | 100k | all-in | 1.53s (1.46s–1.55s) | 598 MB | 2.08s | ok |

## `annotations_limit` set (`limited`)

| scenario | size | inputs | wall (median, min–max) | peak RSS | CPU | exit |
|---|---|---|---|---|---|---|
| fail-heavy | 1k | limited | 0.74s (0.62s–0.81s) | 114 MB | 0.37s | ok |
| fail-heavy | 10k | limited | 1.62s (0.97s–1.81s) | 199 MB | 0.79s | ok |
| fail-heavy | 100k | limited | 4.70s (4.63s–5.18s) | 627 MB | 5.16s | ok |
| many-files | 1k | limited | 0.14s (0.14s–0.17s) | 100 MB | 0.17s | ok |
| many-files | 10k | limited | 0.25s (0.23s–0.27s) | 110 MB | 0.32s | ok |
| many-files | 100k | limited | 0.84s (0.82s–0.84s) | 151 MB | 1.00s | ok |
| retries | 1k | limited | 0.12s (0.12s–0.14s) | 95 MB | 0.16s | ok |
| retries | 10k | limited | 0.23s (0.23s–0.24s) | 140 MB | 0.31s | ok |
| retries | 100k | limited | 1.24s (1.20s–1.35s) | 366 MB | 1.64s | ok |

## 250k stress probe

| scenario | size | inputs | wall (median, min–max) | peak RSS | CPU | exit |
|---|---|---|---|---|---|---|
| pass-heavy | 250k | default | 1.31s (1.19s–1.43s) | 561 MB | 1.78s | ok |
| pass-heavy | 250k | all-in | 2.27s (2.11s–2.43s) | 722 MB | 2.94s | **exit 1** |
| fail-heavy | 250k | default | 3.75s (3.68s–3.83s) | 1133 MB | 4.83s | ok |
| fail-heavy | 250k | all-in | 3.16s (3.05s–3.27s) | 1191 MB | 4.19s | **exit 1** |
| many-classes | 250k | default | 39.91s (28.36s–51.46s) | 1195 MB | 96.18s | ok |
| many-classes | 250k | all-in | 27.11s (26.91s–27.31s) | 1432 MB | 105.17s | **exit 1** |
| many-files | 250k | default | 1.48s (1.47s–1.48s) | 191 MB | 1.69s | ok |
| many-files | 250k | all-in | 3.04s (3.00s–3.07s) | 743 MB | 3.91s | ok |
| retries | 250k | default | 1.77s (1.76s–1.77s) | 610 MB | 2.45s | ok |
| retries | 250k | all-in | 2.22s (2.19s–2.25s) | 763 MB | 2.99s | **exit 1** |
| big-output | 250k | default | 1.24s (1.22s–1.26s) | 651 MB | 1.68s | ok |
| big-output | 250k | all-in | 2.26s (2.22s–2.30s) | 784 MB | 2.85s | **exit 1** |
