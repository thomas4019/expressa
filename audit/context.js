const { AsyncLocalStorage } = require('async_hooks')

// Who and what is behind the current write. One store per request, schedule
// run, job or webhook; it follows the code through every await.
const storage = new AsyncLocalStorage()

function current () {
  return storage.getStore()
}

// Runs fn in a copy of the current context with fields laid over it. A source
// given here replaces the parent's whole source, so a job started inside a
// request does not keep the request's route as its name.
function run (fields, fn) {
  const parent = current() || {}
  const store = { ...parent, ...fields }
  store.source = fields.source ? { ...fields.source } : parent.source
  return storage.run(store, fn)
}

// Changes the current context in place, for the rest of this request or run.
function set (fields) {
  const store = current()
  if (store) {
    Object.assign(store, fields)
  }
  return store
}

// Keeps the current context for a callback that would otherwise run outside
// it or in another request's, such as one called from a stream event after a
// file upload, or a callback-style call on a shared connection.
function bind (fn) {
  const store = current()
  if (!store) {
    return fn
  }
  return function boundToAuditContext (...args) {
    return storage.run(store, () => fn.apply(this, args))
  }
}

// `response` is shared with every context started inside the request, so
// all of them know when it has been sent.
function middleware (req, res, next) {
  const response = { finished: false }
  res.once('finish', () => {
    response.finished = true
  })
  storage.run({ req, source: { type: 'api' }, response }, next)
}

module.exports = {
  current,
  run,
  set,
  bind,
  middleware,
}
