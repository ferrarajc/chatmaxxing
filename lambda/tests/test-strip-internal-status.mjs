/**
 * Unit test for stripInternalStatus() in lambda/shared/reply-hygiene.ts.
 *
 * Offline — no network, no AWS, no LLM.
 *
 * WHY THIS EXISTS: `response` goes verbatim to the CLIENT; `exitMessage` is written for
 * the human agent ("All fields collected — proposed action is ready for review."). A
 * task expert appended its exitMessage to the response, so mid-purchase a client was
 * told:
 *
 *   "Great, I'll proceed with that. All fields collected — proposed action is ready
 *    for review."
 *
 * The first sentence is fine. The second exposes internal machinery the client has no
 * idea exists. The prompt now separates the two audiences explicitly, but a prompt is a
 * suggestion — this is the rule.
 *
 * Note the shape of the fix: it is SENTENCE-granular, because the surrounding reply is
 * almost always good and only the bookkeeping clause has to go.
 *
 * Usage:
 *   node lambda/tests/test-strip-internal-status.mjs
 */

import { execFileSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'shared', 'reply-hygiene.ts');

const outDir = mkdtempSync(path.join(tmpdir(), 'strip-status-'));
const outFile = path.join(outDir, 'reply-hygiene.mjs');
execFileSync('npx', ['esbuild', SRC, '--bundle', '--platform=node', '--format=esm',
  `--outfile=${outFile}`, '--log-level=error'], {
  cwd: path.join(__dirname, '..', '..'),
  shell: process.platform === 'win32',
  stdio: 'inherit',
});

const { stripInternalStatus, stripFundShortlist, clientMentionedFunds } =
  await import(pathToFileURL(outFile).href);

// A small stand-in for FUND_PRICES. Using a fixed six keeps the expectations readable;
// the real catalog is 36 and the function is driven by whatever it is handed.
const CATALOG = {
  BF500:  { name: 'BobsFunds 500 Index' },
  BFGR:   { name: 'BobsFunds Growth' },
  BFBI:   { name: 'BobsFunds Bond Income' },
  BFIN:   { name: 'BobsFunds International' },
  BFESG:  { name: 'BobsFunds ESG' },
  BFST:   { name: 'BobsFunds Short Term' },
};
const shortlist = (text, extra = {}) => stripFundShortlist(text, { catalog: CATALOG, ...extra });

