import ts from "typescript";

export interface Finding {
  fileName: string;
  line: number;
  method: string;
  route: string;
  detail: string;
}

export interface AnalyzeResult {
  findings: Finding[];
  handlersScanned: number;
  /** Why nothing (or fewer things) got flagged globally, when applicable. */
  skippedReason?: string;
}

export interface SourceInput {
  fileName: string;
  text: string;
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "options", "head"]);

/** Names that mark a call as an app/router instance worth inspecting. */
const APP_RECEIVER_HINT = /^(app|router|api|server)$/i;

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/** Extracts a rough major version number from a semver range string like "^5.0.0", "5.x", "~4.19.2". */
export function majorVersionOf(range: string): number | undefined {
  const match = range.match(/(\d+)/);
  if (!match) return undefined;
  return parseInt(match[1], 10);
}

/**
 * Reads package.json text and reports whether `express` is pinned to a
 * major version >= 5. Express 5 (stable as of its 2024 release, and the
 * current major as of this writing) forwards a rejected promise from an
 * async handler to error-handling middleware automatically — the exact
 * gap this tool otherwise looks for no longer exists on that version.
 * A naive version of this check would flag every async handler
 * regardless of the installed Express major version, producing a wall
 * of false positives on any codebase that has already upgraded.
 */
export function detectExpressMajor(packageJsonText: string | undefined): number | undefined {
  if (!packageJsonText) return undefined;
  try {
    const pkg = JSON.parse(packageJsonText) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const range = pkg.dependencies?.express ?? pkg.devDependencies?.express;
    if (!range) return undefined;
    return majorVersionOf(range);
  } catch {
    return undefined;
  }
}

/** Is this source text a side-effect import/require of express-async-errors? */
function importsExpressAsyncErrors(sourceFile: ts.SourceFile): boolean {
  let found = false;
  function visit(node: ts.Node): void {
    if (found) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text === "express-async-errors") found = true;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      if ((node.arguments[0] as ts.StringLiteral).text === "express-async-errors") found = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return found;
}

function isRouteRegistrationCall(node: ts.CallExpression): { method: string } | undefined {
  const expr = node.expression;
  if (!ts.isPropertyAccessExpression(expr)) return undefined;
  const method = expr.name.text.toLowerCase();
  if (!HTTP_METHODS.has(method)) return undefined;
  // Require the receiver to look like an app/router instance (bare
  // identifier or a short property-access chain ending in one), to
  // avoid matching an unrelated `.get(...)`/`.delete(...)` on some
  // other object (e.g. a Map, a Redis client) that happens to share
  // the method name.
  const receiver = expr.expression;
  const receiverName = ts.isIdentifier(receiver)
    ? receiver.text
    : ts.isPropertyAccessExpression(receiver)
      ? receiver.name.text
      : undefined;
  if (!receiverName || !APP_RECEIVER_HINT.test(receiverName)) return undefined;
  return { method };
}

function routeTextOf(node: ts.CallExpression, sourceFile: ts.SourceFile): string {
  const [first] = node.arguments;
  if (first && ts.isStringLiteral(first)) return first.text;
  return "(dynamic route)";
}

function isAsyncFunctionLike(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    !!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
  );
}

/** Names commonly used for a catch-all async-handler wrapper utility. */
const WRAPPER_NAME_HINT = /^(asyncHandler|catchAsync|wrapAsync|asyncWrap|catchErrors|tryCatch|safeAsync)$/i;

/**
 * Finds the handler argument of a route-registration call: the last
 * function-shaped argument (skipping middleware arrays/functions before
 * it is out of scope for a syntax-only check, so this looks at the
 * final argument, which is almost always the actual handler in real
 * code).
 */
function handlerArgOf(node: ts.CallExpression): ts.Expression | undefined {
  const args = node.arguments;
  if (args.length === 0) return undefined;
  return args[args.length - 1];
}

interface HandlerShape {
  /** The actual async function, once any wrapper call is unwrapped. */
  fn: ts.ArrowFunction | ts.FunctionExpression;
  /** True if this handler is wrapped by a recognizable catch-all utility. */
  wrapped: boolean;
}

