// Not flagged: every awaited call sits inside a try/catch that forwards
// the rejection to Express's error-handling pipeline via next(err).

import express from "express";
const app = express();

app.get("/users/:id", async (req, res, next) => {
  try {
    const user = await db.users.findById(req.params.id);
    res.json(user);
  } catch (err) {
    next(err);
  }
});

export default app;
