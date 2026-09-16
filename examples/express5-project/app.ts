// Not flagged: this project's package.json pins express to ^5.1.0.
// Express 5 forwards a rejected promise from an async handler to
// error-handling middleware automatically (its router awaits the
// handler and calls next(err) for you) — the same code that is a real
// bug on Express 4 is a non-issue here. asyncdrop reads the nearest
// package.json and skips the whole project when it detects this.

import express from "express";
const app = express();

app.get("/users/:id", async (req, res) => {
  const user = await db.users.findById(req.params.id);
  res.json(user);
});

export default app;
