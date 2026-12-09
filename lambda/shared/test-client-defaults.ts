// ── Fixtures for the 19 live conversation harnesses in lambda/tests ─────────
//
// WHY THIS EXISTS: every harness in lambda/tests posts a synthetic `clientId`
// (`test-001` … `test-019`) that existed NOWHERE. That was harmless while
// `autopilot-turn` used the posted `clientProfile` verbatim. It stopped being
// harmless the moment the handler started reading accounts from DynamoDB:
// `fetchAccounts` returns null for a client it cannot find, and null means
// "we could not read the accounts", which puts EVERY expert into the degraded
// branch — forbidden to state any balance, forbidden to offer cash as a funding
// source, answering "let me pull that up" to a question it can never answer.
//
// So all 19 harnesses silently stopped exercising the real path and started
// exercising the failure path instead. The suite still "passed" its own
// assertions; it was simply no longer testing the feature. Seeding these rows is
// what reconnects them.
//
// Two further harnesses were worse than merely unrepresentative: place-sale and
// exchange-funds ask the expert to sell or move a position, and their posted
// profiles carry NO holdings. Since those experts now read holdings live, they
// correctly saw an empty portfolio and were being asked to sell nothing. Hence
// the holdings below — a harness cannot test a sale without something to sell.
//
// SHAPE: `clientId`, `name`, and each account's `type`/`id`/`balance` are copied
// verbatim from the harness files, so no harness needs editing and no existing
// assertion moves. Only `cash` and `holdings` are added — the two things the
// posted profiles never carried and the live read now supplies.
//
// NEVER SEEDED TO PROD. reset-all-data writes these only when the clients table
// carries a stage suffix; see the guard there, which is fail-closed.

import { AccountEntry, HoldingEntry } from './client-defaults';
import { FUND_PRICES } from './fund-catalog';

export interface TestClientData {
  clientId: string;
  name: string;
  phone: string;
  accounts: AccountEntry[];
  holdings: HoldingEntry[];
  totalBalance: number;
}

/**
 * Build a holding from the shared fund catalog, so BOTH the name and the seed NAV
 * come from the one derived source (`FUND_PRICES`, itself built from
 * `FundDef.seedNav`). `value === shares × price` therefore holds by construction
 * and a fixture cannot drift from the lineup the experts offer.
 */
function holding(ticker: string, accountId: string, shares: number): HoldingEntry {
  const fund = FUND_PRICES[ticker];
  if (!fund) throw new Error(`test fixture: ${ticker} is not in the fund catalog`);
  return {
    name: fund.name, ticker, accountId, shares,
    price: fund.price, change: 0, value: Math.round(shares * fund.price),
  };
}

// Alex's single Roth IRA: $45,000 total = $40,624 invested + $4,376 cash.
// The cash slice is deliberately mid-sized. It COVERS the $3,000 purchase the
// place-purchase harness asks for (so the expert offers both funding sources) but
// NOT a $5,000 one, which is the branch that used to promise a split the write
// path rejects. All-cash would have left both of those untested.
function alexRothIra(): { accounts: AccountEntry[]; holdings: HoldingEntry[]; totalBalance: number } {
  const holdings = [
    holding('BF500', 'acc-001', 150),  // 150 × 218.40 = 32,760
    holding('BFBI', 'acc-001', 80),    //  80 ×  98.30 =  7,864
  ];
  const invested = holdings.reduce((s, h) => s + h.value, 0);
  const balance = 45000;
  return {
    accounts: [{ type: 'Roth IRA', balance, cash: balance - invested, id: 'acc-001', change: 1.8 }],
    holdings,
    totalBalance: balance,
  };
}

// Maria's single Traditional IRA: $120,000 total = $116,850 invested + $3,150 cash.
// Small cash slice on purpose — the withdrawal / RMD / conversion harnesses that use
// her should be moving INVESTED money, not finding a convenient pile of cash.
function mariaTraditionalIra(): { accounts: AccountEntry[]; holdings: HoldingEntry[]; totalBalance: number } {
  const holdings = [
    holding('BF500', 'acc-trad-001', 400),  // 400 × 218.40 = 87,360
    holding('BFBI', 'acc-trad-001', 300),   // 300 ×  98.30 = 29,490
  ];
  const invested = holdings.reduce((s, h) => s + h.value, 0);
  const balance = 120000;
  return {
    accounts: [{ type: 'Traditional IRA', balance, cash: balance - invested, id: 'acc-trad-001', change: 0.9 }],
    holdings,
    totalBalance: balance,
  };
}

