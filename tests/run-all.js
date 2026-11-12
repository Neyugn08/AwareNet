// Runs every test suite in this folder in sequence; exits non-zero if any fails.
// Needs Playwright's Chromium (cd training/collector && npm install). On WSL/minimal Linux,
// system libraries may need LD_LIBRARY_PATH — see docs/testing.md.
const { spawnSync } = require('child_process');
const path = require('path');

let failed = 0;
for (const file of ['synthetic.test.js', 'extension.test.js', 'popup.test.js', 'hijack.test.js', 'exposure-dismiss.test.js', 'risk-score.test.js', 'gambling-host.test.js', 'visible-time.test.js', 'exposure-background.test.js', 'text-decision.test.js', 'offscreen-language.test.js', 'page-scan.test.js', 'edu-explainer.test.js', 'collector.test.js']) {
  console.log(`\n=== ${file}`);
  const result = spawnSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit' });
  if (result.status !== 0) failed++;
}
console.log(failed ? `\n${failed} suite(s) FAILED` : '\nAll suites passed');
process.exit(failed ? 1 : 0);
