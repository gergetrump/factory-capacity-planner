"""Custom search correctness; licensed tests use real continuous LP solves."""
from types import SimpleNamespace

from fastapi.testclient import TestClient
import pytest

from capacity_planner import branch_and_bound as bnb
from capacity_planner.api import app
from capacity_planner.check import check_solution, make_solution
from capacity_planner.cli import main
from capacity_planner.examples import load_example
from capacity_planner.model import build_model, solve
from capacity_planner.schema import Result, Scenario
from test_core import tiny_enumeration


def crew_shortage():
    return load_example('crew_limited')


def competing_products():
    # Three machine minutes cannot make both two-minute products. Root LP can
    # make 1.5 units; an integer plan makes at most one, so optimum backlog is 1.
    data = load_example('tiny').model_dump()
    data['cells'] = [{'id': 'C1', 'crew_operators': 1}]
    data['shifts'] = data['shifts'][:1]
    data['shifts'][0]['duration_minutes'] = 3
    data['processing_times'] = [{'product_id': p, 'cell_id': 'C1', 'minutes_per_unit': 2} for p in ['A', 'B']]
    data['capacity'] = [{'cell_id': 'C1', 'shift_id': 'T1', 'available_machine_minutes': 3}]
    data['demand'] = [{'product_id': p, 'shift_id': 'T1', 'due_units': 1} for p in ['A', 'B']]
    return Scenario.model_validate(data)


@pytest.fixture
def gp():
    module = pytest.importorskip('gurobipy')
    try:
        with module.Env(empty=True) as env:
            env.setParam('OutputFlag', 0)
            env.start()
    except module.GurobiError:
        pytest.skip('A local Gurobi license is unavailable')
    return module


@pytest.mark.gurobi
def test_fractional_crew_branches_and_lp_subproblems_are_continuous(gp, monkeypatch):
    calls = []
    optimize = gp.Model.optimize
    def continuous_only(model, *args, **kwargs):
        model.update()
        assert model.NumIntVars == model.NumBinVars == 0
        assert model.Params.Method == 1 and model.Params.Presolve == 0
        calls.append(model.NumVars)
        return optimize(model, *args, **kwargs)
    monkeypatch.setattr(gp.Model, 'optimize', continuous_only)
    result = solve(crew_shortage(), 'branch_and_bound')
    assert result.status == 'optimal' and result.validation.valid
    assert result.solution.objective == 2
    assert result.solver.root_relaxation_objective == 1
    assert result.solver.nodes_explored == len(calls) == 3
    assert result.solver.open_nodes == 0
    assert result.solver.objective_bound == 2 and result.solver.relative_gap == 0
    assert result.solution.metrics.produced_units == 0  # fractional LP never returned as a plan


@pytest.mark.gurobi
def test_branching_finds_better_integer_incumbent(gp):
    scenario = competing_products()
    assert make_solution(scenario, {}).objective == 2
    result = solve(scenario, 'branch_and_bound')
    assert result.status == 'optimal', result.error
    assert result.solution.objective == 1 and result.validation.valid
    assert result.solver.root_relaxation_objective == pytest.approx(.5)
    assert result.solver.nodes_explored > 1
    assert result.solver.objective_bound == 1 and result.solver.open_nodes == 0


@pytest.mark.gurobi
def test_all_original_variable_domains_are_relaxed(gp):
    scenario = load_example('tiny')
    with gp.Env(empty=True) as env:
        env.setParam('OutputFlag', 0); env.start()
        with gp.Model(env=env) as model:
            groups = build_model(scenario, gp, model, continuous=True)
            assert all(v.VType == gp.GRB.CONTINUOUS for group in groups for v in group.values())
            assert sum(map(len, groups)) == model.NumVars
            assert all(v.UB == 1 for group in (groups[1], groups[4]) for v in group.values())


@pytest.mark.gurobi
def test_matches_enumeration_and_native_on_small_physical_cases(gp):
    for first_staff in (0, 1):
        for second_staff in (0, 1):
            data = load_example('tiny').model_dump()
            data['shifts'][0]['available_operators'] = first_staff
            data['shifts'][1]['available_operators'] = second_staff
            scenario = Scenario.model_validate(data)
            result = solve(scenario, 'branch_and_bound')
            assert result.status == 'optimal' and result.validation.valid
            assert result.solution.objective == tiny_enumeration(scenario)
            assert result.solution.objective == solve(scenario, 'gurobi').solution.objective
    for edge in ('lookahead', 'initial_stock', 'no_eligibility', 'zero_demand'):
        data = load_example('lookahead').model_dump()
        if edge == 'initial_stock': data['products'][0]['initial_inventory_units'] = 5
        if edge == 'no_eligibility': data['processing_times'] = []
        if edge == 'zero_demand':
            for row in data['demand']: row['due_units'] = 0
        scenario = Scenario.model_validate(data)
        result = solve(scenario, 'branch_and_bound')
        assert result.status == 'optimal' and result.validation.valid
        assert result.solution.objective == solve(scenario).solution.objective


