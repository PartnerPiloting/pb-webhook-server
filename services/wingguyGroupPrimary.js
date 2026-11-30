/**
 * GROUP threads: who is this reply really going to? (Jonathan Kidd, 1 Dec 2026)
 *
 * Roland Illyes introduced Jon to Guy in a three-person LinkedIn chat. Jon answered last ("how
 * about Weds 16th or Thurs 17th"), Guy ran /wg, and the draft said "Hi Jon" - with Roland's email
 * in the invite line and the times on Roland's Sydney clock. The browser had sent Roland as "the
 * person being replied to" and left Jon off the list of people in the chat altogether, so every
 * fact that comes from a record (email, clock, CRM status) was Roland's. The model saw it and said
 * so in its reply, three times; the invite line is written by code from the record, so it lost.
 *
 * The browser's reading of who is in a chat depends on LinkedIn's markup. The conversation itself
 * does not: the last person other than the coach to speak is the person being answered. So the
 * server checks the browser's answer against the conversation and, when they disagree, points the
 * turn at the right person BEFORE any record is looked up. Somebody with no record then gets the
 * honest path that already exists: no email on file -> ask them for it in the message; no city on
 * file -> ask the coach which clock.
 *
 * Fails OPEN: not a group, nobody but the coach has spoken, or a newest message with no readable
 * sender -> the profile is returned untouched.
 */

function normName(s) {
  return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

// One person under two spellings: the same name, or one is the leading word(s) of the other
// ("Jon" / "Jon Kidd"). Two different surnames are two people, even with the same first name.
function samePerson(a, b) {
  const x = normName(a);
  const y = normName(b);
  if (!x || !y) return false;
  return x === y || `${y} `.startsWith(`${x} `) || `${x} `.startsWith(`${y} `);
}

function isCoach(sender, coachName) {
  const s = normName(sender);
  if (s === 'you' || s === 'me') return true;
  const c = normName(coachName);
  if (!s || !c) return false;
  return samePerson(s, c) || s === c.split(' ')[0];
}

/**
 * The last person other than the coach to speak, when that is NOT the person the profile names.
 * Returns { name, profileUrl, listed, was } or null (nothing to correct, or cannot tell).
 */
function groupReplyTarget({ profile, conversation, coachName }) {
  const g = profile && profile.group;
  if (!g) return null;
  const list = Array.isArray(conversation) ? conversation : [];
  let speaker = '';
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || !String(m.text || '').trim()) continue;
    const s = normName(m.sender);
    if (!s || s === 'unknown') return null;       // cannot tell who spoke last - leave it alone
    if (isCoach(m.sender, coachName)) continue;   // the coach's own messages are not who we answer
    speaker = String(m.sender || '').replace(/\s+/g, ' ').trim();
    break;
  }
  if (!speaker) return null;
  if (samePerson(speaker, profile.name)) return null;
  const people = Array.isArray(g.participants) ? g.participants : [];
  const hit = people.find((p) => p && samePerson(p.name, speaker));
  const name = hit && normName(hit.name).length >= normName(speaker).length ? String(hit.name).trim() : speaker;
  return { name, profileUrl: String((hit && hit.profileUrl) || '').trim(), listed: !!hit, was: String(profile.name || '').trim() };
}

/**
 * The profile to run the turn on. `corrected` is true when the browser's "replying to" was wrong.
 * Everything that described the OLD person (headline, About, location, posts, page text) is
 * dropped: it was read for someone else, and a wrong location silently picks the wrong clock.
 */
function correctGroupPrimary({ profile, conversation, coachName }) {
  const target = groupReplyTarget({ profile, conversation, coachName });
  if (!target) return { profile, corrected: false };
  const g = profile.group;
  const people = Array.isArray(g.participants) ? g.participants : [];
  const participants = target.listed
    ? people.map((p) => (p && samePerson(p.name, target.name) ? { ...p, name: target.name } : p))
    : [...people, { name: target.name, profileUrl: '' }];
  return {
    corrected: true,
    was: target.was,
    profile: {
      ...profile,
      name: target.name,
      profileUrl: target.profileUrl,
      headline: '',
      about: '',
      location: '',
      recentPosts: [],
      pageText: '',
      experienceText: '',
      experienceDiag: '',
      nameSource: 'group-thread-last-speaker',
      group: { ...g, participants, replyTo: target.name },
    },
  };
}

module.exports = { correctGroupPrimary, groupReplyTarget, samePerson };
