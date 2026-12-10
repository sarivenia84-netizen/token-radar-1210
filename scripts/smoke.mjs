// Smoke test: verify dashboard/app.js runs without throwing
// Uses node stdlib only — no bundlers, no DOM

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const repoRoot = resolve();
const appPath = resolve(repoRoot, 'out', 'dashboard', 'app.js');
const dataPath = resolve(repoRoot, 'out', 'dashboard', 'data.js');

// Minimal DOM stub - just enough for app.js to run
const domWindow = {
  getElementById: (id) => {
    // All elements just need innerHTML, appendChild, style, and for filters: options array
    const el = {
      innerHTML: '', textContent: '', style: {}, appendChild: () => {}, addEventListener: () => {}
    };
    // Add options property for select elements
    if (id === 'category-filter' || id === 'chain-filter') {
      el.options = [];
    }
    return el;
  },
  querySelector: () => null,
  createElement: () => {
    const el = { innerHTML: '', textContent: '', style: {}, appendChild: () => {}, addEventListener: () => {} };
    el.style = el.style || {};
    if (el.tagName === 'SELECT') el.options = [];
    return el;
  },
  location: { hash: '' },
  addEventListener: () => {},
};

const domGlobal = globalThis;
domGlobal.location = domWindow.location;
domGlobal.window = domWindow;
domGlobal.document = {
  getElementById: domWindow.getElementById,
  querySelector: domWindow.querySelector,
  createElement: domWindow.createElement,
  body: {},
};

try {
  // Evaluate data.js
  const dataCode = readFileSync(dataPath, 'utf8');
  eval(dataCode);

  // Evaluate app.js
  const appCode = readFileSync(appPath, 'utf8');
  eval(appCode);

  console.log('dashboard smoke OK');
  process.exit(0);
} catch (err) {
  console.error('dashboard smoke FAILED:', err.message);
  process.exit(1);
}