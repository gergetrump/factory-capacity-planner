# Factory Capacity Planner

A small local planning tool: **what should each manufacturing cell produce in each shift when capacity and operators are limited?** A Python/Gurobi MILP minimizes overdue demand, and a React page explores synthetic equipment-outage scenarios. A deterministic greedy planner provides a feasible comparison.

This is aggregate production allocation with fictional data. It is not a Tesla system or a detailed machine schedule. Backlog is the **only** optimized measure; inventory and cell activity are descriptive.

![Local planner dashboard](docs/screenshot-desktop.png)

## Run locally

Verified on Linux x86_64 with Python 3.12, Gurobi 14.0.0 and Node 24. A usable local Gurobi license is needed for optimization. The bundled small models solved successfully in the implementation environment; that does not establish license availability on another machine.

```bash
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.lock
.venv/bin/python -m pip install -e . --no-deps
.venv/bin/planner solve --example tiny --output artifacts/tiny.json
.venv/bin/planner check artifacts/tiny.json
```

A successful tiny solve has `status: "optimal"`, objective `0` and a valid independent check. If the solver is unavailable, the JSON result reports it explicitly. Greedy runs and core tests do not initialize Gurobi:

```bash
.venv/bin/planner solve --example lookahead --algorithm greedy --output artifacts/greedy.json
.venv/bin/planner example base --output artifacts/input.json
.venv/bin/planner validate artifacts/input.json
```

Start the API in one terminal and the frontend in another:

```bash
.venv/bin/uvicorn capacity_planner.api:app --host 127.0.0.1 --port 8011 --workers 1
```

```bash
cd frontend
npm ci
npm run dev -- --host 127.0.0.1 --port 5173
```

Open **http://127.0.0.1:5173 on that machine**. The Vite proxy forwards `/api` to port 8011. When running on Homeserver, use an SSH tunnel or your existing development port forwarding; for example, replace the hostname below with your SSH destination:

```bash
ssh -N -L 5173:127.0.0.1:5173 user@YOUR_HOMESERVER
```

Then visit http://127.0.0.1:5173 on the device holding that tunnel. No public deployment or hosted solver service is included.

## Demonstration

1. Select the base example and run both methods on the original input.
2. Apply a C3 outage in shifts 5–6 and run the edited input. The optimizer can prepare stock ahead of the outage; greedy does not plan ahead.
3. Extend the C3 outage to the whole horizon. Product P4 loses its only eligible cell, so some backlog is unavoidable.
4. Select the tiny lookahead example to explain the optimizer/greedy difference without a large table. Select **Crew-limited production** and **Custom branch-and-bound** for a small fractional-relaxation example; inspect its root bound and node counts in method details.
5. Inspect the allocation, stock, resources and solver details. Export a result and check its included input using `planner check`.

The scenario panel displays product–cell compatibility and processing minutes per unit, alongside each cell's crew requirement. An outage changes available machine time without changing compatibility. Results distinguish accumulated inventory (end-of-shift stock summed across products and shifts, in unit-shifts) from peak inventory (the largest total stock at any shift end, in units). Both inventory measures are descriptive, not minimized.

Use the method comparison on identical inputs. Changes in inventory or active cells are **not efficiency improvements** because those measures are not minimized. Edits after a run make its displayed input stale; saved results always contain the snapshot actually solved.

## CLI

```bash
.venv/bin/planner solve --example base --algorithm gurobi --outage-cell C3 --outage-start 5 --outage-end 6 --output artifacts/outage.json
.venv/bin/planner solve --input artifacts/input.json --algorithm greedy --output artifacts/reference.json
.venv/bin/planner check artifacts/outage.json
```

`planner check` verifies feasibility, objective arithmetic and metrics. It does **not** independently certify optimality or authenticate externally edited solver metadata. A solve time limit defaults to 10 seconds (`--time-limit 1..60`); it is not a hard end-to-end deadline for model construction, licensing or HTTP. A browser timeout does not cancel backend work.

## Tests and results

```bash
.venv/bin/python -m pytest -q -m 'not gurobi'
.venv/bin/python -m pytest -q -m gurobi
.venv/bin/python scripts/record_results.py
cd frontend
npm run build
```

Licensed tests explicitly skip when Gurobi cannot initialize; inspect the test summary. The first command is solver-free and proves no real optimizer execution. The recording script requires actual Gurobi solves, rechecks every plan and writes exact input/result snapshots to [docs/results](docs/results).

Observed primary objectives from the recorded synthetic cases:

| Input | Gurobi backlog unit-shifts | Greedy backlog unit-shifts | Final backlog, Gurobi / greedy |
| --- | ---: | ---: | ---: |
| Base | 0 | 51 | 0 / 3 |
| C3 outage, shifts 5–6 | 0 | 128 | 0 / 20 |
| C3 outage, all ten shifts | 550 | 550 | 100 / 100 |
| Lookahead | 0 | 1 | 0 / 1 |
| Tiny | 0 | 0 | 0 / 0 |