function alex(clientId: string): TestClientData {
  return { clientId, name: 'Alex Johnson', phone: '4842384838', ...alexRothIra() };
}

function maria(clientId: string): TestClientData {
  return { clientId, name: 'Maria Chen', phone: '4842384838', ...mariaTraditionalIra() };
}

/**
 * One entry per harness. The comment is the harness that posts that id, so a
 * renumbered or newly added harness is easy to keep in step.
 */
export const TEST_CLIENT_DATA: Record<string, TestClientData> = {
  'test-001': alex('test-001'),   // add-account-access
  'test-002': alex('test-002'),   // update-contact-info
  'test-003': alex('test-003'),   // update-beneficiaries
  'test-004': alex('test-004'),   // open-account
  'test-005': alex('test-005'),   // place-purchase
  'test-006': alex('test-006'),   // place-sale
  'test-007': alex('test-007'),   // exchange-funds
  'test-008': alex('test-008'),   // toggle-drip
  'test-009': alex('test-009'),   // setup-auto-invest
  'test-010': alex('test-010'),   // update-auto-invest
  'test-011': alex('test-011'),   // pause-auto-invest
  'test-012': maria('test-012'),  // request-withdrawal
  'test-013': maria('test-013'),  // setup-systematic-withdrawal
  'test-014': maria('test-014'),  // update-rmd-settings
  'test-015': alex('test-015'),   // initiate-rollover
  'test-016': maria('test-016'),  // roth-conversion
  'test-017': alex('test-017'),   // request-tax-document
  'test-018': alex('test-018'),   // cancel-reschedule-callback
  'test-019': alex('test-019'),   // update-security
};

export const TEST_CLIENT_IDS = Object.keys(TEST_CLIENT_DATA);

// ── Same invariant as client-defaults.ts, for the same reason ────────────────
// Runs at module load and THROWS. A fixture whose balance disagrees with its cash
// plus holdings would reproduce, inside the test suite, the precise bug the suite
// exists to catch — an expert handed two unrelated numbers and left to reconcile
// them. A build failure is the right place to find that out.
for (const [key, client] of Object.entries(TEST_CLIENT_DATA)) {
  const where = `TEST_CLIENT_DATA.${key}`;

  if (client.clientId !== key) {
    throw new Error(`${where}: keyed as ${key} but carries clientId ${client.clientId}.`);
  }

  for (const h of client.holdings) {
    const expected = Math.round(h.shares * h.price);
    if (h.value !== expected) {
      throw new Error(
        `${where}: holding ${h.ticker} has value ${h.value}, but ` +
        `${h.shares} x ${h.price} = ${expected}. Fix the fixture.`,
      );
    }
    if (!client.accounts.some(a => a.id === h.accountId)) {
      throw new Error(`${where}: holding ${h.ticker} references unknown account ${h.accountId}.`);
    }
  }

  let totalOfBalances = 0;
  for (const account of client.accounts) {
    const invested = client.holdings
      .filter(h => h.accountId === account.id)
      .reduce((sum, h) => sum + h.value, 0);

    if (account.cash < 0) {
      throw new Error(`${where}: account ${account.id} has negative cash (${account.cash}).`);
    }
    if (account.cash + invested !== account.balance) {
      throw new Error(
        `${where}: account ${account.id} balance ${account.balance} != cash ${account.cash} ` +
        `+ invested ${invested} (= ${account.cash + invested}). Fix the fixture.`,
      );
    }
    totalOfBalances += account.balance;
  }

  if (totalOfBalances !== client.totalBalance) {
    throw new Error(
      `${where}: totalBalance ${client.totalBalance} != sum of account balances ${totalOfBalances}.`,
    );
  }
}
