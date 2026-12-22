"""The query cases shared with the TypeScript evaluator (tests/fixtures/query-parity.json)."""

import json
from pathlib import Path

import pytest

from zodal_query import apply_query, filter_to_function

_FIXTURE = json.loads(
    (Path(__file__).parents[2] / 'tests/fixtures/query-parity.json').read_text('utf-8')
)


@pytest.mark.parametrize('case', _FIXTURE['cases'], ids=lambda c: c['name'])
def test_parity(case):
    if message := case['expected'].get('throws'):
        with pytest.raises(ValueError, match=f'(?i){message}'):
            apply_query(_FIXTURE['rows'], case['params'])
        return
    result = apply_query(_FIXTURE['rows'], case['params'])
    assert [r['id'] for r in result['data']] == case['expected']['ids']
    assert result['total'] == case['expected']['total']


@pytest.mark.parametrize('none', [None, False, 0, ''])
def test_what_javascript_calls_falsy_is_no_filter(none):
    assert apply_query([{'id': 'a'}], {'filter': none})['total'] == 1


@pytest.mark.parametrize('of', [list, set, frozenset])
def test_array_operators_look_into_a_set(of):
    contains = filter_to_function({'field': 't', 'operator': 'arrayContains', 'value': 'a'})
    any_of = filter_to_function({'field': 't', 'operator': 'arrayContainsAny', 'value': ['c', 'b']})
    row = {'t': of(['a', 'b'])}
    assert contains(row) and any_of(row)
    assert not contains({'t': of(['b'])}) and not any_of({'t': of(['a'])})
