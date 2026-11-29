# Wingguy Learning review - 29 Nov 2026

Four Fable reviewers compared Wingguy Learning (docs/client-playbook.md + docs/client-tour.md) with the code:
portal screens, what Claude can do, the extension + client emails + machine scripts, and a claim-by-claim check.
About 70 findings, merged below into what is already fixed and what needs Guy's yes.

## Already fixed and live (bf36354e, 1482ff6f) - wording that was simply out of date

- Reconnect is "the Reconnect box on your Today page" (older portal: Follow-Ups screen) - playbook + tour, and the
  same words in two client replies and the "your conversations are in" email.
- "Thanks for Connecting screen" -> "New connections to welcome" on Today (the one mention missed before).
- "New Leads screen" -> the Add people box in Your CRM ("N people from your recorded calls aren't in Wingguy yet").
- "My Wingguy page" -> Setup and help tab; where the Claude key box is.
- Extension: the key goes in first "if you can" (the install page doesn't hold the download back - the tour said it
  did); update steps (no "Updating later" fold when an update is due).
- People are scored on headline, About and work history - not posts.
- Search filter: 2nd and 3rd degree (one line said 2nd only).
- Topping up is done from Claude / the top-up page, not by opening the machine (two topics said the machine).
- LinkedIn signed out on the machine: the client signs back in themselves (matches the email they now get).
- "Text me a photo" -> "Email me a screenshot".
- The panel's new error wording ("Wingguy lost its link to your browser for a moment").
- Monday email is switched on per client - "tell me if you're not getting one", and "show me my campaign numbers"
  any day.
- Matthew's gap: the scoring purpose box.

## Needs your yes - new explanations, most important first

Each is written in your voice for the topic named. Reply with the numbers you're happy with (or "all"), and any
changes.

**1. The rest of the Today page** (YOUR DAILY FOLLOW-UP LIST). Three of its four boxes are unexplained.
> The same list is in your portal. On your Today page, "Waiting on you" is everyone who wrote last - it's your
> turn. "Worth picking up again" is good conversations that went quiet. Click **Ask** on anyone to see where
> things stand, then **Draft**, **Done**, **Park** or **Drop**.

**2. Your booking hours** (GETTING THE MEETING IN THE DIARY). Built in the portal and in Claude; Learning silent.
> **The times it offers are yours to set.** Say **set my booking hours** and tell it in plain words - "no calls on
> Fridays", "nothing before 9:30", "half an hour between calls", "no more than three a day". It reads them back,
> and every time it offers follows them. The same settings are in your portal under Setup and help, Your
> instructions, Your booking hours.

**3. Moving or cancelling a meeting** (same topic).
> **Plans change.** Say "move my call with Sarah to Thursday at 2" or "cancel my call with Tom". Wingguy shows you
> the meeting it found and the old and new time, and nothing changes until you say yes. A move keeps the same
> invite and link - they get one updated notice. Don't delete it and book again.

**4. Undo, back to standard, and "what have I changed?"** (YOUR INSTRUCTIONS). Learning says every correction is
"permanent", which reads as stuck.
> **Changed your mind? Nothing is lost.** Say "undo that last change" and the earlier wording comes back, or "go
> back to the standard for that one" and mine applies again. Every so often ask **what have I changed?** - you see
> your version next to mine, and whether mine has moved on since. The same list is in your portal under Setup and
> help, "Make it sound even more like you".

**5. Changing your connection note, days and pace from Claude** (YOUR ACCEPTANCE RATE + YOUR FIRST CAMPAIGN). The
commonest fix for a low acceptance rate is one sentence, and Learning sends them to you.
> To see or change it, say **show me my campaign settings**. Then "change my connection note to...", "run on
> Saturdays too" or "slow it down to 60 a week". You see the old and new side by side, nothing changes until you
> say yes, and it's on your machine within about five minutes - "did my change go through?" checks.

