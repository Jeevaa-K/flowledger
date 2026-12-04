const express = require('express');
const { auth } = require('../middleware/auth');
const { isValidAmount } = require('../utils');
const { CURRENCIES, getAllRates, convertCurrency, isSupportedCurrency } = require('../services/currency');
const router = express.Router();

// ── Currencies & FX Rates ─────────────────────────────────────

// Public or authenticated list of supported currencies
router.get('/currencies', (req, res) => {
  res.json(Object.values(CURRENCIES));
});

// Rates relative to a base (defaults to user currency if logged in, or INR)
router.get('/currencies/rates', auth, (req, res) => {
  const userBase = req.user?.currency || 'INR';
  const base = req.query.base || userBase;
  if (req.query.base && !isSupportedCurrency(req.query.base)) {
    return res.status(400).json({ error: 'Unsupported currency' });
  }
  const data = getAllRates(base);
  res.json(data);
});

// Instant conversion endpoint (demo users may use this read-only utility)
router.post('/currencies/convert', auth, (req, res) => {
  const { amount, from, to, rate } = req.body;
  if (amount === undefined || !isValidAmount(amount, { allowZero: true, allowNegative: true })) {
    return res.status(400).json({ error: 'Valid numeric amount is required' });
  }
  if (from && !isSupportedCurrency(from)) return res.status(400).json({ error: 'Unsupported source currency' });
  if (to && !isSupportedCurrency(to)) return res.status(400).json({ error: 'Unsupported target currency' });
  if (rate !== undefined && rate !== null && rate !== '' && (!Number.isFinite(parseFloat(rate)) || parseFloat(rate) <= 0)) {
    return res.status(400).json({ error: 'Invalid custom exchange rate' });
  }
  const userBase = req.user?.currency || 'INR';
  const fromCurr = from || userBase;
  const toCurr = to || userBase;
  const result = convertCurrency(parseFloat(amount), fromCurr, toCurr, rate);
  res.json(result);
});

module.exports = router;

