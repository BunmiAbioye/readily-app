// Shared, deterministic digest logic for Readily.
// Used by api/digest-cron.js (scheduled email) and WeeklyDigestScreen (on demand).
// The underscore prefix keeps Vercel from exposing this file as a route.
//
// Principle: the digest may only restate what is DOCUMENTED. Whether there is anything to
// say, how appointments are labelled, and what the coverage statement says are all decided
// by code, not by the model. The model (optional) only phrases a short summary of provider
// notes, and its output is rejected if it strays outside what the notes contain.

export const NO_NOTES_TEXT = 'Readily has no provider notes for this week.';
export const NO_NOTE_LABEL = 'Scheduled; no provider note available.';
export const SCHEDULE_UNKNOWN_TEXT =
  "Readily doesn't have appointment information for this week, so this digest can't say whether any visits took place.";

// Fixed encouragement shown on weeks with no provider notes. Never AI-written, and it only
// describes what Readily does: no claims about providers, schedules, or health.
export const ENCOURAGEMENT = {
  title: 'Make next week count',
  intro: 'A few minutes in Readily next week is all it takes to get a digest worth reading.',
  points: [
    'Ask your providers to add a quick Readily note after each visit: a win, what they\'re working on, and one idea for home.',
    'Log a home moment yourself in under a minute: what worked and what was hard. It appears in your digest next to provider notes.',
    'Invite any provider who isn\'t on your Readily team yet, so every update lands in one place.',
    'The more that\'s documented, the more your digest can show: wins, patterns across providers, and what\'s still in progress.',
  ],
};

const clean = (v) => {
  const s = (v ?? '').toString().trim();
  return s === '—' || s === '-' ? '' : s;
};

// Accepts DB rows (snake_case) and app rows (camelCase).
export function normalizeSession(s = {}) {
  return {
    id: s.id ?? null,
    date: clean(s.date),
    providerId: s.provider_id ?? s.providerId ?? null,
    provider: clean(s.provider ?? s.provider_name),
    role: clean(s.role),
    response: clean(s.response),
    win: clean(s.win),
    challenge: clean(s.challenge),
    forFamily: clean(s.for_family ?? s.forFamily),
  };
}

// A "provider note" means actual written content, not just a rating.
export const hasNote = (s) => !!(s.win || s.challenge || s.forFamily);

export function normalizeAppointment(a = {}) {
  return {
    date: clean(a.date),
    providerId: a.provider_id ?? a.providerId ?? null,
    provider: clean(a.provider ?? a.provider_name),
    role: clean(a.role ?? a.type),
    status: clean(a.status).toLowerCase(),
  };
}

const sameProvider = (a, b) =>
  (a.providerId && b.providerId && a.providerId === b.providerId) ||
  (a.provider && b.provider && a.provider.toLowerCase() === b.provider.toLowerCase());

const visitName = (x) =>
  [x.role, x.provider && `with ${x.provider}`, x.date && `(${x.date})`].filter(Boolean).join(' ') || 'Visit';

/**
 * Decide what the week looks like from the data we actually have.
 * appointments: array of confirmed/other appointments, or null/undefined when appointment
 * data is unavailable or incomplete (never treated as "nothing was scheduled").
 */
export function classifyWeek({ sessions = [], appointments = null } = {}) {
  const all = (sessions || []).map(normalizeSession);
  const withNotes = all.filter(hasNote);
  const scheduleKnown = Array.isArray(appointments);
  const confirmed = scheduleKnown
    ? appointments.map(normalizeAppointment).filter((a) => a.status === 'confirmed')
    : [];

  // Confirmed appointments that have no matching written note.
  const undocumented = confirmed.filter(
    (a) => !withNotes.some((s) => sameProvider(a, s) && (!a.date || !s.date || a.date === s.date))
  );

  let kind;
  if (withNotes.length === 0) kind = 'no_notes';
  else if (undocumented.length > 0) kind = 'partial';
  else kind = 'documented';

  return { kind, scheduleKnown, withNotes, undocumented, confirmedCount: confirmed.length };
}