**6. The extension saves your LinkedIn conversations** (THE BROWSER EXTENSION). Clients see "Saved 6 messages to
Sarah" on every send and don't know why.
> The extension does a second job you never think about. Every time you send a LinkedIn message, it saves the
> conversation onto that person's record - you'll see a small "Saved" note. That's how your follow-up list knows
> what was said. If they gave you an email or phone number in the chat, it files that too.
>
> Now and then a card says **"Didn't save to the Portal"**. Wingguy wasn't sure whose record it belongs on, so it
> didn't guess. Type the person's name, pick them and press Save - or add them if they're new. Close it with the x
> if it's someone you don't want on your list. Nothing is lost on LinkedIn either way.

**7. What you can ask in the /wg window** (/WG ON PEOPLE YOU'RE ALREADY TALKING TO).
> The box at the bottom is a conversation. "Make it warmer." "Suggest some times." "Book the Tuesday one." "Have I
> already met her?" "Grab her contact details." It only books once you've confirmed the exact time. It works in a
> group conversation too - the top shows who's in it and who you're replying to.

**8. Dropping someone for good** (YOUR DAILY FOLLOW-UP LIST, after "Park them").
> **Never? Drop them.** "Take Tom off my list for good" and Wingguy stops reminding you. Nothing is sent, and if he
> ever writes to you himself he comes straight back up. Changed your mind? "Put Tom back on my follow-ups."

**9. Fixing someone's details** (NEW LEADS). The record's email is where invites go, and its city sets the time zone.
> If someone gives you a better email, a phone number, or tells you they're in Perth not Sydney, just say so -
> "Tom's based in Perth". Wingguy tells you what changed, old to new. The city matters more than it looks: it's how
> Wingguy offers times in their time zone. Tags come off the way they go on - "take Martin off the chamber
> breakfast list".

**10. Your recordings are yours** (TRANSCRIPTS). Privacy is one buried bullet today.
> Say **what recordings are you holding?** to see every call Wingguy keeps. "Delete the one with Sarah" removes it
> for good - transcript, summary, the lot. If you'd like a pause between a call ending and Wingguy taking the
> transcript, tell me and I'll set one - then "don't take that one" stops it.

**11. Granola and Fireflies connect themselves** (TRANSCRIPTS). Learning says "tell Guy" - the portal does it, and
this answers Rick's Fireflies question.
> Fathom, Granola and Fireflies all connect in your portal - Settings, Your Meeting Recorder, pick yours and follow
> the steps. Granola needs its Business plan to give you a key. Anything else, tell me.

**12. Banned words** (YOUR INSTRUCTIONS).
> Words you never use get their own list. "Never use the word folks again" puts it on, "what are my banned words?"
> shows the list, "you can use folks again" takes it off. A word on that list is checked on every LinkedIn draft,
> so it can't slip through.

**13. People you connect with yourself arrive overnight** (NEW LEADS). Clients will see leads they didn't add and
new campaigns in Linked Helper.
> If I look after your machine, anyone you connect with on LinkedIn yourself arrives in Wingguy by themselves, a
> few each night, with their profile and a score. You'll see campaigns in Linked Helper called "My own
> connections", "My connections - holding list" and "Connections from your searches". Leave them alone - they
> never invite or message anyone.

**14. Campaign warning emails + leave it on All campaigns** (OPEN YOUR LINKED HELPER MACHINE).
> When you've finished looking, leave Linked Helper on the **All campaigns** screen - my helper presses Start
> campaigns runner for you, but can only find it there. If a campaign sits paused, or the runner is off, I email
> you - press play, or Start campaigns runner. If you paused it on purpose, ignore the email.

**15. An old connection doesn't get "thanks for connecting"** (THANKS FOR CONNECTING, after "Got a backlog?").
> If someone accepted more than a month ago and you never wrote, Wingguy doesn't thank them for connecting - that
> would read as a mail-merge. It writes a first message to someone you've been connected with a while. That's
> deliberate.

**16. Your portal link, and a new one** (SETTING UP WINGGUY).
> Your portal link is your key - don't share it. If it's got out, go to Settings, Security, **Generate New Access
> Link**. The old one stops working on the spot, so save the new one straight away.

**17. Your Claude connector link** (SETTING UP WINGGUY).
> Your link is in your portal - Setup and help, "Connect Wingguy to your Claude". Copy it, then in Claude go to
> Settings, Connectors, Add custom connector. It's personal to you, so don't forward it.

**18. Billing and invoices** (new short topic).
> Your invoices are in your portal - Settings, Billing & Invoices. Change your card there, download any tax
> invoice, and add your bookkeeper's email so they get a copy. If a payment fails, nothing switches off straight
> away - Stripe tries again for a few weeks, and the email you get has a link to fix it.

**19. A person's card in Your CRM** (YOUR CONTACTS).
> Click a lead and their card opens: why they scored what they did, the transcripts of your calls, and a brief for
> your next meeting. **Don't follow up** takes them off your list for good.

**20. Running two campaigns** (A SECOND LINKED HELPER CAMPAIGN).
> Two things change once you run two. Your Today page gets a **Show** picker, so you can work one campaign's people
> at a time. And any scoring attribute can count for one campaign only - open it in Settings and look for
> "Applies to", or say "only score this one on my Defence campaign".

**21. A bounced email** (GETTING THE MEETING IN THE DIARY).
> If an email or invite you sent bounces, Wingguy emails you the same day with whose it was. Check the address with
> them, tell Wingguy "update Sarah's email to...", and send the invite again.

**22. Extension update notices and the saving pause** (THE BROWSER EXTENSION, Updates).
> You'll also see a line across the top of the Wingguy window when a new version is ready. Very rarely it says this
> version has stopped saving conversations - drafting still works, but update that day, because nothing you send
> goes onto people's records until you do. If it says your LinkedIn is signed in as one person and Wingguy as
> another, it has stopped on purpose: click the Wingguy icon, Disconnect, open your own portal, then /wg again.

**Smaller ones** - one line each, say yes and I write them: the setup map on Setup and help ("N of 8 in place");
Re-score Leads in Settings (only where it's switched on); Export Emails / Phones / LinkedIn URLs in Your CRM;
"am I set up?" and "refresh my follow-ups"; the lead's own booking link ("find a time that suits us both" -
medium confidence); Wispr notetaker (only where switched on).

## Your call, not a wording fix

- **A. Reconnect setup** - Learning says "on our next call, say set up my reconnect list"; the email you send says
  they can do it themselves or reply to do it together. Which is the rule? I'd go with the email.
- **B. "Your campaign has run out of people" emails** tell clients to type "Help me with my first campaign"
  (the long walk-through). I'd change them to "top up my campaign with this search". This changes a client email.
- **C. "is my Linked Helper licence OK?"** - Claude can't check the licence, it just repeats the topic. Reword to
  "ask me, I can see it" - or build a real check.
- **D. The campaign label in the /wg window** - Learning says the top of the window shows which campaign's
  instructions were used. The current window doesn't show it. Remove the sentence, or put the label back?
- **E. The weekly "learn from my edits" pass** - on for you and one client. When it goes to everyone, YOUR EDITS
  needs a paragraph (it changes instructions by itself and emails an undo link).
- **F. "Scoring runs once a day"** - opening "New connections to welcome" also scores up to eight on the spot.
  Worth saying "if someone shows up unscored, opening your welcome list scores them"? (medium - not traced fully)
- **G. The portal's own "Where Wingguy lives" page** still lists the old tabs (Thanks for Connecting, Follow-Ups,
  New Leads). A portal fix, not Learning.
- **H. Roland's file-off-the-machine section** - waiting on one Firefox test on your machine.

## What the reviewers couldn't check

Which clients have each switch (three-tab layout, Reconnect searches, re-score, Wispr, recording hold); what the
per-screen "?" Help panels say; third-party screens (LinkedIn, Linked Helper, Binary Lane, Cloudflare's code page -
"Send login code" may really say "Send me a code").
