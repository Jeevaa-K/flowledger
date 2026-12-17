const zlib = require('zlib');

const COMPRESSIBLE_RE = /^(text\/|application\/(?:json|javascript|ecmascript|manifest\+json|xml|x-javascript)|image\/svg\+xml)|\+json\b|\+xml\b/i;
const MIN_THRESHOLD_BYTES = 1024;

function appendVary(res, field) {
  const existing = res.getHeader('Vary');
  if (!existing) {
    res.setHeader('Vary', field);
    return;
  }
  const str = Array.isArray(existing) ? existing.join(', ') : String(existing);
  if (!str.toLowerCase().includes(field.toLowerCase())) {
    res.setHeader('Vary', `${str}, ${field}`);
  }
}

function shouldCompress(req, res) {
  if (req.method === 'HEAD') return false;
  if (res.statusCode === 204 || res.statusCode === 304) return false;
  if (res.getHeader('Content-Encoding')) return false;
  const cacheControl = String(res.getHeader('Cache-Control') || '');
  if (/no-transform/i.test(cacheControl)) return false;
  const contentType = String(res.getHeader('Content-Type') || '').split(';')[0].trim();
  if (!contentType) return false;
  return COMPRESSIBLE_RE.test(contentType);
}

/**
 * Zero-dependency gzip compression middleware using Node's built-in zlib.
 */
function compressionMiddleware(req, res, next) {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!/\bgzip\b/i.test(acceptEncoding)) {
    return next();
  }

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const origWriteHead = res.writeHead.bind(res);

  let gzip = null;
  let decided = false;

  const startGzip = () => {
    decided = true;
    res.removeHeader('Content-Length');
    res.setHeader('Content-Encoding', 'gzip');
    appendVary(res, 'Accept-Encoding');

    gzip = zlib.createGzip();
    gzip.on('data', (chunk) => {
      origWrite(chunk);
    });
    gzip.on('drain', () => {
      res.emit('drain');
    });
    gzip.on('end', () => {
      origEnd();
    });
    gzip.on('error', () => {
      origEnd();
    });
    res.once('close', () => {
      if (gzip && !gzip.destroyed) gzip.destroy();
    });
  };

  res.writeHead = function (statusCode, statusMessage, headers) {
    if (typeof statusMessage === 'object' && statusMessage !== null) {
      headers = statusMessage;
      statusMessage = undefined;
    }
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        res.setHeader(k, v);
      }
    }
    res.statusCode = statusCode;

    if (!decided) {
      if (shouldCompress(req, res)) {
        startGzip();
      } else {
        decided = true;
      }
    }
    return origWriteHead(statusCode, statusMessage);
  };

  res.write = function (chunk, encoding, cb) {
    if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }
    if (!decided) {
      if (shouldCompress(req, res)) {
        startGzip();
      } else {
        decided = true;
      }
    }
    if (gzip) {
      return gzip.write(chunk, encoding, cb);
    }
    return origWrite(chunk, encoding, cb);
  };

  res.end = function (chunk, encoding, cb) {
    if (typeof chunk === 'function') {
      cb = chunk;
      chunk = undefined;
      encoding = undefined;
    } else if (typeof encoding === 'function') {
      cb = encoding;
      encoding = undefined;
    }

    if (!decided) {
      const len = chunk ? Buffer.byteLength(chunk, encoding) : 0;
      if (len >= MIN_THRESHOLD_BYTES && shouldCompress(req, res)) {
        startGzip();
      } else {
        decided = true;
      }
    }

    if (gzip) {
      if (cb) res.once('finish', cb);
      if (chunk !== undefined && chunk !== null) {
        gzip.end(chunk, encoding);
      } else {
        gzip.end();
      }
      return res;
    }

    return origEnd(chunk, encoding, cb);
  };

  next();
}

module.exports = { compressionMiddleware };