// Phrases the model must never produce. Any hit rejects the AI text and falls back to
// deterministic wording. Covers the failures seen in the Nov 27 digest.
export const FORBIDDEN = [
  /\bno (sessions?|appointments?|visits?|therapy)\b[^.]*\b(scheduled|booked|planned)\b/i,
  /\b(care team|providers?|therapists?|team)\b[^.]*\b(used|took|spent|planned|planning|worked on|regrouped|paused|reviewed)\b/i,
  /\b(break|holiday|time off|pause)\b/i,
  /\b(cancel+ed|rescheduled|postponed|did not happen|didn't happen)\b/i,
  /\b(weather|air quality|pollen|smog|humidity|temperature|forecast)\b/i,
  /\b(asthma|inhaler|medication|dose|dosage|prescri\w+|allerg\w+|seizure|symptoms?)\b/i,
  /\b(won'?t|will not|wouldn'?t|can'?t|cannot|unlikely to|shouldn'?t)\s+(trigger|cause|set off|worsen|harm)\b/i,
  /\b(is|are|should be|will be|perfectly|totally)\s+(safe|fine|ok|okay)\b/i,
  /\b(no risk|nothing to worry|guarantee\w*|rest assured|no need to worry)\b/i,
];

// Extra bans for every AI field: it may not state or promise anything about the future
// schedule or what the care team will do. Looking Ahead can only point at what providers
// themselves wrote as still being worked on.
export const FORBIDDEN_FUTURE = [
  /\b(next week|upcoming|tomorrow|this weekend|coming (days|weeks)|appointments?|sessions? (is|are|will)|scheduled|booked|plan(s|ned|ning)?)\b/i,
  /\bwill\b/i,
];

const words = (t) => new Set((t.toLowerCase().match(/[a-z]{5,}/g) || []));
const numbers = (t) => (t.match(/\d+/g) || []);

// text must be about what the notes say: shares vocabulary with them and adds no new numbers.
export function isGrounded(text, source) {
  const src = words(source);
  const overlap = [...words(text)].filter((w) => src.has(w)).length;
  const srcNums = new Set(numbers(source));
  return overlap >= 2 && numbers(text).every((n) => srcNums.has(n));
}

export function violatesGuardrails(text, { source = null } = {}) {
  const t = clean(text);
  if (!t) return true;
  if (FORBIDDEN.some((re) => re.test(t)) || FORBIDDEN_FUTURE.some((re) => re.test(t))) return true;
  if (source !== null && !isGrounded(t, source)) return true;
  return false;
}

const countPhrase = (n) => (n === 1 ? '1 visit' : `${n} visits`);

const joinNames = (list) => list.map(visitName).join('; ');

// Documented items shown verbatim (not model-written).
function documentedBlocks(withNotes) {
  const wins = withNotes.filter((s) => s.win).map((s) => `${s.win} (${visitName(s)})`);
  const workingOn = withNotes.filter((s) => s.challenge).map((s) => `${s.challenge} (${visitName(s)})`);
  const fromProviders = withNotes
    .filter((s) => s.forFamily)
    .map((s) => `${s.forFamily} (suggested by ${s.provider || s.role || 'provider'})`);
  return { wins, workingOn, fromProviders };
}

// Deterministic summary used when the AI is off, fails, or is rejected by the guardrails.
export function fallbackNarrative(withNotes) {
  return `This digest covers ${countPhrase(withNotes.length)} with provider notes: ${joinNames(withNotes)}. The details below are taken directly from those notes.`;
}

export function buildAiPrompt({ childName, withNotes }) {
  const notes = withNotes
    .map(
      (s, i) =>
        `Note ${i + 1} — ${visitName(s)}${s.response ? ` — response: ${s.response}` : ''}\n` +
        `  Win: ${s.win || 'not documented'}\n  Working on: ${s.challenge || 'not documented'}\n  For family: ${s.forFamily || 'not documented'}`
    )
    .join('\n');
  return (
    `You are summarising provider notes for the parents of ${childName}. Use ONLY the notes below.\n\n${notes}\n\n` +
    `Rules:\n- "narrative": 1-3 plain, warm sentences restating what the notes say.\n` +
    `- "pattern": ${withNotes.length > 1 ? 'one or two sentences naming a theme that appears in MORE THAN ONE note (e.g. the same skill or strategy mentioned by different providers). If no theme is repeated across notes, use an empty string.' : 'empty string (only one note this week).'}\n` +
    `- "lookAhead": one gentle sentence that points to what the notes themselves list under "Working on" or "For family" as still in progress, phrased like "Providers noted that X is still being worked on". Never predict outcomes, name future appointments, or say what anyone will do. If the notes list nothing in progress, use an empty string.\n` +
    `- Use ONLY facts written in the notes. Do not add progress, plans, staff actions, or events not written there.\n` +
    `- Do not mention missing appointments, scheduling, breaks, or what the care team did or will do.\n` +
    `- Do not give medical advice or safety assurances, and do not mention weather or air quality.\n` +
    `Respond ONLY with JSON: {"narrative":"...","pattern":"...","lookAhead":"..."}`
  );
}

function parseFields(raw) {
  try {
    let c = (raw || '').trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '').trim();
    const a = c.indexOf('{'), b = c.lastIndexOf('}');
    if (a !== -1 && b !== -1) c = c.slice(a, b + 1);
    const j = JSON.parse(c);
    return { narrative: clean(j.narrative), pattern: clean(j.pattern), lookAhead: clean(j.lookAhead) };
  } catch {
    return { narrative: '', pattern: '', lookAhead: '' };
  }
}

