#!/usr/bin/env node
/**
 * Baseline HTML & Accessibility (a11y) check for CI (FL-10, FL-15).
 * Validates landmark structure, language attribute, skip link, modal ARIA attributes,
 * image alt text, button accessible names, and ensures no environment API URL is leaked in tracked HTML.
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
if (/<meta\s+name=["']api-base-url["']/i.test(html)) {
  errors.push('Tracked frontend/index.html must not contain a hardcoded <meta name="api-base-url">. Run "npm run cap:reset".');
}

const modalOverlays = html.match(/<div[^>]*class=["'][^"']*modal-overlay[^"']*["'][^>]*>/gi) || [];
for (const tag of modalOverlays) {
  if (!/role=["']dialog["']/i.test(tag) || !/aria-modal=["']true["']/i.test(tag)) {
    errors.push(`Modal overlay missing role="dialog" or aria-modal="true": ${tag}`);
  }
}

const imgTags = html.match(/<img\b[^>]*>/gi) || [];
for (const img of imgTags) {
  if (!/\balt=/i.test(img)) {
    errors.push(`<img> missing alt attribute: ${img}`);
  }
}

const buttonRe = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
let match;
let buttonCount = 0;
while ((match = buttonRe.exec(html)) !== null) {
  buttonCount++;
  const attrs = match[1];
  const innerText = match[2].replace(/<[^>]+>/g, '').trim();
  const hasLabel = /\baria-label=["'][^"']+["']/i.test(attrs) || /\btitle=["'][^"']+["']/i.test(attrs);
  if (!innerText && !hasLabel) {
    errors.push(`Button without accessible text, aria-label, or title: <button${attrs}>`);
  }
}

if (errors.length > 0) {
  console.error('Frontend accessibility baseline check failed:');
  for (const e of errors) console.error('  -', e);
  process.exit(1);
}

console.log(`Frontend accessibility baseline OK (${modalOverlays.length} dialog modals, ${buttonCount} buttons, ${imgTags.length} images verified).`);
