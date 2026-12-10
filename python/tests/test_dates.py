"""Date values in filters: the same instants the TypeScript compares (zodal#171)."""

from datetime import date, datetime, timezone

from zodal_query import apply_query

MAR = '2026-03-01T00:00:00.000Z'
ROWS = [
    {'id': 'jan', 'at': datetime(2026, 1, 1, tzinfo=timezone.utc), 'iso': '2026-01-01T00:00:00Z'},
    {'id': 'mar', 'at': date(2026, 3, 1), 'iso': '2026-03-01T00:00:00Z'},
    {'id': 'none', 'at': None},
]


def ids(field, operator, value):
    query = {'filter': {'field': field, 'operator': operator, 'value': value}}
    return [row['id'] for row in apply_query(ROWS, query)['data']]


def test_a_date_field_against_a_saved_string():
    assert ids('at', 'lt', MAR) == ['jan']
    assert ids('at', 'eq', MAR) == ['mar']
    assert ids('at', 'ne', MAR) == ['jan', 'none']
    assert ids('iso', 'gt', date(2026, 2, 1)) == ['mar']


def test_unreadable_dates_match_nothing():
    assert ids('at', 'gt', 'soon') == []
    assert ids('at', 'in', ['soon']) == []


def test_instants_are_whole_milliseconds_read_as_javascript_reads_them():
    rows = [{'id': 'x', 'at': datetime(1987, 4, 14, 16, 58, 23, 578000, tzinfo=timezone.utc)}]

    def matches(operator, value):
        query = {'filter': {'field': 'at', 'operator': operator, 'value': value}}
        return apply_query(rows, query)['total'] == 1

    assert matches('eq', 545417903578)
    assert matches('eq', '1987-04-14T16:58:23.578500Z')
    assert matches('gt', '1987') and matches('gt', '1987-03')
    assert not matches('gt', '19870101') and not matches('lt', '2026-W09-1')
    assert not matches('in', [True])
