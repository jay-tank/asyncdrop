# asyncdrop — Design Details

## The gap this fills

`async (req, res) => { ... }` reads like it should be safe by
construction — `async` functions "handle" their own errors, right?
Not inside plain Express's router. On Express 4 (and every version
before the current Express 5 major), the framework calls your handler
and does **not** await its returned promise or attach a `.catch()` to
it. If that promise rejects — a DB call times out, a downstream fetch
fails, a bad input throws inside an `await`ed helper — Express never
sees it. There is no `next(err)` call, no error-handling middleware
invoked, nothing. The rejection becomes a bare **unhandled promise
rejection** at the Node process level: depending on the Node version
and process flags, that can crash the whole process, or — just as bad
in production — leave the original HTTP request hanging with no
response ever sent, until a client or proxy timeout eventually gives up
on it.

The insidious part is the same as `rowflood`'s: nothing about this
throws in normal operation. Every demo, every happy-path test, every
manual click-through works, because the awaited call almost always
resolves. The gap only shows up the day it doesn't, in production,
under exactly the conditions nobody stress-tested.

## The Express 5 nuance — the detail a naive version of this check gets wrong

This is the single most important correctness fact for this tool, so it
gets its own section rather than a footnote.

**Express 5**, released as the current stable major, changed this
behavior at the framework level: its router **does** await a handler
that returns a promise, and if that promise rejects, the router calls
`next(err)` for you automatically — the rejection is forwarded to
error-handling middleware exactly as if you'd written
`.catch(next)` yourself. This was confirmed against Express's own 5.x
migration guide and changelog (September 2026): "Rejected promises
returned by middleware and handlers are now handled by forwarding the
rejection as an error to the next middleware" is listed as a headline
breaking change of the 4→5 migration.

That means the exact same source code —

```ts
app.get("/users/:id", async (req, res) => {
  const user = await db.users.findById(req.params.id);
  res.json(user);
});
```

— is a real, silent gap on Express 4, and **not a bug at all** on
Express 5. A naive static check that pattern-matches "async Express
handler with no try/catch" and stops there would flag this identically
on both versions, producing a wall of false positives on every
codebase that has already upgraded — exactly the kind of tool nobody
keeps enabled in CI.

`asyncdrop` handles this by reading the nearest `package.json` relative
to each scanned path and checking the `express` version range in
`dependencies`/`devDependencies` (`src/analyze.ts`'s
`detectExpressMajor`). If the major version resolves to `5` or higher,
the entire project is skipped with an explicit `skippedReason` in the
result and a one-line explanation printed by the CLI — not silently
skipped, so a user isn't left wondering why nothing was reported.

