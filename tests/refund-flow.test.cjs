const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { stripTypeScriptTypes } = require('node:module');
const path = require('node:path');

function compile(source) {
  if (stripTypeScriptTypes) return stripTypeScriptTypes(source);
  const ts = require('typescript');
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}
const source = fs.readFileSync(path.resolve(__dirname, '../src/lib/orders.ts'), 'utf8');
const start = source.indexOf('export async function refundOrderToWalletOnce');
const end = source.indexOf('export async function applySuccessfulChapaPayment');
assert.ok(start >= 0 && end > start);
const refundSource = source.slice(start, end).replace('export async function', 'async function');
const helperSource = fs.readFileSync(path.resolve(__dirname, '../src/lib/partial-refund.ts'), 'utf8')
  .replace('export function', 'function');
const calculate = new Function(compile(helperSource) + '; return partialRefundMinor;')();

function fixture(remains = '974') {
  const order = { id: 'order1', userId: 'user1', status: 'PARTIAL', quantity: 1948,
    remains, amountMinor: 292200, payment: { id: 'payment1', status: 'SUCCESS', kind: 'ORDER', amountMinor: 292200 } };
  const ledger = [];
  let balance = 0;
  const tx = {
    $queryRaw: async () => [],
    order: { findUnique: async () => order },
    walletTransaction: {
      findUnique: async ({ where }) => ledger.find(w => w.reference === where.reference),
      findMany: async () => ledger.filter(w => w.type === 'ORDER_REFUND'),
      create: async ({ data }) => { ledger.push(data); return data; }
    },
    walletAccount: { upsert: async ({ create, update }) => {
      balance = balance ? balance + update.balanceMinor.increment : create.balanceMinor;
      return { balanceMinor: balance };
    } }
  };
  const prisma = { $transaction: async fn => fn(tx) };
  const refund = new Function('prisma','partialRefundMinor','OrderStatus','PaymentStatus','PaymentKind',
    'WalletTransactionType','AppError', compile(refundSource) + '; return refundOrderToWalletOnce;')(
      prisma, calculate, { PARTIAL: 'PARTIAL' }, { SUCCESS: 'SUCCESS' }, { ORDER: 'ORDER' },
      { ORDER_REFUND: 'ORDER_REFUND' }, Error);
  return { order, ledger, refund, balance: () => balance };
}

test('partial retries credit once and a later full refund credits only the difference', async () => {
  const f = fixture();
  await f.refund('order1', 'partial', true);
  await f.refund('order1', 'partial', true);
  assert.equal(f.balance(), 146100);
  assert.equal(f.ledger.length, 1);
  f.order.status = 'CANCELED';
  await f.refund('order1', 'cancelled');
  assert.equal(f.balance(), 292200);
  assert.equal(f.ledger.length, 2);
  assert.equal(f.ledger[1].paymentId, undefined);
});
test('invalid remaining quantities and unpaid wallet orders receive no credit', async () => {
  const f = fixture('9999');
  await f.refund('order1', 'partial', true);
  f.order.remains = '100';
  f.order.payment = null;
  await f.refund('order1', 'partial', true);
  assert.equal(f.balance(), 0);
  assert.equal(f.ledger.length, 0);
});
