// The dashboard's host-level body parsers, one definition: server.js mounts
// them on the dashboard app, and the add-on ctx hands the same function to the
// platform (`hostBodyParsers`, docs/seam.md) for its sites' gate, so a request
// that reaches an app through a site's gate carries the same req.body and
// req.rawBody, with the same limits, as one that arrives on the dashboard.
// verify stashes the raw bytes so HMAC-authenticated webhooks (WhatsApp's
// X-Hub-Signature-256, Stripe) can validate against exactly what was sent,
// since these parsers consume the stream before per-route express.raw() can run.
const express = require('express');

const keepRaw = (req, res, buf) => { req.rawBody = buf; };

// → [json, urlencoded] middlewares (fresh instances per call).
function hostBodyParsers() {
  return [
    express.json({ limit: '50mb', verify: keepRaw }),
    express.urlencoded({ extended: false, verify: keepRaw }),
  ];
}

module.exports = { hostBodyParsers };
