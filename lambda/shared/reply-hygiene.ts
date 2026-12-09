// ── Reply hygiene: keep agent-internal text out of client-facing replies ─────
//
// PURE MODULE — no AWS imports, no I/O, no React. Safe to import anywhere.
//
// A task-expert turn returns two strings for two DIFFERENT audiences:
//
//   response     → sent VERBATIM to the client in the chat
//   exitMessage  → read only by the human agent, explaining why autopilot handed back
//
// EXIT_MESSAGE_INSTRUCTION shows the model an example exitMessage ("All fields
// collected — proposed action is ready for review."), and a task expert appended
// exactly that to its response. Mid-purchase, a client was told:
//
//   "Great, I'll proceed with that. All fields collected — proposed action is ready
//    for review."
//
// The first sentence is exactly right. The second exposes internal machinery the
// client has no idea exists, and reads like a system leak. The prompt now separates
// the two audiences explicitly — but a prompt is a suggestion, and this is the rule.

/**
 * Phrases that only ever belong to the AGENT's view of a task run. Deliberately
 * narrow: it must match the internal bookkeeping without catching ordinary words a
 * client reply legitimately uses ("I'll send you a statement to review").
 */
const INTERNAL_STATUS_RE =
  /\b(proposed action|all (?:required )?fields (?:are )?(?:collected|gathered)|ready for (?:your )?review|autopilot|field collection|shouldExitAutopilot|handing back control)\b/i;

/**
 * Remove internal, agent-facing status from a reply that is about to be sent to a
 * client. Returns the reply unchanged when there is nothing to strip.
 *
 * SENTENCE-GRANULAR on purpose: the surrounding reply is almost always good, and only
 * the bookkeeping clause has to go — so "Great, I'll proceed with that." survives.
 */
export function stripInternalStatus(response: string | undefined | null, exitMessage?: string | null): string {
  let out = (response ?? '').trim();
  if (!out) return '';

  // 1. The model echoing its own exitMessage verbatim is the common case.
  const exit = (exitMessage ?? '').trim();
  if (exit && out.includes(exit)) out = out.replace(exit, '').trim();

  // 2. Drop any remaining sentence that talks about internal machinery. Split on
  //    sentence ends but KEEP the delimiters, so surviving text still reads naturally.
  const parts = out.match(/[^.!?]+[.!?]*\s*/g) ?? [out];
  out = parts.filter(p => !INTERNAL_STATUS_RE.test(p)).join('').trim();

  // 3. Tidy what a removed clause leaves behind: a dangling dash, doubled spaces.
  out = out.replace(/\s*[—–-]\s*$/, '').replace(/\s{2,}/g, ' ').trim();

  return out;
}

// ── Fund shortlist: a recommendation wearing a disguise ─────────────────────
//
// The buy expert is handed the whole 36-fund lineup as FUND_PICKLIST, because it has
// to resolve whatever the client says ("the growth fund" -> BFGR) and there is no
// smaller list that can do that. It is told, at length, that the list is a lookup
// table and never a menu to read out. It read it out anyway: a live chat had it
// offering three funds "to get you started".
//
// That is the same shape as the cash bug this branch was opened for -- put a number
// or a list in a prompt, tell the model not to say it, watch it say it. The lesson
// there was that prose is not the mechanism. So this is the mechanism.
//
// WHAT IS AND IS NOT A SHORTLIST. Naming funds is often exactly right:
//   - funds the client HOLDS       -> a fact, and get_holdings exists to state it
//   - funds the CLIENT named       -> answering a direct question is service
//   - one or two funds in a recap  -> "exchange BF500 into BFGR" is the task itself
// What is never right is volunteering a handful the client neither owns nor asked
// about. So the carve-outs are not softeners -- they are the definition.
//
// THRESHOLD = 3, matching the rule the prompt already states ("three funds out of
// thirty-six is a shortlist"). Two unsolicited funds is arguably also a shortlist,
// but at two the false-positive risk against legitimate comparisons rises sharply,
// and a deleted sentence that WAS fine is its own kind of bad reply. Two is left to
// the prompt; three is enforced here.

export interface FundShortlistContext {
  /** Every tradeable fund, ticker -> display name. Pass FUND_PRICES from fund-catalog. */
  catalog: Record<string, { name: string }>;
  /** Tickers the client holds. Naming these is reporting, not recommending. */
  heldTickers?: string[];
  /** Tickers or fund names the client themselves raised, anywhere in the transcript. */
  clientNamedTickers?: string[];
}

/** Which catalog funds does this text name, by ticker or by full fund name? */
function fundsMentioned(text: string, catalog: Record<string, { name: string }>): string[] {
  const found = new Set<string>();
  for (const [ticker, { name }] of Object.entries(catalog)) {
    // Ticker: word-bounded so BF500 does not match inside a longer token.
    if (new RegExp(`\\b${ticker}\\b`, 'i').test(text)) { found.add(ticker); continue; }
    if (name && text.toLowerCase().includes(name.toLowerCase())) found.add(ticker);
  }
  return [...found];
}

/**
 * Tickers the client raised themselves. Scan only CUSTOMER turns: a fund the EXPERT
 * introduced must not license the expert to keep listing it.
 */
export function clientMentionedFunds(
  transcript: { role: string; content: string }[],
  catalog: Record<string, { name: string }>,
): string[] {
  const said = transcript
    .filter(m => String(m.role).toUpperCase() === 'CUSTOMER')
    .map(m => m.content ?? '')
    .join('\n');
  return fundsMentioned(said, catalog);
}

/**
 * Remove an unsolicited fund shortlist from a client-facing reply.
 *
 * SENTENCE-GRANULAR, like stripInternalStatus: only the offering sentence goes, so
 * the rest of a good reply survives. If stripping empties the reply, the caller's
 * fallback takes over -- it returns '' rather than inventing a sentence, because the
 * right redirect differs per expert and belongs in the prompt.
 */
export function stripFundShortlist(
  response: string | undefined | null,
  ctx: FundShortlistContext,
): { text: string; suppressed: string[] } {
  const out = (response ?? '').trim();
  if (!out) return { text: '', suppressed: [] };

  const exempt = new Set(
    [...(ctx.heldTickers ?? []), ...(ctx.clientNamedTickers ?? [])].map(t => t.toUpperCase()),
  );

  const parts = out.match(/[^.!?]+[.!?]*\s*/g) ?? [out];
  const suppressed = new Set<string>();

  const kept = parts.filter(part => {
    const unsolicited = fundsMentioned(part, ctx.catalog).filter(t => !exempt.has(t.toUpperCase()));
    if (unsolicited.length < 3) return true;
    unsolicited.forEach(t => suppressed.add(t));
    return false;
  });

  if (suppressed.size === 0) return { text: out, suppressed: [] };

  const text = kept.join('')
    .replace(/\s*[—–-]\s*$/, '')
    .replace(/\s*[:,]\s*$/, '.')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return { text, suppressed: [...suppressed] };
}
