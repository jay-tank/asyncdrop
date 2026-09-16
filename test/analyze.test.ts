import { describe, it, expect } from "vitest";
import { analyzeSource, analyzeProject, detectExpressMajor, majorVersionOf } from "../src/analyze.js";

describe("analyzeSource — flags unguarded async handlers", () => {
  it("flags app.get() with an async handler that awaits with no try/catch", () => {
    const text = `
      app.get("/users/:id", async (req, res) => {
        const user = await db.users.findById(req.params.id);
        res.json(user);
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ method: "GET", route: "/users/:id" });
  });

  it("flags router.post() with an async handler with no try/catch", () => {
    const text = `
      router.post("/orders", async (req, res) => {
        const order = await createOrder(req.body);
        res.status(201).json(order);
      });
    `;
    const result = analyzeSource("routes.ts", text);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].method).toBe("POST");
  });

  it("flags app.delete() and app.put() the same way", () => {
    const text = `
      app.delete("/items/:id", async (req, res) => {
        await db.items.remove(req.params.id);
        res.status(204).end();
      });
      app.put("/items/:id", async (req, res) => {
        await db.items.update(req.params.id, req.body);
        res.json({ ok: true });
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toHaveLength(2);
  });

  it("flags a function-expression async handler, not just arrow functions", () => {
    const text = `
      app.get("/health", async function (req, res) {
        const status = await checkStatus();
        res.json(status);
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toHaveLength(1);
  });

  it("flags when a try/catch exists but leaves a later await unguarded", () => {
    const text = `
      app.get("/report", async (req, res) => {
        try {
          const a = await fetchA();
        } catch (e) {
          return res.status(500).json({ error: "a failed" });
        }
        const b = await fetchB();
        res.json(b);
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toHaveLength(1);
  });

  it("counts scanned handlers even when nothing is flagged", () => {
    const text = `
      app.get("/safe", async (req, res) => {
        try {
          const x = await fetchX();
          res.json(x);
        } catch (e) {
          res.status(500).end();
        }
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.handlersScanned).toBe(1);
    expect(result.findings).toEqual([]);
  });
});

describe("analyzeSource — does not flag protected or inapplicable handlers", () => {
  it("does not flag an async handler with a wrapping try/catch around all awaits", () => {
    const text = `
      app.get("/users/:id", async (req, res, next) => {
        try {
          const user = await db.users.findById(req.params.id);
          res.json(user);
        } catch (err) {
          next(err);
        }
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toEqual([]);
  });

  it("does not flag a synchronous handler with no async/await at all", () => {
    const text = `
      app.get("/ping", (req, res) => {
        res.send("pong");
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toEqual([]);
  });

  it("does not flag an async handler with no awaits in its body", () => {
    const text = `
      app.get("/version", async (req, res) => {
        res.json({ version: "1.0.0" });
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toEqual([]);
    expect(result.handlersScanned).toBe(1);
  });

  it("does not flag a handler wrapped in a recognizable asyncHandler() utility", () => {
    const text = `
      app.get("/users/:id", asyncHandler(async (req, res) => {
        const user = await db.users.findById(req.params.id);
        res.json(user);
      }));
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toEqual([]);
  });

  it("does not flag a handler wrapped in catchAsync()", () => {
    const text = `
      router.post("/orders", catchAsync(async (req, res) => {
        const order = await createOrder(req.body);
        res.status(201).json(order);
      }));
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toEqual([]);
  });

  it("does not flag a .get()/.delete() call on a receiver that isn't app/router-shaped", () => {
    const text = `
      const cache = new Map();
      cache.get("key");
      redisClient.get("foo", async (req, res) => {
        await somethingUnrelated();
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toEqual([]);
  });

  it("does not crash on a route with a dynamic (non-literal) path argument", () => {
    const text = `
      const path = buildPath();
      app.get(path, async (req, res) => {
        await doWork();
        res.end();
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].route).toBe("(dynamic route)");
  });

  it("detects an express-async-errors import in the file", () => {
    const text = `
      import "express-async-errors";
      app.get("/x", async (req, res) => {
        await doWork();
        res.end();
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.hasAsyncErrorsImport).toBe(true);
  });

  it("detects a require()'d express-async-errors import", () => {
    const text = `
      require("express-async-errors");
      app.get("/x", async (req, res) => {
        await doWork();
        res.end();
      });
    `;
    const result = analyzeSource("app.ts", text);
    expect(result.hasAsyncErrorsImport).toBe(true);
  });
});

describe("analyzeProject — project-wide signals", () => {
  it("flags across multiple files when nothing protects them", () => {
    const files = [
      { fileName: "a.ts", text: `app.get("/a", async (req, res) => { await x(); res.end(); });` },
      { fileName: "b.ts", text: `router.post("/b", async (req, res) => { await y(); res.end(); });` },
    ];
    const result = analyzeProject(files);
    expect(result.findings).toHaveLength(2);
    expect(result.skippedReason).toBeUndefined();
  });

  it("suppresses all findings project-wide when express-async-errors is imported anywhere", () => {
    const files = [
      { fileName: "server.ts", text: `import "express-async-errors";\nimport "./routes.js";` },
      { fileName: "routes.ts", text: `app.get("/a", async (req, res) => { await x(); res.end(); });` },
    ];
    const result = analyzeProject(files);
    expect(result.findings).toEqual([]);
    expect(result.skippedReason).toMatch(/express-async-errors/);
    expect(result.handlersScanned).toBe(1);
  });

  it("suppresses all findings when package.json pins express to major version 5", () => {
    const files = [
      { fileName: "app.ts", text: `app.get("/a", async (req, res) => { await x(); res.end(); });` },
    ];
    const packageJsonText = JSON.stringify({ dependencies: { express: "^5.0.1" } });
    const result = analyzeProject(files, { packageJsonText });
    expect(result.findings).toEqual([]);
    expect(result.skippedReason).toMatch(/Express 5/);
  });

  it("still flags when package.json pins express to major version 4", () => {
    const files = [
      { fileName: "app.ts", text: `app.get("/a", async (req, res) => { await x(); res.end(); });` },
    ];
    const packageJsonText = JSON.stringify({ dependencies: { express: "^4.19.2" } });
    const result = analyzeProject(files, { packageJsonText });
    expect(result.findings).toHaveLength(1);
    expect(result.skippedReason).toBeUndefined();
  });

  it("does not treat a bare 4-arg error-handling middleware as sufficient protection", () => {
    // A registered app.use((err, req, res, next) => {...}) does NOT by
    // itself catch a rejected promise from an async handler on Express
    // 4 — only something that actually calls next(err) for you
    // (express-async-errors, a wrapper, or Express 5) does. A naive
    // check that treats any 4-arg app.use() as "there's error handling"
    // would wrongly suppress this real finding.
    const files = [
      {
        fileName: "app.ts",
        text: `
          app.get("/a", async (req, res) => { await x(); res.end(); });
          app.use((err, req, res, next) => {
            res.status(500).json({ error: err.message });
          });
        `,
      },
    ];
    const result = analyzeProject(files);
    expect(result.findings).toHaveLength(1);
  });

  it("handles a missing package.json gracefully (no express version signal)", () => {
    const files = [
      { fileName: "app.ts", text: `app.get("/a", async (req, res) => { await x(); res.end(); });` },
    ];
    const result = analyzeProject(files, { packageJsonText: undefined });
    expect(result.findings).toHaveLength(1);
  });

  it("handles malformed package.json without throwing", () => {
    const files = [
      { fileName: "app.ts", text: `app.get("/a", async (req, res) => { await x(); res.end(); });` },
    ];
    const result = analyzeProject(files, { packageJsonText: "{ not valid json" });
    expect(result.findings).toHaveLength(1);
  });
});

describe("detectExpressMajor / majorVersionOf", () => {
  it("parses a caret range", () => {
    expect(majorVersionOf("^4.19.2")).toBe(4);
  });

  it("parses a tilde range", () => {
    expect(majorVersionOf("~5.0.1")).toBe(5);
  });

  it("parses an x-range", () => {
    expect(majorVersionOf("5.x")).toBe(5);
  });

  it("returns undefined when express isn't a dependency at all", () => {
    const packageJsonText = JSON.stringify({ dependencies: { fastify: "^5.0.0" } });
    expect(detectExpressMajor(packageJsonText)).toBeUndefined();
  });

  it("reads express from devDependencies too", () => {
    const packageJsonText = JSON.stringify({ devDependencies: { express: "^5.1.0" } });
    expect(detectExpressMajor(packageJsonText)).toBe(5);
  });
});
