#!/usr/bin/env node
/**
 * Build-time helper for Capacitor native mobile builds (FL-10, FL-15).
 * Validates FLOWLEDGER_API_URL (must be HTTPS and non-localhost in production)
 * and injects/updates <meta name="api-base-url" content="..."> in frontend/index.html.
 * Use --reset after cap:sync to remove the injected meta tag so tracked files stay clean.
 */
const fs = require('fs');
const path = require('path');

const indexPath = path.resolve(__dirname, '..', 'frontend', 'index.html');
const existingMetaRe = /\s*<meta\s+name=["']api-base-url["'][^>]*>\r?\n?/i;

if (process.argv.includes('--reset')) {
  const html = fs.readFileSync(indexPath, 'utf8');
  if (existingMetaRe.test(html)) {
    fs.writeFileSync(indexPath, html.replace(existingMetaRe, '\n'), 'utf8');
    console.log('Removed api-base-url meta tag from frontend/index.html');
  } else {
    console.log('frontend/index.html already clean (no api-base-url meta tag).');
  }
  process.exit(0);
}

const rawUrl = (process.env.FLOWLEDGER_API_URL || '').trim().replace(/\/+$/, '');
const allowLocalhost = process.argv.includes('--allow-localhost');

if (!rawUrl) {
  console.error('ERROR: FLOWLEDGER_API_URL is required before syncing native mobile builds.');
  console.error('Example: FLOWLEDGER_API_URL=https://api.yourdomain.com npm run cap:prepare');
  process.exit(1);
}

let parsed;
try {
  parsed = new URL(rawUrl);
} catch {
  console.error(`ERROR: Invalid FLOWLEDGER_API_URL "${rawUrl}".`);
  process.exit(1);
}

const isLocalhost = ['localhost', '127.0.0.1', '0.0.0.0'].includes(parsed.hostname);
if (!allowLocalhost && isLocalhost) {
  console.error('ERROR: FLOWLEDGER_API_URL cannot point to localhost for production mobile builds (use --allow-localhost for emulator testing).');
  process.exit(1);
}
if (!allowLocalhost && parsed.protocol !== 'https:') {
  console.error('ERROR: FLOWLEDGER_API_URL must use https:// for production mobile builds.');
  process.exit(1);
}

let html = fs.readFileSync(indexPath, 'utf8');
const metaTag = `<meta name="api-base-url" content="${rawUrl}" />`;

if (existingMetaRe.test(html)) {
  html = html.replace(existingMetaRe, `\n  ${metaTag}\n`);
} else {
  html = html.replace('</head>', `  ${metaTag}\n</head>`);
}

fs.writeFileSync(indexPath, html, 'utf8');
console.log(`Configured frontend/index.html api-base-url -> ${rawUrl}`);
console.log('Run "npm run cap:reset" after "npm run cap:sync" before committing.');
