"use client";
import React, { useState, useEffect, useCallback } from 'react';
import {
  ArrowPathIcon, ChevronDownIcon, ChevronUpIcon, ArrowUpIcon, ArrowDownIcon, PauseCircleIcon,
  PlayCircleIcon, ForwardIcon, PaperAirplaneIcon, ExclamationTriangleIcon,
} from '@heroicons/react/24/outline';
import {
  getClientEmails, getClientEmail, sendClientEmailNext, holdClientEmail, releaseClientEmail,
  moveClientEmail, testClientEmails, startClientEmails, stopClientEmails,
} from '../services/clientEmailsApi';

/**
 * Client emails - the queue of emails that go to every client, Wednesday and Saturday at 2pm
 * Brisbane (Guy, 4 Dec 2026). Each client gets the most important approved email they have not
 * had, so a new client and a long-standing one can get different emails on the same day.
 *
 * This page shows what goes next and to whom, the slots after that, every email on file, and what
 * has gone. Guy can put one next, hold one, and reorder the any-time emails. He cannot change the
 * words here - that is done in chat, where he approves the wording.
 */

const KIND = { why: 'Why', 'what-to-do': 'What to do' };
const KIND_TONE = { why: 'bg-indigo-50 text-indigo-700', 'what-to-do': 'bg-emerald-50 text-emerald-700' };

const niceDate = (d) => {
  const [y, m, day] = String(d).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' });
};
const people = (list) => (list.length <= 4 ? list.join(', ') : `${list.length} clients`);

function KindTag({ kind }) {
  return <span className={`text-xs px-2 py-0.5 rounded ${KIND_TONE[kind] || 'bg-gray-100 text-gray-600'}`}>{KIND[kind] || kind}</span>;
}

