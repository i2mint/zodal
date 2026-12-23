"""Evaluate zodal's stored queries (filter, search, sort, pagination) in Python.

A port of ``filterToFunction``, ``matchesSearch``, ``compareSortKeys`` and ``applyQuery``
(``@zodal/core`` / ``@zodal/store``), for a server that has to answer a saved view with no
browser involved. ``tests/fixtures/query-parity.json`` is read by both the TypeScript and the
Python tests, so the two evaluators cannot drift: add a case there before changing either.

Rows are the JSON values a browser would see (dicts with str, int, float, bool, None, lists,
dicts). Values follow JavaScript's rules where they differ from Python's: ``True`` is not
``1``, a missing field is not ``None``, lists and dicts are never equal to one another, and
strings order by UTF-16 code unit.

Strings are sorted as ``compareSortKeys`` does (lower-cased, no locale). A browser that sorts
with the default ``compareValues`` uses the user's locale, which this does not reproduce.
Lower-casing follows each runtime's Unicode version, so a few recently added letters differ.

>>> rows = [{'id': 'a', 'd': 90}, {'id': 'b', 'd': None}, {'id': 'c', 'd': 200}]
>>> apply_query(rows, {'filter': {'field': 'd', 'operator': 'lte', 'value': 120}})
{'data': [{'id': 'a', 'd': 90}], 'total': 1}
"""

import math
import re
from collections.abc import Collection, Iterable, Mapping
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from functools import cmp_to_key

__all__ = ['apply_query', 'filter_to_function', 'matches_search', 'compare_sort_keys']

_ARRAYS = (list, set, frozenset)  # what the array operators look into
_MISSING = object()  # JavaScript's ``undefined``: an absent field
_PREFIXED_INTEGER = re.compile(r'0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+')
_DECIMAL = re.compile(r'[+-]?(Infinity|([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?)')


_MAX_SAFE_INTEGER = 2**53
_JS_WHITESPACE = '\t\n\x0b\x0c\r \xa0\ufeff\u1680\u2028\u2029\u202f\u205f\u3000' + ''.join(
    map(chr, range(0x2000, 0x200B))
)


def _double(v):
    """An integer too large for a JavaScript number, rounded as a browser would."""
    if isinstance(v, int) and abs(v) > _MAX_SAFE_INTEGER:
        return float(v)
    return v


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _is_nullish(v):
    return v is None or v is _MISSING


def _strict_equal(a, b):
    """JavaScript ``===`` over JSON values."""
    if a is _MISSING and b is _MISSING:
        return True
    if _is_number(a) and _is_number(b):
        return _double(a) == _double(b)
    if isinstance(a, (str, bool)):
        return type(a) is type(b) and a == b
    return a is None and b is None


def _includes(values, v):
    """JavaScript ``Array.prototype.includes``: ``===``, except that NaN is found."""
    nan = _is_number(v) and math.isnan(v)
    return any(
        _strict_equal(x, v) or (nan and _is_number(x) and math.isnan(x)) for x in values
    )


def _utf16(s):
    return s.encode('utf-16-be', 'surrogatepass')


def _js_string(v):
    """JavaScript's ``String(v)``, as used to turn a list into text."""
    if isinstance(v, str):
        return v
    if isinstance(v, bool):
        return 'true' if v else 'false'
    if isinstance(v, list):
        return ','.join('' if x is None else _js_string(x) for x in v)
    if isinstance(v, dict):
        return '[object Object]'
    number = float(v)
    if math.isnan(number):
        return 'NaN'
    if math.isinf(number):
        return 'Infinity' if number > 0 else '-Infinity'
    if number == 0:
        return '0'
    if 1e-6 <= abs(number) < 1e21:
        return format(Decimal(repr(number)), 'f').removesuffix('.0')
    mantissa, exponent = repr(number).split('e')
    return f"{mantissa.removesuffix('.0')}e{int(exponent):+d}"


def _to_primitive(v):
    if isinstance(v, (list, dict)):
        return _js_string(v)
    if isinstance(v, bool):
        return int(v)
    return _double(v)


def _to_number(v):
    """JavaScript's ``Number(v)`` for the strings a row or a filter can hold."""
    if not isinstance(v, str):
        return v
    text = v.strip(_JS_WHITESPACE)
    if not text:
        return 0
    if _PREFIXED_INTEGER.fullmatch(text):
        return _double(int(text, 0))
    return float(text) if _DECIMAL.fullmatch(text) else math.nan


def _ordering_operands(a, b):
    """What JavaScript's ``<`` compares: two strings as strings, else two numbers."""
    a, b = _to_primitive(a), _to_primitive(b)
    if isinstance(a, str) and isinstance(b, str):
        return _utf16(a), _utf16(b)
    return _to_number(a), _to_number(b)


