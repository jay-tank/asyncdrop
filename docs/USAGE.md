# Usage

## CLI

```sh
npx asyncdrop check src
npx asyncdrop check src/app.ts src/routes
```

Scans every `.ts`/`.tsx`/`.js`/`.mjs` file under the given paths
(skipping `node_modules`, `dist`, and dotfiles/dirs), reports a finding
per `app.<method>(...)`/`router.<method>(...)` registration whose async
handler awaits without a surrounding `try/catch`, and exits `1` if any
are found — `0` otherwise, including when the whole run is skipped (see
below). Designed to run in CI the same way a linter does.

For each target passed on the command line, `asyncdrop` also walks
upward (up to 6 directories) looking for the nearest `package.json`, so
it can check the declared `express` version.

Example output:

```
src/routes.ts:13  [GET /users/:id] async route handler awaits without a surrounding try/catch — a rejected promise here becomes an unhandled rejection, not a forwarded error, unless the codebase is on Express 5 or uses express-async-errors/a catch-all wrapper
src/orders.ts:8  [POST /orders] async route handler awaits without a surrounding try/catch — a rejected promise here becomes an unhandled rejection, not a forwarded error, unless the codebase is on Express 5 or uses express-async-errors/a catch-all wrapper

asyncdrop: found 2 unguarded async handler finding(s) across 2 handler(s) scanned.
```

When the whole run is skipped (Express 5 detected, or
`express-async-errors` imported anywhere), the CLI prints why instead
of a per-file list:

```
asyncdrop: skipped — package.json pins express to major version 5 — Express 5 forwards rejected promises from async handlers to error middleware automatically, so this gap does not apply
```

## Library

```ts
import { analyzeSource, analyzeProject } from "asyncdrop";

// Single file, no project-wide signals applied:
const fileResult = analyzeSource("app.ts", sourceText);
// fileResult.findings: Finding[]
// fileResult.handlersScanned: number
// fileResult.hasAsyncErrorsImport: boolean

// Whole project, with Express-version + express-async-errors detection:
const result = analyzeProject(
  [{ fileName: "app.ts", text: sourceText }],
  { packageJsonText: pkgJsonText } // optional
);
// result.findings: Finding[]
// result.handlersScanned: number
// result.skippedReason?: string
```

`Finding` shape:

```ts
interface Finding {
  fileName: string;
  line: number;
  method: string; // e.g. "GET"
  route: string;  // e.g. "/users/:id", or "(dynamic route)"
  detail: string;
}
```

## What triggers a finding

- `app.<method>(...)`/`router.<method>(...)` (`get`/`post`/`put`/
  `patch`/`delete`/`all`/`options`/`head`) whose handler argument is
  `async (...) => {...}`/`async function (...) {...}` **and** contains
  at least one `await` that is not inside a `try` block.
- A partial try/catch still counts — if any `await` in the handler
  body sits outside every `try` block, the route is flagged even if
  other awaits are properly guarded.

## What does not trigger a finding

- A handler whose every `await` sits inside a `try` block.
- A synchronous handler, or an async handler with no `await` in its
  body at all (nothing to reject).
- A handler wrapped in a recognizable catch-all utility call —
  `asyncHandler(async (...) => {...})`, `catchAsync(...)`,
  `wrapAsync(...)`, `asyncWrap(...)`, `catchErrors(...)`,
  `tryCatch(...)`, `safeAsync(...)` (case-insensitive) — regardless of
  its internal try/catch.
- Every handler in the project, when either is true:
  - the nearest `package.json` pins `express` to major version 5 or
    higher, or
  - any scanned file imports/requires `express-async-errors`.
- A `.get()`/`.post()`/etc. call whose receiver isn't a bare identifier
  or trailing property name matching `app`/`router`/`api`/`server`
  (case-insensitive) — a guard against an unrelated method on some
  other object that happens to share the name.
- A bare `app.use((err, req, res, next) => {...})` 4-arg error
  middleware, on its own, is **not** treated as protection — see
  DETAILS.md for why that's a deliberate correctness choice, not an
  oversight.
