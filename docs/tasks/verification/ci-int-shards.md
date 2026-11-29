# Verification — `test:int` runs as three shards (INT1/INT2/INT3)

Scope: `.github/workflows/ci.yml` (the `integration` matrix, and `verify`
losing the single `test:int` step) and `package.json` (`test:int:1|2|3`).

## The shape of the change

The integration suite used to be one step inside `verify`, a 20-minute job that
also ran lint, typecheck, unit tests, build and `prisma:validate`. With 54
integration files that boot real containers it outgrew the timeout and failed
as a block, taking the other gates' verdict down with it.

It is now its own job with a three-way matrix, and the group definitions live
in `package.json` so CI and a laptop run the same thing:

```
test:int:1  vitest run --config ./vitest.config.int.ts --shard=1/3
test:int:2  vitest run --config ./vitest.config.int.ts --shard=2/3
test:int:3  vitest run --config ./vitest.config.int.ts --shard=3/3
```

The shard boundary is Vitest's own, over the `**/*.int-spec.ts` file set — no
hand-maintained list to drift from the config.

## What was checked, and how

### 1. The workflow parses, and has the shape claimed

```python
yaml.safe_load(open(".github/workflows/ci.yml"))
```

`jobs` = `['verify', 'integration', 'e2e']`.

| job | timeout | matrix |
| --- | --- | --- |
| `verify` | 20 | — (steps end at `prisma:validate`; no `test:int` step) |
| `integration` | 25 | `INT1/1`, `INT2/2`, `INT3/3` |
| `e2e` | 30 | — |

`integration`'s steps: checkout, setup-node, `npm ci`, `prisma:generate`,
`npm run test:int:${{ matrix.shard }}` — the install and the generated Prisma
clients are per-job because a matrix leg is its own runner.

### 2. The three groups partition the suite

```
npx vitest list --config ./vitest.config.int.ts --shard=<n>/3
```

| group | files |
| --- | --- |
| 1/3 | 18 |
| 2/3 | 18 |
| 3/3 | 18 |

Union of the three lists: **54** files (the count `**/*.int-spec.ts` finds).
Files appearing in more than one list: **0**. So no test is dropped and none
runs twice.

### 3. All three groups pass

Run sequentially, the way three separate CI runners would:

| group | files | tests | duration | exit |
| --- | --- | --- | --- | --- |
| `npm run test:int:1` | 18 passed | 110 passed | 203s | **0** |
| `npm run test:int:2` | 18 passed | 99 passed | 144s | **0** |
| `npm run test:int:3` | 18 passed | 89 passed | 88s | **0** |

298 tests in total, none skipped, none failed.

Each leg is minutes, not the tens of minutes the single step needed, so the
25-minute job budget has real headroom.

### 4. Why the first attempt looked red

The first run started shards 2 and 3 **at the same time** on this 4-core
machine while the `bkdash` kind cluster was up. Five suites failed to start
with `Log message "Server startup complete" not received after 30000ms` — a
Testcontainers wait strategy timing out under contention, not a test
assertion. Re-run one after the other, both legs are 18/18 green (the table
above). GitHub's matrix legs each get their own runner, so the contention that
produced those five failures is a property of this laptop, not of the workflow.

## Not checked

- The workflow has not run on GitHub: it triggers on `pull_request`, and this
  work is committed straight to `main` per the project's instruction. What is
  proven here is the command each leg runs and that it is green locally.
- `verify` and `e2e` were not re-run: their steps are unchanged apart from the
  removed `test:int` step, and this change touches no application code.
