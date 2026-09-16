// Trips asyncdrop: plain Express 4, no express-async-errors, no wrapper
// utility, no try/catch — a rejected promise here is an unhandled
// rejection, not a forwarded error.

import express from "express";
const app = express();

// Looks fine in every manual test: the DB call always resolves. The
// day it rejects (connection drop, bad id, timeout), Express 4 never
// catches it — no error handler ever runs, and if nothing else in the
// process handles `unhandledRejection`, the request just hangs forever
// with no response ever sent.
app.get("/users/:id", async (req, res) => {
  const user = await db.users.findById(req.params.id);
  res.json(user);
});

app.post("/orders", async (req, res) => {
  const order = await createOrder(req.body);
  res.status(201).json(order);
});

export default app;