**Known limitation of this check itself:** it trusts the declared
semver range in `package.json`, not the actually-installed version in
`node_modules` (no `node_modules` walk or lockfile parsing is
performed) — a project with a loose, unusually wide range (e.g. a
typo'd `>=4`) that happens to resolve to a 5.x install at `npm install`
time would not be detected as Express 5 by this heuristic. This was a
deliberate trade-off to keep the tool dependency-light and fast; a
future version could fall back to reading
`node_modules/express/package.json` when present for a more accurate
answer.

## Why a bare 4-arg error-handling middleware is deliberately NOT treated as protection

A common intuition is: "the codebase registers `app.use((err, req, res,
next) => {...})`, so it has error handling — don't flag anything." This
is the second detail a naive version of this check would get wrong, and
it is factually incorrect on Express 4: registering *any number* of
4-arg error-handling middlewares does nothing on its own to catch a
rejected promise from an async handler — Express only ever routes a
request to that middleware when something explicitly calls `next(err)`
(or, on Express 4, when a **synchronous** throw happens inside a
regular middleware/handler, which Express's own try/catch around
synchronous handler invocation does catch). An unguarded `await` that
rejects never reaches that call. The 4-arg middleware sits there,
correctly written, and simply never fires for this class of bug.

So `asyncdrop` only treats these as project-wide protection:

1. `express-async-errors` imported/required anywhere in the scanned
   files (it monkey-patches Express's router at the layer level to
   forward async rejections — a real, verified fix), or
2. `package.json` pinning Express to major version 5 (see above).

A per-route `asyncHandler(...)`/`catchAsync(...)`-style wrapper call is
treated as protecting *that specific route* (not the whole project),
since a wrapper's behavior is local to whichever call sites actually
use it — a codebase can easily use it inconsistently, and a global
"any wrapper anywhere means every route is safe" assumption would be
another source of false negatives.

## Verified facts (September 2026)

- **Express 4 behavior**: an async route handler's returned promise is
  not awaited by the router and is not attached to `.catch()` —
  confirmed against Express's own async/await error-handling guidance,
  which explicitly tells 4.x users to wrap handlers themselves (a
  `try/catch` calling `next(err)`, or a wrapper utility, or the
  `express-async-errors` package) because the framework does not do it
  for them.
- **Express 5 behavior**: the router forwards a rejected promise from a
  handler/middleware to `next(err)` automatically — confirmed against
  Express's 4→5 migration guide's "Removed/changed behavior" section.
- **`express-async-errors`**: a small package (still maintained,
  widely used as the standard Express-4-era workaround) that patches
  Express's `Layer.prototype.handle_request`/`handle_error` at import
  time so async rejections are forwarded the same way Express 5 does
  it natively — confirmed against its README and source.
- A web search (September 2026) for existing tooling in this space
  turned up `eslint-plugin-node`/`eslint-plugin-promise`'s generic
  `no-floating-promises`-style rules (framework-agnostic, no awareness
  of Express route-registration call sites or the Express-5 behavioral
  change), and various blog posts explaining the Express-4 gap
  after-the-fact — no dedicated static-analysis CLI was found that (a)
  recognizes the specific `app.<method>(path, async handler)`
  call-site shape, (b) checks for the try/catch/wrapper/
  express-async-errors mitigations, and (c) accounts for the Express 5
  behavioral change to avoid false positives on upgraded codebases.
  `asyncdrop` is that check.

## Detection approach (`src/analyze.ts`)

Uses the TypeScript Compiler API directly (`ts.createSourceFile` +
`ts.forEachChild` traversal), the same choice this workspace's other
Node siblings (`rowflood`, `sizewary`) make, for the same reason: no
extra dependency beyond `typescript`, and a syntax tree that's already
exactly what's needed for this class of pattern match.

For every call expression:

1. Recognize a route registration: `<receiver>.<method>(...)` where
   `<method>` is one of `get`/`post`/`put`/`patch`/`delete`/`all`/
   `options`/`head`, and `<receiver>` is a bare identifier or trailing
   property-access name that looks like `app`/`router`/`api`/`server`
   (case-insensitive) — a guard against matching an unrelated
   `.get()`/`.delete()` on some other object (a `Map`, a Redis client,
   a config accessor) that happens to share the method name.
2. Take the **last** argument to that call as the handler (middleware
   arrays/functions preceding the real handler are common and out of
   scope for a syntax-only check to fully order-resolve; the final
   argument is the overwhelmingly common position for the actual
   handler in real Express code).
3. If that argument is itself `async (...) => {...}`/`async function
   (...) {...}`, treat it as a direct handler. If it's a call
   expression whose callee name matches a wrapper-name hint
   (`asyncHandler`, `catchAsync`, `wrapAsync`, `asyncWrap`,
   `catchErrors`, `tryCatch`, `safeAsync` — case-insensitive) and whose
   own last argument is an async function, unwrap it and mark it
   `wrapped`.
4. For a direct (non-wrapped) async handler, walk its body looking for
   any `await` expression that is **not** inside a `try` block (a
   `TryStatement`'s `tryBlock`) — walking does not descend into a
   nested function's own body, so a `await` inside a callback defined
   inside the handler is that inner function's own concern, not this
   route's. Flag the route registration call site if at least one
   unguarded `await` is found; a handler whose try/catch covers only
   *some* of its awaits still gets flagged, since the ones left outside
   the `try` are still exactly as broken as if there were no try/catch
   at all.
5. Wrapped handlers are never flagged regardless of internal
   try/catch — the wrapper is presumed to be doing the forwarding job
   (this is the deliberate per-route trust boundary described above).

Project-wide, before any file-level flagging happens:
`analyzeProject` first checks `package.json` for an Express major
version >= 5 (skip everything), then checks every scanned file for an
`express-async-errors` import/`require` (skip everything if found).
Only if neither applies does it run the per-handler analysis above and
return real findings.

## Honest limitations (non-goals / false positives / false negatives)

This is syntax-only AST pattern matching, **not** type-checked or
data-flow analysis. Concretely:

- **False negatives:**
  - A handler that is not literally `async (...) => {...}` at the call
    site — e.g. a named function declared elsewhere and passed by
    reference (`app.get("/x", getUser)`) — is not traced back to its
    definition. `asyncdrop` only inspects a handler it can see
    written out inline (or through a directly-visible wrapper call) at
    the registration site itself. Tracing an identifier back to a
    function declaration elsewhere (possibly in another file, possibly
    re-exported) is real cross-file data-flow analysis, out of scope
    for v0.1.
  - A wrapper utility that isn't named one of the recognized hint names
    (a custom, uniquely-named in-house wrapper like `withAsyncSafety`)
    is not recognized as a wrapper — its wrapped handlers are analyzed
    as if they were unwrapped and will be flagged unless they also
    happen to have their own internal try/catch. This is a naming
    heuristic, not a semantic one; there was no reliable syntax-only
    way to verify an arbitrary function actually forwards to
    `next(err)` without executing it.
  - Fastify handlers are not specifically targeted — Fastify's plugin
    system already returns rejected promises to its own centralized
    error handling in most common usage patterns, which is a
    materially different (and generally safer-by-default) shape than
    Express 4's; a dedicated Fastify-specific check was judged
    lower-value and left out of v0.1 rather than bolted on
    inaccurately. The generic route-registration matcher may still
    incidentally catch some Fastify `fastify.get(...)` call shapes
    that mirror Express's, but this isn't a verified, intentional
    feature.
  - `package.json`'s declared semver range is trusted over the
    actually-installed version — see the Express 5 section above for
    the specific edge case this misses.
- **False positives:**
  - A `.get()`/`.post()`/etc. call on some object that happens to be
    named `app`/`router`/`api`/`server` but genuinely isn't an Express/
    Fastify instance (a config object literally named `app` with its
    own unrelated `.get(key)` method, for instance) would still match
    the receiver-name heuristic. This is the same class of trade-off
    `rowflood` makes for `prisma`/`sequelize` receiver names — full
    type information would resolve it, syntax-only pattern matching
    cannot.
  - A handler with an unguarded `await` that is provably unreachable in
    practice (e.g. behind a runtime condition that always evaluates to
    resolved-only in this deployment) is still flagged — `asyncdrop`
    has no execution-path/value analysis, only syntax structure.
  - A recognized wrapper-named function that is defined locally but
    does **not** actually forward errors (e.g. someone wrote a function
    called `asyncHandler` that just calls the handler with no `.catch`
    at all) is trusted by name and not flagged — the tool cannot verify
    a wrapper's actual implementation without executing it, which it
    deliberately never does.

If precision matters more than recall for a given codebase, treat
`asyncdrop`'s findings as a starting list to confirm manually against
each handler's real error-handling story, not an infallible verdict —
the same fast, dependency-light, AST-heuristic trade-off this
workspace's other static analyzers make versus a full type-checked
data-flow analysis.

## Build

Mirrors `rowflood`'s tsup setup exactly: dual ESM (`dist/index.js`) +
CJS (`dist/index.cjs`) output via tsup, with type declarations
generated by a separate `tsc --emitDeclarationOnly` pass (tsup's own
`dts` bundling turned off) and `dist/index.d.cts` copied from
`dist/index.d.ts` so both module systems get typed. The CLI
(`src/cli.ts`) is a second tsup entry point, shipped as the `asyncdrop`
bin in `.cjs` form for maximum compatibility with `require`-based
global installs. `typescript` is a `dependencies` entry (not just a dev
dependency), since the target codebase's source is parsed at analysis
time with the same package this tool ships with, pinned to `^5.9.3`.
