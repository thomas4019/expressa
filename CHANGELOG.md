# Changelog

## 3.1.1

Security release. All users on 3.1.0 and earlier should upgrade.

- Fixes an authorization bypass in the document write handlers where an `_id`
  in the request body (or set via an update modifier) could differ from the id
  in the URL, allowing a caller to overwrite documents they were not authorized
  to modify.
- Fixes an information-disclosure issue in collection read/query requests where
  authorization was enforced per returned document, allowing request outcomes to
  reveal whether documents matched a caller-supplied query. Read authorization
  is now enforced before the query runs.
- `update` no longer returns document contents to callers without read
  permission on the collection.
- Corrects an owner-comparison typo in the replace-by-id handler.

Behavior changes to be aware of:

- An unauthorized collection list/query request now returns `401` instead of an
  empty `200` result.
- `POST /:collection/:id/update` returns `{ status, id }` instead of the full
  document when the caller lacks `view` (or `view own`) on the collection.

Details are published in the project's security advisories.

## 3.1.0

- Adds an audit trail that records who changed what in collections with
  auditing enabled (`audit_log`). Off unless `audit_enabled` is set.