_ORDERINGS = {
    'gt': lambda a, b: a > b,
    'gte': lambda a, b: a >= b,
    'lt': lambda a, b: a < b,
    'lte': lambda a, b: a <= b,
}

_TEXT_TESTS = {
    'contains': lambda s, part: part in s,
    'startsWith': str.startswith,
    'endsWith': str.endswith,
}


_INSTANT_OPERATORS = frozenset(('eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn'))


_ISO = re.compile(
    r'(\d{4})(?:-(\d\d)(?:-(\d\d))?)?'
    r'(?:[Tt ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?([Zz]|[+-]\d\d:?[0-5]\d)?)?',
    re.ASCII,
)
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _parse_iso(text):
    """The ISO 8601 forms JavaScript's ``Date`` reads, and the SQL-style space; else ``None``.

    A date alone (down to a bare year) is midnight UTC, a time without a zone is local.
    """
    match = _ISO.fullmatch(text)
    if not match:
        return None
    year, month, day, hour, minute, second, fraction, zone = match.groups()
    # '24:00' is the end of the day.
    end_of_day = hour == '24' and not int(minute) and not int(second or 0) and not int(fraction or 0)
    try:
        if zone is None or zone in 'Zz':
            offset = timezone.utc if zone or hour is None else None
        else:
            sign = -1 if zone[0] == '-' else 1
            offset = timezone(sign * timedelta(hours=int(zone[1:3]), minutes=int(zone[-2:])))
        parsed = datetime(
            int(year),
            int(month or 1),
            int(day or 1),
            0 if end_of_day else int(hour or 0),
            int(minute or 0),
            int(second or 0),
            int((fraction or '')[:3].ljust(3, '0')) * 1000,
            tzinfo=offset,
        )
        return parsed + timedelta(days=1) if end_of_day else parsed
    except (ValueError, OverflowError):
        return None


def _to_instant(v):
    """Whole epoch milliseconds of a date, a datetime or an ISO string (NaN when unreadable)."""
    if isinstance(v, str):
        v = _parse_iso(v)
        if v is None:
            return math.nan
    if isinstance(v, date) and not isinstance(v, datetime):
        v = datetime(v.year, v.month, v.day, tzinfo=timezone.utc)
    if isinstance(v, datetime):
        if v.tzinfo is None:
            v = v.astimezone()
        return (v - _EPOCH) // timedelta(milliseconds=1)
    return v


def _evaluate(operator, field_value, value):
    values = value if isinstance(value, list) else [value]
    if (
        operator in _INSTANT_OPERATORS
        and not _is_nullish(field_value)
        and any(isinstance(v, date) for v in (field_value, *values))
    ):
        field_value = _to_instant(field_value)
        value = [_to_instant(v) for v in value] if isinstance(value, list) else _to_instant(value)
        if operator in ('in', 'notIn'):
            found = isinstance(value, list) and any(_strict_equal(v, field_value) for v in value)
            return found if operator == 'in' else not found
    if operator in _ORDERINGS:
        if _is_nullish(field_value) or _is_nullish(value):
            return False
        return _ORDERINGS[operator](*_ordering_operands(field_value, value))
    if operator in _TEXT_TESTS:
        return (
            isinstance(field_value, str)
            and isinstance(value, str)
            and _TEXT_TESTS[operator](field_value.lower(), value.lower())
        )
    if operator == 'eq':
        return _strict_equal(field_value, value)
    if operator == 'ne':
        return not _strict_equal(field_value, value)
    if operator == 'in':
        return isinstance(value, list) and _includes(value, field_value)
    if operator == 'notIn':
        return not (isinstance(value, list) and _includes(value, field_value))
    if operator == 'arrayContains':
        return isinstance(field_value, _ARRAYS) and _includes(field_value, value)
    if operator == 'arrayContainsAny':
        return (
            isinstance(field_value, _ARRAYS)
            and isinstance(value, list)
            and any(_includes(field_value, v) for v in value)
        )
    if operator == 'isNull':
        return _is_nullish(field_value)
    return not _is_nullish(field_value)  # 'isNotNull': filter_to_function checked the operator


#: Every operator a condition may use, as in the TypeScript.
FILTER_OPERATORS = (
    'eq', 'ne',
    'gt', 'gte', 'lt', 'lte',
    'contains', 'startsWith', 'endsWith',
    'in', 'notIn',
    'arrayContains', 'arrayContainsAny',
    'isNull', 'isNotNull',
)  # fmt: skip


_NOT_A_CONDITION = 'Not a filter condition ({field, operator, value}, or and / or / not)'


def _compile_parts(expression, name):
    parts = expression[name]
    # An empty dict or string would match every row.
    if not isinstance(parts, Iterable) or isinstance(parts, (str, bytes, Mapping)):
        raise ValueError(f'{name!r} takes a list of filter conditions, got {parts!r}')
    return [filter_to_function(part) for part in parts]


