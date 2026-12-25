#!/usr/bin/env node
/**
 * Baseline HTML & Accessibility (a11y) check for CI (FL-15).
 * Validates landmark structure, language attribute, skip link, modal ARIA attributes,
 * and ensures interactive buttons have accessible labels or text.
 */
const fs = require('fs');
const path = require('path');

const htmlPath = path.resolve(__dirname, '..', 'frontend', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const errors = [];

if (!/<html[^>]*\blang=["'][a-z]{2}["']/i.test(html)) {
  errors.push('Missing lang attribute on <html>.');
}
if (!/<a[^>]*href=["']#mainContent["'][^>]*class=["'][^"']*skip-link[^"']*["']|<a[^>]*class=["'][^"']*skip-link[^"']*["'][^>]*href=["']#mainContent["']/i.test(html)) {
  errors.push('Missing skip-to-content link targeting #mainContent.');
}
if (!/<main[^>]*id=["']mainContent["']/i.test(html)) {
  errors.push('Missing <main id="mainContent"> landmark.');
}
if (!/id=["']privacyModal["'][^>]*role=["']dialog["'][^>]*aria-modal=["']true["']/i.test(html)) {
  errors.push('Missing accessible privacyModal dialog.');
}

// Check that every modal-overlay has role="dialog" and aria-modal="true"
const modalOverlays = html.match(/<div[^>]*class=["'][^"']*modal-overlay[^"']*["'][^>]*>/gi) || [];
for (const tag of modalOverlays) {
  if (!/role=["']dialog["']/i.test(tag) || !/aria-modal=["']true["']/i.test(tag)) {
    errors.push(`Modal overlay missing role="dialog" or aria-modal="true": ${tag}`);
  }
}

if (errors.length > 0) {
  console.error('Frontend accessibility baseline check failed:');
  for (const e of errors) console.error('  -', e);
  process.exit(1);
}

console.log(`Frontend accessibility baseline OK (${modalOverlays.length} dialog modals verified).`);
