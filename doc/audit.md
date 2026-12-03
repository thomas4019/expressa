### Audit trail

Expressa can record who changed what in a collection, and when. Each change is one document in the `audit_log` collection. It holds the person who made it, where it came from, and each changed field with its old and new value.

It covers every write that goes through the collection's database object: the REST routes, custom endpoints using `api.db.<collection>`, and background code. It does not see raw SQL or changes made directly in the database.

#### Switching it on

Add an `audit` block to the collection definition:

```json
{
  "_id": "orders",
  "storage": "postgres",
  "documentsHaveOwners": true,
  "audit": {
    "enabled": true,
    "mask": ["payment.card_number", "customer.medical.*"],
    "skip": ["stats.views"]
  },
  "schema": { ... }
}
```

* `mask`: dot paths recorded as changed, with no values stored.
* `skip`: dot paths left out of the trail.
* `*` matches one level: a key, or an item in a list. A path covers everything under it.
* `password` is always skipped on login collections, and `meta.updated` is always left out.

The `audit_log` collection must exist (the `audit` module creates it on install). The `audit_enabled` setting switches recording off everywhere without a restart.

`audit_log` can be read with the usual permissions, but not written: create, edit and delete are refused for every role. Rows carry the changed document's owner in `meta.owner`, so `audit_log: view own` shows a user the history of their own documents.

#### What a row holds

```json
{
  "_id": "0f6c2a9e-3b1d-4c7e-9a52-6d8e1f4b7c30",
  "collection": "orders",
  "document_id": "5f2c7d10-8b4e-4f0a-9c3d-2e1a6b7c8a91",
  "action": "update",
  "at": "2026-12-03T14:02:11.482Z",
  "seq": 1042,
  "actor": { "id": "c41b9e02-...", "collection": "users", "email": "sam@example.com", "roles": ["Staff"] },
  "source": { "type": "api", "name": "PUT /api/orders/:id" },
  "request": { "id": "k3Jd82LmQp1z", "method": "PUT", "url": "/api/orders/5f2c7d10-...", "ip": "203.0.113.4", "user_agent": "...", "referer": "..." },
  "changes": [
    { "field": "status", "from": "pending", "to": "paid" },
    { "field": "items[id=a1].quantity", "from": 1, "to": 2 },
    { "field": "payment.card_number", "masked": true }
  ],
  "meta": { "owner": "8d1e5b2a-...", "owner_collection": "users", "created": "2026-12-03T14:02:11.482Z" }
}
```

* `seq` orders rows written in the same millisecond by one process. Sort by `at`, then `seq`.
* `create` rows have no changes. `delete` rows keep the final document in `deleted`.
* A write that changes nothing writes no row.
* List items with an `_id` or `id` are matched by it. Other lists are stored whole as `from` and `to`.
* Query strings are dropped from `url` and `referer`, as they can carry tokens.
* Rows are written without holding up the response. A failed write is reported and never fails the change.

#### Naming the source of background work

Writes during a request record the logged-in user. Code that runs outside a request names itself:

```js
await api.audit.run({ source: { type: 'schedule', name: 'close-old-orders', run_id: runId } }, async () => {
  await closeOldOrders()
})
```

`actor` can be passed too, for example the user who queued a job.

#### Other calls

| Call | Use |
| -- | -- |
| `api.audit.run(fields, fn)` | Runs `fn` with `source`, `actor` or `note` set for every write inside it |
| `api.audit.set(fields)` | Changes the current context in place |
| `api.audit.note(text)` | Adds a reason to the rows written in this request |
| `api.audit.log(entry or entries)` | Writes rows by hand: `{ collection, document_id, action, before, after }`. A list is one insert |
| `api.audit.bind(fn)` | Keeps the context for a callback that would lose it, such as one run from a stream event after a file upload |
| `api.audit.flush()` | Waits for rows still being written, for tests |
| `api.audit.setErrorHandler(fn)` | Replaces the console report of a failed write |

#### Cost

With PostgreSQL storage the old document comes back from the same `UPDATE` statement, read under the row lock, so there is no extra round trip. Mongo-style updates (`updateWithQuery`) return only the paths they touch. Other storage types read the document before writing it. Each change adds one insert to `audit_log`; changes made by one bulk update are inserted together.