def filter_to_function(expression):
    """Compile a zodal ``FilterExpression`` into a predicate over rows.

    Raises ``ValueError``, when compiling, on an unknown operator or a condition with no
    field (``{}`` included): matching every row would widen the filter without a word.

    >>> filter_to_function({'field': 'n', 'operator': 'gtx', 'value': 1})  # doctest: +ELLIPSIS
    Traceback (most recent call last):
      ...
    ValueError: Unknown operator 'gtx' on field 'n'; known operators: eq, ne, ...
    """
    if not isinstance(expression, Mapping):
        raise ValueError(_NOT_A_CONDITION)
    if 'and' in expression:
        parts = _compile_parts(expression, 'and')
        return lambda row: all(p(row) for p in parts)
    if 'or' in expression:
        parts = _compile_parts(expression, 'or')
        return lambda row: any(p(row) for p in parts)
    if 'not' in expression:
        inner = filter_to_function(expression['not'])
        return lambda row: not inner(row)
    field, operator = expression.get('field'), expression.get('operator')
    if not isinstance(field, str):
        # ``{}`` too: "no filter" is ``None``, not an empty one that would match every row.
        raise ValueError(_NOT_A_CONDITION)
    if operator not in FILTER_OPERATORS:
        raise ValueError(
            f'Unknown operator {operator!r} on field {field!r}; '
            f'known operators: {", ".join(FILTER_OPERATORS)}'
        )
    value = expression.get('value', _MISSING)
    return lambda row: _evaluate(operator, row.get(field, _MISSING), value)


def matches_search(row, search, *, fields=None, exclude=()):
    """Case-insensitive substring search over ``fields``, else over every string field.

    The TypeScript leaves out, when it is given no fields, those whose name says that they hold a
    secret (``apiKey``). Names are not judged here: give ``fields`` when a row has any.
    """
    if not search:
        return True
    needle = search.lower()
    if fields is None:
        fields = [k for k, v in row.items() if isinstance(v, str) and k not in exclude]
    return any(
        isinstance(row.get(k), str) and needle in row[k].lower() for k in fields
    )


def _rank(v):
    if _is_number(v):
        return 0
    if isinstance(v, str):
        return 1
    if isinstance(v, bool):
        return 2
    if isinstance(v, date):
        return 3
    return 4


def _sign(a, b):
    return (a > b) - (a < b)


def compare_sort_keys(a, b):
    """The portable order: missing and ``None``, numbers, strings, booleans, dates, rest."""
    if _is_nullish(a) or _is_nullish(b):
        return _sign(not _is_nullish(a), not _is_nullish(b))
    ranks = _rank(a), _rank(b)
    if ranks[0] != ranks[1]:
        return _sign(*ranks)
    if ranks[0] == 0:
        nans = math.isnan(a), math.isnan(b)
        return _sign(*nans) if any(nans) else _sign(_double(a), _double(b))
    if ranks[0] == 1:
        return _sign(_utf16(a.lower()), _utf16(b.lower()))
    return _sign(a, b) if ranks[0] < 4 else 0


def _slice_index(x):
    """How ``Array.prototype.slice`` reads a bound: truncated, with NaN as 0."""
    return 0 if math.isnan(x) else int(x)


def apply_query(rows, params=None, *, search_fields=None, exclude_from_search=()):
    """Filter, search, count, sort and paginate (1-based pages), as ``applyQuery`` does.

    ``params`` is zodal's ``GetListParams``: ``filter``, ``search``, ``sort`` (a list of
    ``{'id': field, 'desc': bool}``), ``pagination`` (``{'page', 'pageSize'}``) and
    ``searchFields``, for when ``search_fields`` is not given.
    Returns ``{'data': [...], 'total': n}``.
    """
    params = params or {}
    result = list(rows)
    expression = params.get('filter')
    is_container = isinstance(expression, Collection) and not isinstance(expression, str)
    if expression or is_container:  # what JavaScript calls truthy: an empty object or list too
        result = list(filter(filter_to_function(expression), result))
    if params.get('search'):
        fields = params.get('searchFields') if search_fields is None else search_fields
        result = [
            r
            for r in result
            if matches_search(
                r, params['search'], fields=fields, exclude=exclude_from_search
            )
        ]
    total = len(result)
    sort = params.get('sort')
    if sort:

        def compare(a, b):
            for column in sort:
                key = column['id']
                order = compare_sort_keys(a.get(key, _MISSING), b.get(key, _MISSING))
                if order:
                    return -order if column.get('desc') else order
            return 0

        result.sort(key=cmp_to_key(compare))
    pagination = params.get('pagination')
    if pagination is not None:
        page = pagination.get('page', math.nan)
        size = pagination.get('pageSize', math.nan)
        start = (page - 1) * size
        result = result[_slice_index(start) : _slice_index(start + size)]
    return {'data': result, 'total': total}
