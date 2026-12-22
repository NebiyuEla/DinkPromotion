const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const filename = path.resolve(__dirname, '../src/lib/partial-refund.ts');
let helper;
if (process.features.typescript) {
  helper = require(filename);
} else {
  const ts = require('typescript');
  const js = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled._compile(js, filename);
  helper = compiled.exports;
}

test('full and partial refunds use the customer price', () => {
  assert.equal(helper.partialRefundMinor(292200, 1948, '1948'), 292200);
  assert.equal(helper.partialRefundMinor(292200, 1948, '974'), 146100);
  assert.equal(helper.partialRefundMinor(100, 3, '1'), 33);
  assert.equal(helper.partialRefundMinor(100, 3, '2'), 67);
});
test('invalid or missing provider quantities cannot trigger a refund', () => {
  for (const remains of [null, '', '0', '-1', '1949', '12.5', 'unknown', '1e3']) {
    assert.equal(helper.partialRefundMinor(292200, 1948, remains), null);
  }
  assert.equal(helper.partialRefundMinor(100, 0, '1'), null);
  assert.equal(helper.partialRefundMinor(-1, 1, '1'), null);
});