@pytest.mark.gurobi
@pytest.mark.parametrize('node_limit,nodes,bound,open_nodes', [(0, 0, 0, 1), (1, 1, 1, 2), (2, 2, 1, 1)])
def test_node_limit_keeps_global_bound_and_seed(gp, node_limit, nodes, bound, open_nodes):
    result = bnb.solve_branch_and_bound(crew_shortage(), node_limit=node_limit)
    assert result.status == 'feasible' and result.validation.valid
    assert result.solver.termination == 'NODE_LIMIT'
    assert result.solution.objective == 2
    assert result.solver.nodes_explored == nodes and result.solver.open_nodes == open_nodes
    assert result.solver.objective_bound == bound
    assert result.solver.relative_gap == (2 - bound) / 2
    assert result.solver.root_relaxation_objective == (None if nodes == 0 else 1)


@pytest.mark.gurobi
def test_setup_time_consumes_budget_without_claiming_optimality(gp, monkeypatch):
    clock = iter([0, 2, 2])
    monkeypatch.setattr(bnb, 'perf_counter', lambda: next(clock))
    result = bnb.solve_branch_and_bound(crew_shortage(), time_limit=1)
    assert result.status == 'feasible' and result.validation.valid
    assert result.solver.termination == 'TIME_LIMIT'
    assert result.solver.nodes_explored == 0 and result.solver.root_relaxation_objective is None
    assert result.solver.objective_bound == 0 and result.solver.open_nodes == 1


@pytest.mark.parametrize('lp_status,expected', [(9, 'TIME_LIMIT'), (11, 'LP_INTERRUPTED'), (7, 'LP_INTERRUPTED')])
def test_unfinished_lp_primal_is_not_used_as_lower_bound(monkeypatch, lp_status, expected):
    grb = SimpleNamespace(OPTIMAL=2, INFEASIBLE=3, TIME_LIMIT=9, INTERRUPTED=11, ITERATION_LIMIT=7, NODE_LIMIT=8)
    class InterruptedLP:
        Status = lp_status
        ObjVal = 999  # a primal value is not a valid global lower bound
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def getVars(self): return []
        def setParam(self, *args): pass
        def optimize(self): pass
    model = SimpleNamespace(copy=InterruptedLP)
    monkeypatch.setattr(bnb, 'perf_counter', lambda: 0)
    candidate, bound, root, nodes, open_nodes, termination, _ = bnb._search(
        crew_shortage(), SimpleNamespace(GRB=grb), model, None, deadline=10)
    assert candidate.objective == 2 and bound == 0 and root is None
    assert nodes == open_nodes == 1 and termination == expected


def test_api_and_cli_missing_solver_are_explicit(monkeypatch, capsys):
    def missing(name): raise ImportError('absent')
    monkeypatch.setattr(bnb, 'import_module', missing)
    request = {'scenario': crew_shortage().model_dump(), 'algorithm': 'branch_and_bound'}
    response = TestClient(app).post('/api/solve', json=request)
    result = Result.model_validate(response.json())
    assert response.status_code == 503 and result.status == 'solver_unavailable'
    assert result.solution is None and result.algorithm == 'branch_and_bound'
    monkeypatch.setattr('sys.argv', ['planner', 'solve', '--example', 'tiny', '--algorithm', 'branch_and_bound'])
    assert main() == 1
    assert Result.model_validate_json(capsys.readouterr().out).status == 'solver_unavailable'
    assert solve(load_example('tiny'), 'greedy').status == 'heuristic_feasible'


@pytest.mark.gurobi
def test_api_cli_and_saved_result_round_trip(gp, monkeypatch, capsys):
    response = TestClient(app).post('/api/solve', json={'scenario': crew_shortage().model_dump(), 'algorithm': 'branch_and_bound'})
    result = Result.model_validate(response.json())
    assert response.status_code == 200 and result.status == 'optimal'
    assert check_solution(result.input, result.solution).valid
    monkeypatch.setattr('sys.argv', ['planner', 'solve', '--example', 'lookahead', '--algorithm', 'branch_and_bound'])
    assert main() == 0
    saved = Result.model_validate_json(capsys.readouterr().out)
    assert saved.status == 'optimal' and saved.solution.objective == 0
    assert saved.settings['Method'] == 1


def test_license_initialization_failure_is_explicit(monkeypatch):
    class LicenseError(Exception):
        errno = 10009
    class Env:
        def __init__(self, **kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def setParam(self, *args): pass
        def start(self): raise LicenseError()
    monkeypatch.setattr(bnb, 'import_module', lambda name: SimpleNamespace(Env=Env, GurobiError=LicenseError))
    result = solve(crew_shortage(), 'branch_and_bound')
    assert result.status == 'solver_unavailable' and result.solution is None


@pytest.mark.gurobi
def test_invalid_integer_candidate_is_not_accepted(gp, monkeypatch):
    extract = bnb.extract_solution
    def corrupt(*args):
        candidate = extract(*args)
        candidate.stock[0].inventory_units += 1
        return candidate
    monkeypatch.setattr(bnb, 'extract_solution', corrupt)
    result = solve(load_example('lookahead'), 'branch_and_bound')
    assert result.status == 'solver_error' and result.solution is None
    assert 'independent feasibility' in result.error