These are small, checked demonstrations, not industrial performance or timing claims. The baseline is intentionally myopic and locally greedy. See [model and results](docs/model-and-results.md) for equations, assumptions, proof examples and interpretation. Runtime observations, settings and actual solver status are stored with the results; equivalent primary-optimal allocations may differ.

The [expanded benchmark report](docs/benchmark-report.md) adds **13 fixed synthetic inputs, three methods and three measured repeats (117 runs)**, including a stronger solver-free dispatch portfolio and cases up to the application ceiling of eight products, six cells and twenty shifts. All 117 plans passed independent feasibility checks. Gurobi proved optimality in 33 runs; six reached the two-second optimization limit with feasible incumbents that were **not proven optimal**. On the largest disrupted case, checked backlog was 13 for Gurobi, 573 for the portfolio and 3,064 for original greedy; the Gurobi lower bound was 0. Runtime tradeoffs and all ties/weaker outcomes are included in the report. These remain synthetic observations on one shared host.

```bash
.venv/bin/python scripts/run_benchmarks.py --output-dir artifacts/my-benchmarks --repeats 3 --time-limit 2
```

Use a fresh output directory. The runner records exact fixtures/source hashes, full checked plans, solver bounds/gaps, statuses/failures, excluded warmups, rotated method order and wall/solver times. The portfolio is a benchmark-only method. The dashboard compares the selected optimizer (native Gurobi or custom branch-and-bound) with greedy; custom branch-and-bound is described below.

Verification on 18 November 2026: 56 Python tests passed, including real Gurobi integration and nine benchmark checks. Earlier implementation verification passed the React/TypeScript production build, a clean wheel installation solving/rechecking the tiny example, and live desktop/mobile checks with exact-input downloads. The [independent implementation review](docs/implementation-review.md) additionally checked 80 enumerated small scenarios and records the resolved findings and verification limits. CI configuration is included; no remote CI run is claimed.

Three [Chromium regression tests](docs/ui-regression-tests.md) also passed locally. They exercise the real React interface with replayed checked HTTP results, including stale snapshots, exact downloads and selected failure handling; they require no solver license. After the browser setup in those notes, run `npm run test:e2e` from `frontend/`. Deliberate stale-label and export-input defects were both detected before restoring the source. CI is configured to run the suite; no remote execution is claimed.

Dependency note (18 November 2026): `npm audit --omit=dev` reports no runtime findings. The full audit flags the development glob tool `picomatch@4.0.7` ([advisory](https://github.com/advisories/GHSA-fc5q-39xc-vjpf)) and its dependency chain. It is used by build/dev tooling, not by the planning API or browser input. The locked toolchain retains this finding; no forced downgrade was applied. Keep the development server on loopback as documented.

## Custom branch-and-bound

A separate Python-managed solver is available through the dashboard optimizer selector, CLI and API:

```bash
.venv/bin/planner solve --example crew_limited --algorithm branch_and_bound --time-limit 10 --output artifacts/custom.json
.venv/bin/planner check artifacts/custom.json
```

Use `"algorithm": "branch_and_bound"` in `/api/solve`. Native `gurobi` remains the default; `greedy` is unchanged. Changing the dashboard optimizer clears saved comparisons without running a solve, so results from different optimizers cannot be mixed. Each comparison uses the selected optimizer and greedy on the same captured input. The custom method requires a Gurobi license for its **continuous LP subproblems**, solved explicitly with dual simplex (`Method=1`) and presolve disabled. Python performs depth-first branching on the first fractional decision, manages open nodes, prunes by LP bounds/infeasibility and checks integer candidates. Every original integer/binary variable is checked, including inventory, backlog and the stock/backlog sign selectors. The model formulation is shared with native Gurobi.

Search starts with a checked zero-production plan, carrying unsatisfied demand as backlog. Results report the root LP objective, number of LP nodes explored, remaining open nodes and a global objective bound/gap. A time-limited incumbent is labeled `feasible`, not `optimal`; an unfinished LP's primal objective is never used as a lower bound. If a zero-backlog seed already proves optimality, no LP is needed and the root LP objective is null. The time budget includes setup and node work and each LP receives the remaining time, but licensing/construction are not interruptible: it is not a hard end-to-end deadline. Direct Python callers may supply `node_limit` to `solve_branch_and_bound` as an optional search guard.

This simple implementation uses no cuts, primal heuristics, warm starts or parallel search and can be much slower than native Gurobi. Existing recorded benchmarks describe native Gurobi and the two earlier heuristics, not this custom method. Small licensed tests compare it with native Gurobi and direct enumeration. A one-shift case with demand 2, two machine minutes, one minute/unit, a two-operator crew and one available operator has root LP backlog 1 (half activation), but integer optimum 2 after branching.

## Small architecture

`schema.py` validates strict integer inputs; `model.py` builds and solves the MILP; `greedy.py` supplies the reference; `check.py` independently recomputes physical constraints and metrics. CLI and API call the same core. The API is synchronous, loopback-only by default, with a nonblocking lock within one server process. There are no job queues, child solver processes or restart-resume promises.

## Development

Developed with substantial assistance from OpenAI Codex for implementation, tests and documentation.