/** One email exactly as a client sees it, fetched the first time it is opened. */
function EmailPreview({ slug }) {
  const [detail, setDetail] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    getClientEmail(slug)
      .then((r) => { if (!live) return; if (r && r.success) setDetail(r.email); else setFailed(true); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [slug]);
  if (failed) return <div className="text-sm text-red-700">That email could not be loaded. Press Refresh and try again.</div>;
  if (!detail) return <div className="text-sm text-gray-500">Loading the email...</div>;
  return (
    <>
      <div className="text-sm text-gray-700 mb-2"><span className="text-gray-500">Subject:</span> {detail.subject}</div>
      {/* Its own frame, like the Scheduled page: the portal's styling strips paragraph gaps and list dots, so a plain div showed it tighter than a client sees it (Guy, 4 Dec 2026). */}
      <iframe title={`client-email-${slug}`} sandbox="" srcDoc={`<!doctype html><html><body style="margin:12px">${detail.html}</body></html>`} className="w-full bg-white border border-gray-200 rounded" style={{ height: 520 }} />
      <div className="text-xs text-gray-500 mt-2">To change the words, tell Claude what you want changed. The new wording replaces this once you approve it.</div>
    </>
  );
}

/** Who gets what at one slot. Click an email's title to read it. */
function Slot({ slot }) {
  const [showAll, setShowAll] = useState(false);
  const [reading, setReading] = useState(null);
  if (!slot.emails.length) return <div className="text-sm text-gray-500">Nothing would go - every client has had everything that is ready.</div>;
  return (
    <div>
      {slot.emails.map((g) => (
        <div key={g.slug} className="py-1">
          <div className="min-w-0">
            <button type="button" onClick={() => setReading(reading === g.slug ? null : g.slug)} title="Read this email" className="font-medium text-gray-900 hover:text-blue-700 hover:underline text-left">
              {g.subject}
            </button> <KindTag kind={g.kind} />
            <button type="button" onClick={() => setReading(reading === g.slug ? null : g.slug)} className="ml-2 text-sm text-blue-700 underline">{reading === g.slug ? 'close' : 'read'}</button>
            <div className="text-sm text-gray-600">
              {showAll ? g.clients.join(', ') : people(g.clients)}
              {g.clients.length > 4 && <button type="button" onClick={() => setShowAll(!showAll)} className="ml-2 text-blue-700 underline">{showAll ? 'hide names' : 'who?'}</button>}
            </div>
          </div>
          {reading === g.slug && <div className="mt-2 mb-2 border-t border-gray-200 pt-3"><EmailPreview slug={g.slug} /></div>}
        </div>
      ))}
      {slot.nothing && slot.nothing.length > 0 && (
        <div className="text-sm text-amber-800 mt-1">Nothing left to send to: {slot.nothing.join(', ')}.</div>
      )}
    </div>
  );
}

/** One email on file: its title, where it stands, and - opened - exactly what a client sees. */
function EmailRow({ item, index, count, movable, onAct }) {
  const [open, setOpen] = useState(false);

  const btn = 'inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-40';
  return (
    <div className={`border rounded-lg mb-2 ${item.held ? 'border-gray-300 bg-gray-50' : item.nextUp ? 'border-amber-300 bg-amber-50' : 'border-gray-200 bg-white'}`}>
      <div className="px-3 py-2 flex items-start justify-between gap-3">
        <button type="button" onClick={() => setOpen(!open)} className="text-left min-w-0 flex-1">
          <div className="font-medium text-gray-900">
            {item.essentialOrder != null ? `${item.essentialOrder}. ` : movable ? `${index + 1}. ` : ''}{item.subject} <KindTag kind={item.kind} />
          </div>
          <div className="text-sm text-gray-600">
            {item.had} of {item.of} clients have had it
            {item.nextUp && <span className="ml-2 text-amber-800 font-medium">- you put this next</span>}
            {item.held && <span className="ml-2 text-gray-700 font-medium">- on hold, goes to nobody</span>}
          </div>
        </button>
        <div className="flex flex-wrap items-center gap-1 justify-end shrink-0">
          {movable && (
            <>
              <button type="button" className={btn} disabled={index === 0} title="Move up" onClick={() => onAct(() => moveClientEmail(item.slug, index))}><ArrowUpIcon className="h-4 w-4" /></button>
              <button type="button" className={btn} disabled={index === count - 1} title="Move down" onClick={() => onAct(() => moveClientEmail(item.slug, index + 2))}><ArrowDownIcon className="h-4 w-4" /></button>
            </>
          )}
          {item.approved && item.importance !== 'news' && !item.held && !item.nextUp && item.had < item.of && (
            <button type="button" className={btn} title="Send this at the next slot to everyone who has not had it" onClick={() => onAct(() => sendClientEmailNext(item.slug))}><ForwardIcon className="h-4 w-4" />Send next</button>
          )}
          {item.approved && (item.held
            ? <button type="button" className={btn} onClick={() => onAct(() => releaseClientEmail(item.slug))}><PlayCircleIcon className="h-4 w-4" />Release</button>
            : <button type="button" className={btn} title="Stop this one going to anybody until you release it" onClick={() => onAct(() => holdClientEmail(item.slug))}><PauseCircleIcon className="h-4 w-4" />Hold</button>)}
          <button type="button" className={btn} onClick={() => setOpen(!open)}>{open ? <ChevronUpIcon className="h-4 w-4" /> : <ChevronDownIcon className="h-4 w-4" />}{open ? 'Close' : 'Read'}</button>
        </div>
      </div>
      {open && (
        <div className="border-t border-gray-200 px-4 py-3 bg-white rounded-b-lg">
          <EmailPreview slug={item.slug} />
        </div>
      )}
    </div>
  );
}

function Section({ title, help, children }) {
  return (
    <div className="mb-6">
      <h3 className="text-sm font-semibold text-gray-800">{title}</h3>
      {help && <p className="text-xs text-gray-500 mb-2">{help}</p>}
      {children}
    </div>
  );
}

export default function ClientEmails() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);

  const refresh = useCallback(async () => {
    try {
      const r = await getClientEmails();
      if (r && r.success) { setData(r); setError(null); } else setError((r && r.error) || 'Could not load the queue.');
    } catch (e) { setError((e.response && e.response.data && e.response.data.error) || e.message); }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const run = async (fn, confirmText) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true); setNote(null);
    try {
      const r = await fn();
      setNote({ ok: !!r.success, text: r.message || (r.success ? 'Done.' : 'That did not work.') });
      if (r.success) await refresh();
    } finally { setBusy(false); }
  };

  const top = 'inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg border disabled:opacity-50';
  const running = data && data.started;

  return (
    <div className={`max-w-4xl mx-auto ${busy ? 'opacity-70' : ''}`}>
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <h2 className="text-xl font-semibold text-gray-900">Client emails</h2>
          <p className="text-sm text-gray-600">Every Wednesday and Saturday at 2pm Brisbane, each client gets the most important email they have not had - their own copy, from your mailbox.</p>
        </div>
        <button type="button" onClick={refresh} className={`${top} border-gray-300 bg-white hover:bg-gray-50`}><ArrowPathIcon className="h-4 w-4" />Refresh</button>
      </div>

      {error && <div className="mb-4 p-3 rounded border border-red-300 bg-red-50 text-sm text-red-800">{error}</div>}
      {!data && !error && <div className="text-sm text-gray-500">Loading...</div>}

      {data && (
        <>
          <div className={`mb-4 p-4 rounded-lg border ${running ? 'border-green-300 bg-green-50' : 'border-amber-300 bg-amber-50'}`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="font-semibold text-gray-900">{running ? (data.waiting ? `Set to start by itself on ${niceDate(data.started)}` : 'Running') : 'Switched off - nothing will go to a client'}</div>
                <div className="text-sm text-gray-700">
                  {running ? (data.waiting ? 'Nothing goes to a client before then. ' : `First slot was ${niceDate(data.started)}. `) : 'What you see below is what would go. '}
                  {data.weeksLeft >= 1
                    ? `Enough ready for about ${data.weeksLeft} week${data.weeksLeft === 1 ? '' : 's'} if you write nothing more.`
                    : `Only ${data.slotsLeft} slot${data.slotsLeft === 1 ? '' : 's'} of emails left for at least one client.`}
                </div>
                {running && !data.sendSwitchOn && <div className="text-sm text-red-700 mt-1 flex items-center gap-1"><ExclamationTriangleIcon className="h-4 w-4" />This server's send switch is off, so nothing will actually send from here.</div>}
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={busy} className={`${top} border-gray-300 bg-white hover:bg-gray-50`} onClick={() => run(testClientEmails)}><PaperAirplaneIcon className="h-4 w-4" />Send me a test</button>
                {running
                  ? <button type="button" disabled={busy} className={`${top} border-red-300 bg-white text-red-700 hover:bg-red-50`} onClick={() => run(stopClientEmails, 'Stop the client emails? Nothing more will go until you start again.')}>Stop</button>
                  : <button type="button" disabled={busy} className={`${top} border-green-600 bg-green-600 text-white hover:bg-green-700`} onClick={() => run(startClientEmails, 'Start the client emails? From the next slot they go to clients by themselves, every Wednesday and Saturday at 2pm Brisbane.')}>Start</button>}
              </div>
            </div>
            {note && <div className={`mt-3 text-sm whitespace-pre-line ${note.ok ? 'text-green-800' : 'text-red-700'}`}>{note.text}</div>}
          </div>

          {data.problems && data.problems.length > 0 && (
            <div className="mb-4 p-3 rounded border border-red-300 bg-red-50 text-sm text-red-800">
              {data.problems.map((p) => <div key={p.file}>{p.file} cannot be used: {p.problems.join('; ')}</div>)}
            </div>
          )}

          <Section title={data.next ? `Next - ${data.next.day} ${niceDate(data.next.date)}, 2pm` : 'Next'} help={`${data.clients} clients on the list.`}>
            <div className="border border-blue-200 bg-white rounded-lg px-4 py-3">
              <Slot slot={data.nextSlot} />
              {data.nextSlot.off.length > 0 && (
                <details className="mt-2 text-sm text-gray-600">
                  <summary className="cursor-pointer">Left off: {data.nextSlot.off.length} people</summary>
                  <ul className="mt-1 list-disc pl-5">{data.nextSlot.off.map((o) => <li key={o.name}>{o.name} - {o.reason}</li>)}</ul>
                </details>
              )}
            </div>
          </Section>

          {data.later.length > 0 && (
            <Section title="After that" help="Worked out by the same rules, as if each slot goes as planned. It changes when you move, hold or add an email.">
              {data.later.map((s) => (
                <div key={s.date} className="border border-gray-200 bg-white rounded-lg px-4 py-2 mb-2">
                  <div className="text-xs uppercase tracking-wide text-gray-500">{s.day} {niceDate(s.date)}</div>
                  <Slot slot={s} />
                </div>
              ))}
            </Section>
          )}

          <Section title={`The essentials (${data.essentials.length})`} help="Every client gets these, in this order, before anything else. The order is the one you agreed - ask Claude to change it.">
            {data.essentials.map((e, i) => <EmailRow key={e.slug} item={e} index={i} count={data.essentials.length} movable={false} onAct={run} />)}
          </Section>

          <Section title={`Good any time (${data.anyTime.length})`} help="For clients who have had the essentials, in this order. Use the arrows to change it - your order stays until you change it again.">
            {data.anyTime.length === 0 && <div className="text-sm text-gray-500">None on file yet.</div>}
            {data.anyTime.map((e, i) => <EmailRow key={e.slug} item={e} index={i} count={data.anyTime.length} movable onAct={run} />)}
          </Section>

          {data.news.length > 0 && (
            <Section title={`News (${data.news.length})`} help="Goes to everyone on its own day and takes nobody's slot.">
              {data.news.map((e, i) => <EmailRow key={e.slug} item={e} index={i} count={data.news.length} movable={false} onAct={run} />)}
            </Section>
          )}

          {data.notReady.length > 0 && (
            <Section title={`Not approved yet (${data.notReady.length})`} help="On file but will not go until you have approved the wording.">
              {data.notReady.map((e, i) => <EmailRow key={e.slug} item={e} index={i} count={data.notReady.length} movable={false} onAct={run} />)}
            </Section>
          )}

          <Section title="Sent" help="">
            {data.sent.length === 0 && <div className="text-sm text-gray-500">Nothing has gone from the queue yet.</div>}
            {data.sent.map((s) => (
              <div key={s.date} className="border border-gray-200 bg-gray-50 rounded-lg px-4 py-2 mb-2">
                <div className="text-xs uppercase tracking-wide text-gray-500">{niceDate(s.date)}</div>
                {s.emails.map((e) => (
                  <div key={e.slug} className="text-sm text-gray-800">{e.subject} - {e.sent} sent{e.notSent ? `, ${e.notSent} did not go` : ''}</div>
                ))}
              </div>
            ))}
          </Section>
        </>
      )}
    </div>
  );
}
