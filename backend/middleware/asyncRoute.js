'use strict';

// Express 4 does not catch a rejected promise from an async handler: the request would
// hang and the error would only reach the unhandledRejection log. This passes it to the
// app's error handler (server.js), which answers 500.
function asyncRoute(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

module.exports = { asyncRoute };
