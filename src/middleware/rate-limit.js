const expressRateLimit = require('express-rate-limit');

module.exports = options => expressRateLimit(Object.assign(Object.create(null), options));
