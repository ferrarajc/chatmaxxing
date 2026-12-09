/**
 * Unit test for lambda/shared/account-math.ts AND the seed data's balance invariant.
 *
 * Offline — no network, no AWS. Bundled with esbuild like test-contribution-limits.mjs.
 *
 * WHY THIS EXISTS: there was no cash field at all. `account.balance` and the holdings
 * array were authored independently, so the residual between them was meaningless —
 * positive in six accounts and NEGATIVE in four. A task expert handed $4,800 by
 * get_accounts and $3,923 by get_holdings, with nothing anywhere relating the two,
 * reported $4,800 of CASH plus $3,923 of holdings. A client was told she had money that
 * did not exist.
 *
 * The invariant block at the bottom is the important half. Nothing in lambda/tests
 * previously asserted that an execute-task balance mutation was correct, which is how
 * "a sale destroys money" survived in the codebase.
 *
 * Usage:
 *   node lambda/tests/test-account-math.mjs
 */

import { execFileSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');

function bundle(srcRel, name) {
  const outDir = mkdtempSync(path.join(tmpdir(), `${name}-`));
  const outFile = path.join(outDir, `${name}.mjs`);
  execFileSync('npx', ['esbuild', path.join(ROOT, srcRel), '--bundle', '--platform=node', '--format=esm', `--outfile=${outFile}`, '--log-level=error'], {
    cwd: ROOT, shell: process.platform === 'win32', stdio: 'inherit',
  });
  return { outFile, outDir };
}

const am = bundle('lambda/shared/account-math.ts', 'account-math');
const cd = bundle('lambda/shared/client-defaults.ts', 'client-defaults');

const {
  holdingValue, investedValue, cashOf, accountBalance,
  recomputeAccounts, portfolioTotal, applyCashDelta, transferValue,
  describeCashAvailability,
} = await import(pathToFileURL(am.outFile).href);

const ty = bundle('lambda/shared/types.ts', 'types');
const { summarizeAccounts } = await import(pathToFileURL(ty.outFile).href);

// Importing this at all exercises the load-time invariant in client-defaults.ts, which
// THROWS on drifting seed data. If the seed is wrong this test fails at import.
const { DEFAULT_CLIENT_DATA } = await import(pathToFileURL(cd.outFile).href);

// Same deal for the harness fixtures: the import runs their own load-time invariant.
const tc = bundle('lambda/shared/test-client-defaults.ts', 'test-client-defaults');
const { TEST_CLIENT_DATA, TEST_CLIENT_IDS } = await import(pathToFileURL(tc.outFile).href);

let passed = 0, failed = 0;
function check(label, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? `  — ${detail}` : ''}`); }
}
function group(name, fn) { console.log(`\n${name}`); fn(); }

// Jordan's taxable account — the one from the reported conversation.
const HOLDINGS = [
  { accountId: 'acc-302', shares: 25.0, price: 156.90, value: 3923 },
  { accountId: 'acc-301', shares: 61.6, price: 218.40, value: 13453 },
];
const TAXABLE = { id: 'acc-302', type: 'Taxable Account', balance: 4800, cash: 877 };

group('The reported account: $4,800 total = $3,923 invested + $877 cash', () => {
  check('investedValue is 3923', investedValue(HOLDINGS, 'acc-302') === 3923, String(investedValue(HOLDINGS, 'acc-302')));
  check('cashOf is 877 — NOT 4800', cashOf(TAXABLE, HOLDINGS) === 877, String(cashOf(TAXABLE, HOLDINGS)));
  check('accountBalance reconstructs 4800', accountBalance(TAXABLE, HOLDINGS) === 4800, String(accountBalance(TAXABLE, HOLDINGS)));
  check('cash + invested === balance', cashOf(TAXABLE, HOLDINGS) + investedValue(HOLDINGS, 'acc-302') === TAXABLE.balance);
});

group('holdingValue — one rounding rule', () => {
  check('25 x 156.90 = 3923 (rounds .5 up)', holdingValue(25, 156.90) === 3923, String(holdingValue(25, 156.90)));
  check('142.3 x 218.40 = 31078, not the 31072 that was seeded', holdingValue(142.3, 218.40) === 31078, String(holdingValue(142.3, 218.40)));
});

group('cashOf — migration fallback for records written before `cash` existed', () => {
  const legacy = { id: 'acc-302', type: 'Taxable Account', balance: 4800 };  // no cash key
  check('falls back to balance - invested', cashOf(legacy, HOLDINGS) === 877, String(cashOf(legacy, HOLDINGS)));
  // Four seeded accounts used to have holdings worth MORE than their balance; a negative
  // "cash available" leaking into a prompt is the exact class of nonsense being removed.
  const underwater = { id: 'acc-301', type: 'Roth IRA', balance: 10000 };
  check('never returns negative', cashOf(underwater, HOLDINGS) === 0, String(cashOf(underwater, HOLDINGS)));
  const nanCash = { id: 'acc-302', type: 'Taxable Account', balance: 4800, cash: NaN };
  check('NaN cash falls back rather than propagating', cashOf(nanCash, HOLDINGS) === 877, String(cashOf(nanCash, HOLDINGS)));
});

group('recomputeAccounts / portfolioTotal', () => {
  const accts = [TAXABLE, { id: 'acc-301', type: 'Roth IRA', balance: 13655, cash: 202 }];
  const out = recomputeAccounts(accts, HOLDINGS);
  check('taxable balance stays 4800', out[0].balance === 4800, String(out[0].balance));
  check('roth balance = 202 + 13453 = 13655', out[1].balance === 13655, String(out[1].balance));
  check('portfolioTotal sums balances', portfolioTotal(out) === 18455, String(portfolioTotal(out)));
  check('idempotent', JSON.stringify(recomputeAccounts(out, HOLDINGS)) === JSON.stringify(out));
});

// ── The mutation semantics each task must obey ──────────────────────────────
group('Buy funded from CASH: cash down, total UNCHANGED', () => {
  const r = applyCashDelta([TAXABLE], HOLDINGS, 'acc-302', -500);
  check('allowed ($500 <= $877)', r.ok === true);
  check('cash 877 -> 377', r.accounts[0].cash === 377, String(r.accounts[0].cash));
  // Shares bought with that cash raise invested by the same $500, so the total holds.
  const after = [...HOLDINGS, { accountId: 'acc-302', shares: 3.187, price: 156.90, value: 500 }];
  check('total still 4800', accountBalance(r.accounts[0], after) === 4800, String(accountBalance(r.accounts[0], after)));
});

group('Insufficient cash is refused — the $4,800-from-$877 case', () => {
  const r = applyCashDelta([TAXABLE], HOLDINGS, 'acc-302', -4800);
  check('refused', r.ok === false);
  check('reports $877 available for the message', r.available === 877, String(r.available));
  check('accounts untouched', r.accounts[0].cash === 877);
});

group('Sale: proceeds become cash, total UNCHANGED (money stops vanishing)', () => {
  // Selling the whole $3,923 position: shares go, cash arrives.
  const r = applyCashDelta([TAXABLE], HOLDINGS, 'acc-302', +3923);
  check('cash 877 -> 4800', r.accounts[0].cash === 4800, String(r.accounts[0].cash));
  const noHoldings = HOLDINGS.filter(h => h.accountId !== 'acc-302');
  check('total STILL 4800 (it used to drop to 877)',
    accountBalance(r.accounts[0], noHoldings) === 4800, String(accountBalance(r.accounts[0], noHoldings)));
});

group('Withdrawal: cash down AND total down', () => {
  const r = applyCashDelta([TAXABLE], HOLDINGS, 'acc-302', -877);
  check('allowed for exactly the cash on hand', r.ok === true);
  check('cash -> 0', r.accounts[0].cash === 0, String(r.accounts[0].cash));
  check('total drops to the invested value', accountBalance(r.accounts[0], HOLDINGS) === 3923,
    String(accountBalance(r.accounts[0], HOLDINGS)));
  check('one cent more is refused', applyCashDelta([TAXABLE], HOLDINGS, 'acc-302', -877.01).ok === false);
});

group('applyCashDelta edge cases', () => {
  check('unknown account is refused', applyCashDelta([TAXABLE], HOLDINGS, 'acc-999', -1).ok === false);
  check('zero delta is allowed', applyCashDelta([TAXABLE], HOLDINGS, 'acc-302', 0).ok === true);
  check('other accounts are untouched',
    applyCashDelta([TAXABLE, { id: 'acc-301', type: 'Roth IRA', balance: 13655, cash: 202 }], HOLDINGS, 'acc-302', -100)
      .accounts[1].cash === 202);
});

// ── In-kind transfer (Roth conversion) ──────────────────────────────────────
// A conversion is an INTERNAL move at the same custodian, and converting in kind is
// standard — so it is capped by the source account's TOTAL value, not its cash.
// Capping it by cash broke the flagship "Roth conversion strategy" demo: Alex's
// Traditional IRA holds $128,450 but only $1,897 of it is cash.
group('transferValue — Roth conversion moves value, not just cash', () => {
  const accts = [
    { id: 'trad', type: 'Traditional IRA', balance: 128450, cash: 1897 },
    { id: 'roth', type: 'Roth IRA', balance: 45230, cash: 779 },
  ];
  const hold = [
    { accountId: 'trad', ticker: 'BFBI', name: 'Bond Income', shares: 1042.8, price: 98.30, value: 102507 },
    { accountId: 'trad', ticker: 'BFIN', name: 'International', shares: 274.5, price: 87.60, value: 24046 },
    { accountId: 'roth', ticker: 'BF500', name: '500 Index', shares: 103.7, price: 218.40, value: 22648 },
    { accountId: 'roth', ticker: 'BFGR', name: 'Growth', shares: 63.9, price: 341.20, value: 21803 },
  ];

  const r = transferValue(accts, hold, 'trad', 'roth', 50000);
  check('$50,000 conversion is ALLOWED (was refused when capped by cash)', r.ok === true);

  const tradAfter = r.accounts.find(a => a.id === 'trad');
  const rothAfter = r.accounts.find(a => a.id === 'roth');
  check('source drops by ~50,000', Math.abs(tradAfter.balance - 78450) <= 5, String(tradAfter.balance));
  check('destination rises by ~50,000', Math.abs(rothAfter.balance - 95230) <= 5, String(rothAfter.balance));
  check('portfolio total is preserved', Math.abs(portfolioTotal(r.accounts) - 173680) <= 5,
    String(portfolioTotal(r.accounts)));

  check('source cash fully used first (1897 -> 0)', tradAfter.cash === 0, String(tradAfter.cash));
  check('destination cash gained it (779 -> 2676)', rothAfter.cash === 2676, String(rothAfter.cash));

  // The remainder moved IN KIND — the Roth now holds the bond fund it did not before.
  const rothBFBI = r.holdings.find(h => h.accountId === 'roth' && h.ticker === 'BFBI');
  check('positions moved in kind (Roth now holds BFBI)', !!rothBFBI && rothBFBI.shares > 0,
    rothBFBI ? String(rothBFBI.shares) : 'absent');
  check('both accounts still satisfy balance = cash + invested',
    cashOf(tradAfter, r.holdings) + investedValue(r.holdings, 'trad') === tradAfter.balance &&
    cashOf(rothAfter, r.holdings) + investedValue(r.holdings, 'roth') === rothAfter.balance);

  // Merging into an existing position rather than duplicating it.
  const rothBF500 = r.holdings.filter(h => h.accountId === 'roth' && h.ticker === 'BF500');
  check('no duplicate positions created', rothBF500.length === 1, `${rothBF500.length} BF500 rows`);

  check('more than the account is worth is refused',
    transferValue(accts, hold, 'trad', 'roth', 200000).ok === false);
  const full = transferValue(accts, hold, 'trad', 'roth', 128450);
  check('full-balance conversion empties the source',
    full.ok === true && full.accounts.find(a => a.id === 'trad').balance === 0,
    String(full.accounts.find(a => a.id === 'trad').balance));
});

// ── The seed invariant, across every persona ────────────────────────────────
group('SEED DATA — balance === cash + Σ holdings, for all 4 personas', () => {
  const clients = Object.entries(DEFAULT_CLIENT_DATA);
  check('four personas loaded', clients.length === 4, `got ${clients.length}`);

  for (const [key, c] of clients) {
    let sumBalances = 0;
    for (const a of c.accounts) {
      const invested = c.holdings.filter(h => h.accountId === a.id).reduce((s, h) => s + h.value, 0);
      check(`${key} ${a.id}: ${a.balance} = ${a.cash} cash + ${invested} invested`,
        a.cash + invested === a.balance, `off by ${a.balance - a.cash - invested}`);
      check(`${key} ${a.id}: cash >= 0`, a.cash >= 0, String(a.cash));
      sumBalances += a.balance;
    }
    check(`${key}: totalBalance ${c.totalBalance} === Σ balances`, sumBalances === c.totalBalance, String(sumBalances));
  }

  // Every holding's value must equal shares x price — a $5.72 discrepancy was hiding
  // in the seed data and only became load-bearing once cash was the residual.
  let holdingsChecked = 0, holdingsBad = 0;
  for (const [, c] of clients) {
    for (const h of c.holdings) {
      holdingsChecked++;
      if (h.value !== holdingValue(h.shares, h.price)) holdingsBad++;
    }
  }
  check(`all ${holdingsChecked} holdings satisfy value === round(shares x price)`, holdingsBad === 0, `${holdingsBad} bad`);
});

// Jordan's taxable account is the demo the fix is judged on.
group('Jordan acc-302 renders exactly $4,800 / $3,923 / $877', () => {
  const jordan = Object.values(DEFAULT_CLIENT_DATA).find(c => c.name === 'Jordan Williams');
  const acct = jordan?.accounts.find(a => a.id === 'acc-302');
  check('balance 4800', acct?.balance === 4800, String(acct?.balance));
  check('cash 877', acct?.cash === 877, String(acct?.cash));
  check('invested 3923', investedValue(jordan.holdings, 'acc-302') === 3923, String(investedValue(jordan.holdings, 'acc-302')));
  check('Jordan is they/them', jordan?.pronouns === 'they/them', String(jordan?.pronouns));
});

// ── The authoritative cash statement injected into task-expert prompts ──────────
//
// Three live chats told a client a wrong cash figure, each by a different route: a fund
// position's value quoted as cash, a number lifted from a worked example in the prompt,
// and the balance identity recited inside out ("$67,890 in total, which includes $67,890
// already invested and no cash available", of an account holding $6,385). The model is
// no longer asked to derive any of it; these assert what it is handed instead.
group('describeCashAvailability states the fact and nothing else', () => {
  const accts = [
    { id: 'acc-003', type: 'Taxable Account', balance: 68890, cash: 6385 },
    { id: 'acc-001', type: 'Roth IRA', balance: 45230, cash: 0 },
  ];
  const out = describeCashAvailability(accts, [], true);

  check('names the real cash figure', out.includes('$6,385 available in cash'), out.slice(0, 60));
  check('a zero-cash account says so in words', out.includes('Roth IRA (acc-001) — no cash available.'), out);

  // The complaint that prompted this: balances are irrelevant to "how will you pay".
  check('never states an account total', !out.includes('68,890') && !out.includes('45,230'), out);
  check('never states an invested amount', !/invested (?:balance|amount)s? of|\$[\d,]+ (?:already )?invested/i.test(out), out);
  check('forbids quoting totals', out.includes('Never quote an account total'), out);
  check('zero-cash branch forbids mentioning balances', out.includes('do NOT mention balances'), out);
});

group('describeCashAvailability degrades by going silent, not by guessing', () => {
  const degraded = describeCashAvailability([], [], false);
  check('flags the read failure', degraded.includes('UNAVAILABLE THIS TURN'), degraded.slice(0, 50));
  check('forbids stating any figure', degraded.includes('Do NOT state any balance, cash or invested amount'), degraded);
  // The header line is the stale thing, so it must be disclaimed rather than trusted.
  check('disclaims the prompt header too', degraded.includes('"Client accounts" line above'), degraded);
  check('contains no dollar figure at all', !/\$[\d]/.test(degraded), degraded);
  // "no accounts" and "could not read the accounts" must not collapse together.
  check('live:true with no accounts also degrades', describeCashAvailability([], [], true).includes('UNAVAILABLE'), '');
});

// A dollar amount with no noun after it is the shape that started all of this: an expert
// handed one unlabelled number decided it was cash.
group('summarizeAccounts never emits a nounless dollar figure', () => {
  const withCash = summarizeAccounts([{ id: 'acc-003', type: 'Taxable Account', balance: 68890, cash: 6385 }]);
  const noCash   = summarizeAccounts([{ id: 'acc-003', type: 'Taxable Account', balance: 68890 }]);
  check('with cash, labels both numbers', withCash === 'Taxable Account (acc-003): $68,890 total incl. $6,385 cash', withCash);
  check('without cash, still says "total"', noCash === 'Taxable Account (acc-003): $68,890 total', noCash);
  for (const [label, out] of [['with cash', withCash], ['without cash', noCash]]) {
    check(`${label}: every $ figure is followed by a noun`,
      [...out.matchAll(/\$[\d,]+(?!\d)(.{0,7})/g)].every(m => /^\s+(total|cash)/.test(m[1])), out);
  }
});

// When the live account read fails, the posted profile's figures are the ones that may be
// frozen at seed time. The prompt ALSO tells every expert to state no figure — but prose is
// precisely what failed three times here, so the renderer must be incapable of printing one.
group('summarizeAccounts withholds figures when the read failed', () => {
  const stale = summarizeAccounts([
    { id: 'acc-001', type: 'Roth IRA', balance: 45230, cash: 1200, figuresUnavailable: true },
    { id: 'acc-003', type: 'Taxable Account', balance: 68890, figuresUnavailable: true },
  ]);
  check('emits no dollar sign at all', !stale.includes('$'), stale);
  check('leaks neither the balance nor the cash digits', !/45,?230|68,?890|1,?200/.test(stale), stale);
  check('still names each account so an expert can ask which to use',
    stale.includes('Roth IRA (acc-001)') && stale.includes('Taxable Account (acc-003)'), stale);
  check('says the figure is unavailable rather than implying zero',
    !/\b0\b|zero|no cash|\$0/i.test(stale) && /unavailable/i.test(stale), stale);

  // The flag is per-account, so a mixed array must not suppress the good rows.
  const mixed = summarizeAccounts([
    { id: 'acc-001', type: 'Roth IRA', balance: 45230, cash: 1200 },
    { id: 'acc-003', type: 'Taxable Account', balance: 68890, figuresUnavailable: true },
  ]);
  check('a live row keeps its figures', mixed.includes('$45,230 total incl. $1,200 cash'), mixed);
  check('the unavailable row still prints none', !mixed.includes('68,890'), mixed);
});

// The 19 live conversation harnesses post synthetic client ids. Once autopilot-turn began
// reading accounts from DynamoDB, an id that is absent means "could not read the accounts",
// so every harness silently moved onto the degraded path — passing its own assertions while
// no longer testing the feature. These fixtures are what reconnect them, so their shape is
// worth asserting offline rather than discovering against a deployed API.
group('harness fixtures are complete and consistent', () => {
  check('one fixture per harness id', TEST_CLIENT_IDS.length === 19, String(TEST_CLIENT_IDS.length));
  check('ids are exactly test-001..test-019',
    TEST_CLIENT_IDS.join(',') === Array.from({ length: 19 }, (_, i) => `test-${String(i + 1).padStart(3, '0')}`).join(','),
    TEST_CLIENT_IDS.join(','));

  for (const id of TEST_CLIENT_IDS) {
    const c = TEST_CLIENT_DATA[id];
    const accts = c.accounts ?? [];
    const inv = (c.holdings ?? []).reduce((s, h) => s + h.value, 0);
    check(`${id}: balance identity holds`,
      accts.length === 1 && accts[0].cash + inv === accts[0].balance,
      `${accts[0]?.cash} + ${inv} != ${accts[0]?.balance}`);
    check(`${id}: has something to sell or exchange`, (c.holdings ?? []).length > 0, 'no holdings');
    check(`${id}: cash is a real slice, not the whole account`,
      accts[0].cash > 0 && accts[0].cash < accts[0].balance,
      `cash ${accts[0]?.cash} of ${accts[0]?.balance}`);
  }

  // place-purchase asks for $3,000. If cash covered every amount the "not enough cash,
  // here are the two real choices" branch would never be reached by any harness.
  const alexCash = TEST_CLIENT_DATA['test-005'].accounts[0].cash;
  check('test-005 cash covers a $3,000 buy but not a $5,000 one',
    alexCash >= 3000 && alexCash < 5000, String(alexCash));
});

// Guard direction matters more than the guard: inverted, it writes test-0NN into the real
// clients table. Fail-closed means an unrecognised table name is treated as production.
group('the non-prod data guard is fail-closed', () => {
  const isNonProd = (t) => /-(dev|test|staging)$/.test(t ?? '');
  for (const t of ['bobs-clients-dev', 'bobs-clients-test', 'bobs-clients-staging']) {
    check(`${t} → seeds fixtures`, isNonProd(t) === true, t);
  }
  for (const t of ['bobs-clients', 'bobs-clients-prod', 'bobs-clients-dev-2', 'clients', '', undefined]) {
    check(`${JSON.stringify(t)} → withholds fixtures`, isNonProd(t) === false, String(t));
  }
});

rmSync(tc.outDir, { recursive: true, force: true });
rmSync(ty.outDir, { recursive: true, force: true });
rmSync(am.outDir, { recursive: true, force: true });
rmSync(cd.outDir, { recursive: true, force: true });

console.log(`\n${failed === 0 ? '✓ PASS' : '✗ FAIL'} — ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
