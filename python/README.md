# zodal_query

Evaluate zodal's stored queries (a `FilterExpression`, search, sort keys, pagination) in Python, for a server that answers a saved view with no browser. Standard library only.

```python
from zodal_query import apply_query

apply_query(rows, {'filter': {'field': 'plays', 'operator': 'gt', 'value': 3}})
```

Not on PyPI yet: `pip install ./python` from a checkout, or copy `zodal_query/__init__.py`.

Its answers are held to those of `applyQuery` (with `compare: compareSortKeys`) by `tests/fixtures/query-parity.json`, which the TypeScript and Python tests both read. Dates are compared as the JSON values they are (see i2mint/zodal#171).

**One difference:** without `search_fields` (or `searchFields` in the parameters), a search here looks in every text field. `applyQuery` leaves out the fields with a secret name (`apiKey`, `password`). Give the fields when a row has any.