let passed = 0, failed = 0;
function eq(label, got, want) {
  if (got === want) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}\n      got:  ${JSON.stringify(got)}\n      want: ${JSON.stringify(want)}`); }
}
function group(name, fn) { console.log(`\n${name}`); fn(); }

const EXIT = 'All fields collected — proposed action is ready for review.';

group('The exact leak a client saw', () => {
  eq('drops the bookkeeping sentence, keeps the human one',
    stripInternalStatus("Great, I'll proceed with that. " + EXIT, EXIT),
    "Great, I'll proceed with that.");
  eq('also works when exitMessage was not passed',
    stripInternalStatus("Great, I'll proceed with that. " + EXIT, null),
    "Great, I'll proceed with that.");
});

group('Other internal phrasings', () => {
  eq('proposed action',
    stripInternalStatus("I'm setting that up now. The proposed action is ready for review.", null),
    "I'm setting that up now.");
  eq('autopilot',
    stripInternalStatus('One moment. Autopilot is handing back control to the agent.', null),
    'One moment.');
  eq('all required fields gathered',
    stripInternalStatus('Thanks! All required fields are gathered.', null),
    'Thanks!');
  eq('trailing em-dash left by a removal is tidied',
    stripInternalStatus('Setting that up for you now —', null),
    'Setting that up for you now');
});

group('Normal replies are untouched', () => {
  const keep = [
    "You have $877 available in cash in your Taxable Account. Would you like to use that, or fund it from your linked bank account?",
    'In your Taxable Account, you currently hold shares of BobsFunds ESG Leaders (BFESG).',
    "Sure, I can take care of that for you. Which account would you like to purchase into?",
    'I hope you have a great day, Jordan!',
    // "review" only trips on the internal phrase, not the ordinary word.
    'I can send you a statement to review at your convenience.',
    // A client legitimately talking about fields/action must survive too.
    'That fund is in the Fixed Income group.',
  ];
  for (const k of keep) eq(`unchanged: "${k.slice(0, 46)}..."`, stripInternalStatus(k, EXIT), k);
});

group('Edge cases', () => {
  eq('empty in, empty out', stripInternalStatus('', EXIT), '');
  eq('whitespace only', stripInternalStatus('   ', EXIT), '');
  eq('response that is ONLY the internal sentence collapses to empty',
    stripInternalStatus(EXIT, EXIT), '');
  eq('undefined response', stripInternalStatus(undefined, EXIT), '');
});

// ── stripFundShortlist ──────────────────────────────────────────────────────
// The defect: told at length that FUND_PICKLIST is a lookup table and never a menu,
// the buy expert offered three funds "to get you started" in a live chat. Same shape
// as the cash bug — data in the prompt, prose asking the model not to recite it.

group('an unsolicited shortlist is removed', () => {
  const r = shortlist("Happy to help. You could start with BF500, BFGR, or BFBI. Which appeals?");
  eq('the offering sentence goes', r.text, 'Happy to help. Which appeals?');
  eq('reports what it suppressed', r.suppressed.sort().join(','), 'BF500,BFBI,BFGR');
});

group('three funds named by FULL NAME, not ticker, are caught too', () => {
  const r = shortlist('Some popular choices are BobsFunds 500 Index, BobsFunds Growth and BobsFunds ESG.');
  eq('suppressed entirely', r.text, '');
  eq('all three identified', r.suppressed.length, 3);
});

// These are the cases that matter most: a deleted sentence that was FINE is its own
// kind of bad reply, and the carve-outs are the definition of a shortlist, not a
// softening of it.
group('facts are never suppressed', () => {
  const held = { heldTickers: ['BF500', 'BFGR', 'BFBI'] };
  const holdings = 'You hold BF500, BFGR and BFBI in that account.';
  eq('funds the client HOLDS survive', shortlist(holdings, held).text, holdings);
  eq('and nothing is reported suppressed', shortlist(holdings, held).suppressed.length, 0);

  const asked = { clientNamedTickers: ['BF500', 'BFGR', 'BFESG'] };
  const answer = 'BF500 is 0.04%, BFGR is 0.18%, and BFESG is 0.22%.';
  eq('funds the CLIENT asked about survive', shortlist(answer, asked).text, answer);

  const recap = 'So that is $5,000 out of BF500 and into BFGR.';
  eq('a two-fund recap survives', shortlist(recap).text, recap);
  eq('a single fund survives', shortlist('BF500 it is.').text, 'BF500 it is.');
  eq('no funds at all is a no-op', shortlist('Which fund did you have in mind?').text,
    'Which fund did you have in mind?');
});

group('mixed replies keep the good half', () => {
  const r = shortlist(
    "That is right, $3,000 from your bank. Others often pick BFGR, BFIN or BFESG too.",
    { clientNamedTickers: ['BF500'] },
  );
  eq('only the shortlist sentence goes', r.text, 'That is right, $3,000 from your bank.');
});

group('partial exemption still trips on three unsolicited funds', () => {
  // Holding one of the four does not license listing the other three.
  const r = shortlist('Alongside BF500 you might add BFGR, BFIN or BFESG.', { heldTickers: ['BF500'] });
  eq('suppressed', r.text, '');
  eq('the held fund is not counted against the threshold', r.suppressed.includes('BF500'), false);
});

group('a ticker inside a longer token is not a match', () => {
  const t = 'Your confirmation code is BF500X7 and the transfer is done.';
  eq('BF500X7 does not count as BF500', shortlist(t).suppressed.length, 0);
});

group('clientMentionedFunds reads only CUSTOMER turns', () => {
  const transcript = [
    { role: 'AGENT', content: 'You could look at BFGR, BFIN or BFESG.' },
    { role: 'CUSTOMER', content: 'I was thinking about BF500 actually.' },
  ];
  const got = clientMentionedFunds(transcript, CATALOG);
  eq('picks up the fund the client named', got.join(','), 'BF500');
  eq('ignores the funds the agent introduced', got.length, 1);
  // Otherwise an expert could license its own shortlist by having said it already.
  const after = stripFundShortlist('You could look at BFGR, BFIN or BFESG.',
    { catalog: CATALOG, clientNamedTickers: got });
  eq('so the agent-introduced shortlist is still stripped', after.text, '');
});

group('empty and degenerate input', () => {
  eq('empty string', shortlist('').text, '');
  eq('undefined', shortlist(undefined).text, '');
  eq('undefined reports nothing suppressed', shortlist(undefined).suppressed.length, 0);
});

rmSync(outDir, { recursive: true, force: true });
console.log(`\n${failed === 0 ? '✓ PASS' : '✗ FAIL'} — ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
