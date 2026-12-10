"""Small depth-first branch-and-bound; Gurobi solves continuous LPs only.

All variables in this formulation originally have integer domains. Python owns
branching, bounds and the incumbent. This is intentionally not a production MIP
solver: no cuts, primal heuristics, warm starts or parallel tree search.
"""
from importlib import import_module
import math
from time import perf_counter

from .check import check_solution, make_solution
from .model import build_model, extract_solution
from .schema import Result, SolverInfo

LP_SETTINGS = {"Method": 1, "Presolve": 0, "Threads": 1,
               "FeasibilityTol": 1e-7, "OptimalityTol": 1e-7}
INTEGER_TOLERANCE = 1e-6
BOUND_TOLERANCE = 1e-7


def _search(s, gp, model, groups, deadline, *, node_limit=None):
    """Return a checked incumbent and a bound valid for the entire open tree."""
    incumbent = make_solution(s, {})  # Known feasible: no production, carry shortages.
    validation = check_solution(s, incumbent)
    if not validation.valid:
        raise ValueError("Zero-production seed failed independent validation")
    # Each entry is (inherited lower bound, tuple of variable-bound changes).
    # Zero is a valid initial bound because all backlog variables are nonnegative.
    pending = [(0.0, ())]
    nodes = 0
    root_bound = None
    termination, code = "OPTIMAL", gp.GRB.OPTIMAL
    while pending:
        bound, changes = pending.pop()
        if bound >= incumbent.objective - BOUND_TOLERANCE:
            continue
        remaining = deadline - perf_counter()
        if remaining <= 0 or (node_limit is not None and nodes >= node_limit):
            pending.append((bound, changes))
            termination, code = ("TIME_LIMIT", gp.GRB.TIME_LIMIT) if remaining <= 0 else ("NODE_LIMIT", gp.GRB.NODE_LIMIT)
            break
        with model.copy() as lp:
            variables = lp.getVars()
            for index, direction, value in changes:
                if direction == "upper":
                    variables[index].UB = min(variables[index].UB, value)
                else:
                    variables[index].LB = max(variables[index].LB, value)
            # Time already spent constructing this node counts against the budget.
            remaining = deadline - perf_counter()
            if remaining <= 0:
                pending.append((bound, changes))
                termination, code = "TIME_LIMIT", gp.GRB.TIME_LIMIT
                break
            lp.setParam("TimeLimit", remaining)
            lp.optimize()
            nodes += 1
            if lp.Status == gp.GRB.INFEASIBLE:
                if not changes:
                    raise ValueError("Root LP infeasible despite a checked feasible seed")
                continue
            if lp.Status != gp.GRB.OPTIMAL:
                if lp.Status in (gp.GRB.TIME_LIMIT, gp.GRB.INTERRUPTED, gp.GRB.ITERATION_LIMIT):
                    # An unfinished LP's primal objective is NOT a lower bound.
                    pending.append((bound, changes))
                    termination = "TIME_LIMIT" if lp.Status == gp.GRB.TIME_LIMIT else "LP_INTERRUPTED"
                    code = lp.Status
                    break
                raise ValueError(f"LP subproblem ended unexpectedly with status {lp.Status}")
            objective = float(lp.ObjVal)
            if not math.isfinite(objective) or objective < bound - BOUND_TOLERANCE:
                raise ValueError("LP objective disagrees with its inherited lower bound")
            bound = max(bound, objective)
            if not changes:
                root_bound = bound
            if bound >= incumbent.objective - BOUND_TOLERANCE:
                continue
            values = [float(v.X) for v in variables]
            if not all(math.isfinite(v) for v in values):
                raise ValueError("LP returned non-finite decisions")
            fractional = next((i for i, v in enumerate(values)
                               if abs(v - round(v)) > INTEGER_TOLERANCE), None)
            if fractional is None:
                candidate = extract_solution(s, groups, values)
                report = check_solution(s, candidate)
                if not report.valid or abs(candidate.objective - objective) > BOUND_TOLERANCE:
                    raise ValueError("Integer LP candidate failed independent feasibility/objective validation")
                if candidate.objective < incumbent.objective:
                    incumbent = candidate
                continue
            value = values[fractional]
            # Stack: explore the <= floor branch first, then the >= ceil branch.
            pending.append((bound, changes + ((fractional, "lower", math.ceil(value)),)))
            pending.append((bound, changes + ((fractional, "upper", math.floor(value)),)))
    # Incumbent updates can also make pending siblings redundant at a limit.
    live = [bound for bound, _ in pending if bound < incumbent.objective - BOUND_TOLERANCE]
    if not live:
        termination, code = "OPTIMAL", gp.GRB.OPTIMAL
    bound = min([float(incumbent.objective), *live])
    return incumbent, bound, root_bound, nodes, len(live), termination, code


def solve_branch_and_bound(s, time_limit=10, *, node_limit=None):
    """Search budget includes setup/node work, checked between operations.

    Each LP receives only the remaining time. Licensing and model construction
    are not interruptible, so this is not a hard end-to-end wall-clock deadline.
    node_limit is an optional direct-Python search guard, not a Gurobi MIP option.
    """
    if node_limit is not None and (type(node_limit) is not int or node_limit < 0):
        raise ValueError("Node limit must be a nonnegative integer")
    started = perf_counter()
    settings = {**LP_SETTINGS, "TimeLimit": time_limit, "IntegralityTolerance": INTEGER_TOLERANCE}
    if node_limit is not None:
        settings["SearchNodeLimit"] = node_limit
    common = dict(input=s.model_copy(deep=True), algorithm="branch_and_bound", settings=settings)
    try:
        gp = import_module("gurobipy")
    except ImportError:
        return Result(**common, status="solver_unavailable", error="Gurobi is required for LP subproblems; greedy planning remains available.")
    initialized = False
    try:
        with gp.Env(empty=True) as env:
            env.setParam("OutputFlag", 0)
            env.start()
            initialized = True
            with gp.Model("capacity_lp", env=env) as model:
                for name, value in LP_SETTINGS.items():
                    model.setParam(name, value)
                groups = build_model(s, gp, model, continuous=True)
                candidate, bound, root, nodes, open_nodes, termination, code = _search(
                    s, gp, model, groups, started + time_limit, node_limit=node_limit)
                info = SolverInfo(version=".".join(map(str, gp.gurobi.version())), termination=termination,
                                  termination_code=code, raw_objective=float(candidate.objective), objective_bound=bound,
                                  relative_gap=(candidate.objective - bound) / candidate.objective if candidate.objective else 0.0,
                                  solve_runtime_seconds=perf_counter() - started,
                                  root_relaxation_objective=root, nodes_explored=nodes, open_nodes=open_nodes)
                return Result(**common, status="optimal" if termination == "OPTIMAL" else "feasible",
                              solver=info, solution=candidate, validation=check_solution(s, candidate))
    except gp.GurobiError as exc:
        status = "solver_unavailable" if not initialized or exc.errno == 10009 else "solver_error"
        return Result(**common, status=status, error=f"Gurobi LP error {exc.errno}; check the local installation/license and model limits.")
    except ValueError as exc:
        return Result(**common, status="solver_error", error=str(exc))
