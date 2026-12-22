"""The query cases shared with the TypeScript evaluator (tests/fixtures/query-parity.json)."""

import json
from pathlib import Path

import pytest

from zodal_query import apply_query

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