/**
 * Build the digest. `ai` is an optional async (prompt) => string. It is only ever called
 * when there is at least one provider note, and its output is validated.
 */
export async function generateDigest({ child, sessions, appointments = null, ai = null } = {}) {
  const childName = clean(child?.name) || 'your child';
  const week = classifyWeek({ sessions, appointments });
  const coverage = [];

  // Appointments without notes always get the fixed label.
  for (const a of week.undocumented) coverage.push({ visit: visitName(a), status: NO_NOTE_LABEL });
  for (const s of week.withNotes) coverage.push({ visit: visitName(s), status: 'Provider note available' });

  if (week.kind === 'no_notes') {
    return {
      kind: week.kind,
      generatedByAi: false,
      headline: `${childName}'s weekly update`,
      narrative: NO_NOTES_TEXT,
      coverageNote: week.scheduleKnown ? null : SCHEDULE_UNKNOWN_TEXT,
      coverage,
      bigWin: null, pattern: null, forHome: [], lookAhead: null,
      encouragement: ENCOURAGEMENT,
    };
  }

  const { wins, workingOn, fromProviders } = documentedBlocks(week.withNotes);

  const source = week.withNotes
    .map((s) => [s.role, s.provider, s.date, s.response, s.win, s.challenge, s.forFamily].join(' '))
    .join(' ');
  let narrative = fallbackNarrative(week.withNotes);
  let pattern = null;
  let lookAhead = null;
  let generatedByAi = false;
  if (ai) {
    try {
      const f = parseFields(await ai(buildAiPrompt({ childName, withNotes: week.withNotes })));
      // Each AI field is checked on its own; a bad one is dropped, the rest survive.
      if (f.narrative && !violatesGuardrails(f.narrative, { source })) { narrative = f.narrative; generatedByAi = true; }
      // A pattern needs at least two notes to be a pattern.
      if (week.withNotes.length > 1 && f.pattern && !violatesGuardrails(f.pattern, { source })) { pattern = f.pattern; generatedByAi = true; }
      if (f.lookAhead && !violatesGuardrails(f.lookAhead, { source })) { lookAhead = f.lookAhead; generatedByAi = true; }
    } catch { /* fall back to deterministic text */ }
  }
  // Deterministic Looking Ahead: only what providers wrote as in progress, verbatim.
  if (!lookAhead && workingOn.length) {
    lookAhead = `Providers noted these as still in progress: ${workingOn.join('; ')}`;
  }

  let coverageNote;
  if (week.kind === 'partial') {
    coverageNote =
      `This digest covers only the visits with provider notes (${joinNames(week.withNotes)}). ` +
      `Not covered: ${joinNames(week.undocumented)} — ${NO_NOTE_LABEL}`;
  } else {
    coverageNote = week.scheduleKnown
      ? `This digest covers ${countPhrase(week.withNotes.length)} with provider notes.`
      : `This digest covers ${countPhrase(week.withNotes.length)} with provider notes. ${SCHEDULE_UNKNOWN_TEXT}`;
  }

  return {
    kind: week.kind,
    generatedByAi,
    headline: `${childName}'s week: what providers documented`,
    narrative,
    coverageNote,
    coverage,
    bigWin: wins.length ? wins.join(' • ') : null,
    pattern,
    forHome: fromProviders,
    lookAhead,
  };
}

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Email HTML. Sections only render when the digest actually has content for them.
export function renderDigestHtml(d, { week, appUrl }) {
  const box = (bg, bar, labelColor, textColor, label, body) =>
    `<div style="background:${bg};border-left:3px solid ${bar};border-radius:0 8px 8px 0;padding:12px 16px;margin-bottom:14px;"><div style="font-size:10px;font-weight:700;color:${labelColor};letter-spacing:0.08em;margin-bottom:4px;">${label}</div><div style="font-size:14px;color:${textColor};line-height:1.6;">${body}</div></div>`;
  const cov = d.coverage?.length
    ? box('#f7f5f2', '#a8a49e', '#6b6760', '#2d2b27', 'VISITS THIS WEEK',
        d.coverage.map((c) => `${esc(c.visit)} — ${esc(c.status)}`).join('<br>'))
    : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f7f5f2;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;">
<div style="max-width:560px;margin:40px auto;padding:0 20px 40px;">
  <div style="text-align:center;padding:24px 0 16px;">
    <div style="display:inline-block;width:30px;height:30px;background:#0f766e;border-radius:7px;line-height:30px;text-align:center;font-size:15px;">⚡</div>
    <span style="font-size:16px;font-weight:800;color:#0f0e0c;letter-spacing:-0.02em;vertical-align:middle;margin-left:8px;">Readily</span>
  </div>
  <div style="background:#fff;border-radius:16px;padding:32px 28px;border:1px solid #e8e4de;">
    <div style="font-size:10px;font-weight:700;color:#0d9488;letter-spacing:0.1em;text-transform:uppercase;margin-bottom:8px;">WEEKLY DIGEST · ${esc(week)}</div>
    <h1 style="margin:0 0 14px;font-size:22px;font-weight:800;color:#0f0e0c;line-height:1.3;">${esc(d.headline)}</h1>
    <p style="margin:0 0 ${d.coverageNote ? 10 : 20}px;font-size:14px;color:#6b6760;line-height:1.7;">${esc(d.narrative)}</p>
    ${d.coverageNote ? `<p style="margin:0 0 20px;font-size:13px;color:#6b6760;line-height:1.6;">${esc(d.coverageNote)}</p>` : ''}
    ${cov}
    ${d.encouragement ? box('#f0fdfa', '#0d9488', '#0d9488', '#134e4a', '💡 ' + esc(d.encouragement.title).toUpperCase(), `${esc(d.encouragement.intro)}<br><br>` + d.encouragement.points.map((t) => `• ${esc(t)}`).join('<br>')) : ''}
    ${d.bigWin ? box('#f0fdf4', '#059669', '#059669', '#14532d', '🏆 DOCUMENTED WINS', esc(d.bigWin)) : ''}
    ${d.pattern ? box('#f0f9ff', '#0284c7', '#0284c7', '#0c4a6e', '🔍 PATTERN ACROSS NOTES', esc(d.pattern)) : ''}
    ${d.forHome?.length ? box('#faf5ff', '#7c3aed', '#7c3aed', '#4c1d95', '🏠 SUGGESTED BY YOUR PROVIDERS', d.forHome.map((t) => `• ${esc(t)}`).join('<br>')) : ''}
    ${d.lookAhead ? box('#f7f5f2', '#a8a49e', '#6b6760', '#2d2b27', '🌅 LOOKING AHEAD', esc(d.lookAhead)) : ''}
    <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <a href="${esc(appUrl)}" style="display:inline-block;padding:12px 28px;background:#0d9488;border-radius:10px;color:#fff;font-size:14px;font-weight:700;text-decoration:none;">Open Readily →</a>
    </td></tr></table>
  </div>
  <div style="text-align:center;padding:16px 0 0;">
    <p style="margin:0;font-size:11px;color:#a8a49e;line-height:1.6;">Readily summarises what providers have documented. It does not give medical advice. · <a href="${esc(appUrl)}" style="color:#0d9488;text-decoration:none;">readily.ablepam.ca</a></p>
  </div>
</div></body></html>`;
}
