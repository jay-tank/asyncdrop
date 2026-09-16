// Not flagged: express-async-errors is imported, so Express's router is
// patched to forward every rejected promise from an async handler to
// error-handling middleware automatically, even with no local try/catch.

import express from "express";
import "express-async-errors";
const app = express();

app.get("/users/:id", async (req, res) => {
  const user = await db.users.findById(req.params.id);
  res.json(user);
});

app.use((err, req, res, next) => {
  res.status(500).json({ error: err.message });
});

export default app;