function resolveHandlerShape(expr: ts.Expression): HandlerShape | undefined {
  if (isAsyncFunctionLike(expr)) {
    return { fn: expr, wrapped: false };
  }
  if (ts.isCallExpression(expr) && expr.arguments.length >= 1) {
    const wrapperIsIdentifier = ts.isIdentifier(expr.expression) && WRAPPER_NAME_HINT.test(expr.expression.text);
    const inner = expr.arguments[expr.arguments.length - 1];
    if (wrapperIsIdentifier && isAsyncFunctionLike(inner)) {
      return { fn: inner, wrapped: true };
    }
  }
  return undefined;
}

/**
 * Does this function body contain at least one `await` that is not
 * inside a `try` block? A handler with a try/catch that only wraps
 * some of its awaits still leaves the others unguarded, so this flags
 * on ANY unguarded await rather than requiring the whole body to be
 * unguarded.
 */
function hasUnguardedAwait(fn: ts.ArrowFunction | ts.FunctionExpression): boolean {
  let sawUnguardedAwait = false;

  function visit(node: ts.Node, insideTry: boolean): void {
    if (sawUnguardedAwait) return;
    // Don't descend into a nested function's own body — its awaits are
    // that function's own concern, not this route handler's.
    if (node !== fn && (ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isFunctionDeclaration(node))) {
      return;
    }
    if (ts.isTryStatement(node)) {
      visit(node.tryBlock, true);
      if (node.catchClause) visit(node.catchClause, insideTry);
      if (node.finallyBlock) visit(node.finallyBlock, insideTry);
      return;
    }
    if (ts.isAwaitExpression(node) && !insideTry) {
      sawUnguardedAwait = true;
      return;
    }
    ts.forEachChild(node, (child) => visit(child, insideTry));
  }

  if (fn.body) visit(fn.body, false);
  return sawUnguardedAwait;
}

export interface AnalyzeOptions {
  /** Contents of the project's package.json, if available. */
  packageJsonText?: string;
}

export function analyzeSource(fileName: string, text: string): { findings: Finding[]; handlersScanned: number; hasAsyncErrorsImport: boolean } {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const findings: Finding[] = [];
  let handlersScanned = 0;
  const hasAsyncErrorsImport = importsExpressAsyncErrors(sourceFile);

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const route = isRouteRegistrationCall(node);
      if (route) {
        const handlerArg = handlerArgOf(node);
        const shape = handlerArg && resolveHandlerShape(handlerArg);
        if (shape) {
          handlersScanned++;
          if (!shape.wrapped && hasUnguardedAwait(shape.fn)) {
            findings.push({
              fileName,
              line: lineOf(sourceFile, node),
              method: route.method.toUpperCase(),
              route: routeTextOf(node, sourceFile),
              detail:
                "async route handler awaits without a surrounding try/catch — a rejected promise here becomes an unhandled rejection, not a forwarded error, unless the codebase is on Express 5 or uses express-async-errors/a catch-all wrapper",
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { findings, handlersScanned, hasAsyncErrorsImport };
}

export function analyzeProject(sources: SourceInput[], options: AnalyzeOptions = {}): AnalyzeResult {
  const expressMajor = detectExpressMajor(options.packageJsonText);
  if (expressMajor !== undefined && expressMajor >= 5) {
    return {
      findings: [],
      handlersScanned: 0,
      skippedReason: `package.json pins express to major version ${expressMajor} — Express 5 forwards rejected promises from async handlers to error middleware automatically, so this gap does not apply`,
    };
  }

  let hasAsyncErrorsImport = false;
  const perFile: { findings: Finding[]; handlersScanned: number }[] = [];
  for (const s of sources) {
    const r = analyzeSource(s.fileName, s.text);
    perFile.push(r);
    if (r.hasAsyncErrorsImport) hasAsyncErrorsImport = true;
  }

  if (hasAsyncErrorsImport) {
    const handlersScanned = perFile.reduce((n, r) => n + r.handlersScanned, 0);
    return {
      findings: [],
      handlersScanned,
      skippedReason: "an `express-async-errors` import was found — it patches Express's router so rejected promises are forwarded to error middleware automatically, so unwrapped async handlers are not a gap here",
    };
  }

  const findings: Finding[] = [];
  let handlersScanned = 0;
  for (const r of perFile) {
    findings.push(...r.findings);
    handlersScanned += r.handlersScanned;
  }
  return { findings, handlersScanned };
}
