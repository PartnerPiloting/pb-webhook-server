/**
 * Client email queue - WHO GETS WHICH EMAIL. Pure rules, no AI, no database, no clock.
 *
 * Guy, 4 Dec 2026: "each client gets the most important email they haven't had". Twice a week
 * (Wed + Sat) every active client is sent ONE approved email from content/client-emails. A
 * long-standing client has had the essentials, so they get the newest idea; a client who joined last
 * week gets essential no. 1. Nothing here calls a model on purpose: when Guy asks "why did Roland get
 * that one?" the answer is the `reason` string this returns, and it is the same answer every time.
 *
 * The order of preference, for one client, at one slot:
 *   1. NEXT UP   - an email Guy has said goes next ("send this one Saturday"). Everyone who has not
 *                  had it gets it, new clients included. Their essentials wait one slot.
 *   2. ESSENTIALS - the set every client gets, in `essential_order`.
 *   3. ANY TIME  - everything else, in the queue's order (Guy's, once he has moved anything).
 *   News is never picked here: it goes to everyone on its own day and takes nobody's slot.
 *
 * Inside 2 and 3: never two of the same kind running ("why" / "what-to-do"). If the next one in line
 * is the same kind as the last email that client got, and the one after it is the other kind, the two
 * swap. Only ever one place, so the journey order is bent, never scrambled.
 *
 * Held emails and emails without `approved` are invisible. Nothing left -> null: the caller says so
 * to Guy; it never repeats an email early to fill a slot.
 */

const KINDS = ['why', 'what-to-do'];
const IMPORTANCE = ['essential', 'any-time', 'news'];

/** Emails a client could be sent today: approved, not held, not news, not already had. */
function eligible(emails, { had, held }) {
  return emails.filter((e) =>
    e && e.slug && e.approved && e.importance !== 'news' && !held.has(e.slug) && !had.has(e.slug));
}

/** First in line, unless it repeats the last kind and the one behind it does not. */
function alternating(line, lastKind) {
  if (!line.length) return null;
  if (lastKind && line[0].kind === lastKind && line[1] && line[1].kind !== lastKind) {
    return { email: line[1], swapped: line[0] };
  }
  return { email: line[0], swapped: null };
}

/**
 * @param {object}   o
 * @param {object[]} o.emails    every email on file: {slug, subject, kind, importance, essentialOrder, approved}
 * @param {string[]} [o.order]   slugs in queue order (any-time emails); unlisted ones follow, by slug
 * @param {string[]} [o.nextUp]  slugs Guy has put next, in the order he wants them
 * @param {Iterable<string>} [o.had]   slugs this client has already been sent
 * @param {Iterable<string>} [o.held]  slugs Guy has put on hold
 * @param {string}   [o.lastKind] kind of the last queue email this client got
 * @returns {{email: object, reason: string} | null}
 */
function pickFor({ emails, order = [], nextUp = [], had = [], held = [], lastKind = null }) {
  const hadSet = had instanceof Set ? had : new Set(had);
  const heldSet = held instanceof Set ? held : new Set(held);
  const open = eligible(emails || [], { had: hadSet, held: heldSet });
  if (!open.length) return null;
  const bySlug = new Map(open.map((e) => [e.slug, e]));

  for (const slug of nextUp) {
    const e = bySlug.get(slug);
    if (e) return { email: e, reason: 'Guy put it next' };
  }

  const essentials = open
    .filter((e) => e.importance === 'essential')
    .sort((a, b) => (a.essentialOrder ?? 1e9) - (b.essentialOrder ?? 1e9) || a.slug.localeCompare(b.slug));
  if (essentials.length) {
    const { email, swapped } = alternating(essentials, lastKind);
    const n = email.essentialOrder != null ? `essential ${email.essentialOrder}` : 'an essential';
    return {
      email,
      reason: swapped
        ? `${n} - moved ahead of "${swapped.subject}" so two ${swapped.kind} emails do not run together`
        : `${n} - the next one they have not had`,
    };
  }

  const rank = new Map(order.map((slug, i) => [slug, i]));
  const anyTime = open
    .filter((e) => e.importance !== 'essential')
    .sort((a, b) => (rank.has(a.slug) ? rank.get(a.slug) : 1e9) - (rank.has(b.slug) ? rank.get(b.slug) : 1e9)
      || a.slug.localeCompare(b.slug));
  const { email, swapped } = alternating(anyTime, lastKind);
  return {
    email,
    reason: swapped
      ? `next in the queue after "${swapped.subject}", taken first so two ${swapped.kind} emails do not run together`
      : 'has had every essential - next in the queue',
  };
}

/**
 * The whole slot: one pick per client, and the emails grouped the way the page shows them
 * ("What energy do you bring? - 19 clients; Begin with the end in mind - 2 new clients").
 * @param {object[]} clients [{id, name, had: string[], lastKind}]
 */
function planSlot({ emails, order, nextUp, held, clients }) {
  const picks = [];
  const nothing = [];
  for (const c of clients || []) {
    const p = pickFor({ emails, order, nextUp, held, had: c.had, lastKind: c.lastKind });
    if (p) picks.push({ client: c, email: p.email, reason: p.reason });
    else nothing.push(c);
  }
  const groups = new Map();
  for (const p of picks) {
    if (!groups.has(p.email.slug)) groups.set(p.email.slug, { email: p.email, clients: [] });
    groups.get(p.email.slug).clients.push(p.client);
  }
  const byEmail = [...groups.values()].sort((a, b) => b.clients.length - a.clients.length);
  return { picks, byEmail, nothing };
}

/**
 * How many slots are covered if Guy writes nothing more: the smallest number of emails any client
 * still has waiting. Two slots a week, so weeks = slots / 2. Used for the running-low warning.
 */
function slotsLeft({ emails, held = [], clients }) {
  const heldSet = held instanceof Set ? held : new Set(held);
  let least = null;
  for (const c of clients || []) {
    const n = eligible(emails || [], { had: new Set(c.had || []), held: heldSet }).length;
    if (least === null || n < least) least = n;
  }
  return least === null ? 0 : least;
}

module.exports = { pickFor, planSlot, slotsLeft, KINDS, IMPORTANCE };
