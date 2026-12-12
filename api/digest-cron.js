import { generateDigest, renderDigestHtml } from './_digest.js';

export const config = { runtime: 'edge' };

export default async function handler(req, ctx) {
  const authHeader = req.headers.get('authorization');
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401, headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const anthropicKey = process.env.ANTHROPIC_KEY;
  const resendKey = process.env.RESEND_API_KEY;
  const appUrl = 'https://readily.ablepam.ca';

  if (!supabaseUrl || !supabaseKey || !anthropicKey || !resendKey) {
    return new Response(JSON.stringify({ error: 'Missing env vars' }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    });
  }

  const headers = {
    'Content-Type': 'application/json',
    'apikey': supabaseKey,
    'Authorization': `Bearer ${supabaseKey}`,
  };

  // Dry run: POST /api/digest-cron?dry=1 (same auth). Does everything except email, and
  // returns what would have happened per family (addresses masked). Safe to use any time.
  const dry = new URL(req.url).searchParams.get('dry') === '1';
  const results = [];
  const mask = (e) => String(e || '').replace(/^(.).*(@.*)$/, '$1***$2');

  // Use waitUntil to process after response is sent
  const processAll = async () => {
    try {
      const familiesRes = await fetch(
        `${supabaseUrl}/rest/v1/families?select=id,email,name&digest_enabled=eq.true`,
        { headers }
      );
      const families = await familiesRes.json();
      console.log('[Readily] Processing', families.length, 'families:', families.map(f=>f.email).join(', '));

      for (const family of families) {
        try {
          console.log('[Readily] Processing family:', family.email);
          const childRes = await fetch(
            `${supabaseUrl}/rest/v1/children?family_id=eq.${family.id}&limit=1`,
            { headers }
          );
          const children = await childRes.json();
          console.log('[Readily] Children found for', family.email, ':', children?.length || 0);
          if (!children?.length) { console.log('[Readily] Skipping - no children:', family.email); results.push({ family: mask(family.email), outcome: 'skipped: no child profile' }); continue; }
          const child = children[0];

          const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
          const sessionsRes = await fetch(
            `${supabaseUrl}/rest/v1/sessions?child_id=eq.${child.id}&date=gte.${since}&order=date.desc`,
            { headers }
          );
          const sessions = await sessionsRes.json();
          // A failed lookup is not "no notes": skip rather than send a misleading digest.
          if (!sessionsRes.ok || !Array.isArray(sessions)) {
            console.error('[Readily] Sessions lookup failed for', family.email, '- skipping');
            results.push({ family: mask(family.email), outcome: 'skipped: sessions lookup failed', status: sessionsRes.status });
            continue;
          }

          // No appointments table exists yet, so schedule data is unavailable (null).
          // Never interpret that as "nothing was scheduled".
          const appointments = null;

          // Only called when there is at least one written provider note; output is guard-checked.
          const ai = async (prompt) => {
            const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-api-key': anthropicKey,
                'anthropic-version': '2023-06-01',
              },
              body: JSON.stringify({
                model: 'claude-sonnet-4-6',
                max_tokens: 300,
                messages: [{ role: 'user', content: prompt }],
              }),
            });
            const aiData = await aiRes.json();
            console.log('[Readily] AI response status for', family.email, ':', aiRes.status);
            if (!aiRes.ok) throw new Error('AI error ' + JSON.stringify(aiData));
            return aiData.content?.[0]?.text || '';
          };

          const digest = await generateDigest({ child, sessions, appointments, ai });
          console.log('[Readily] Digest kind for', family.email, ':', digest.kind, 'ai:', digest.generatedByAi);

          const week = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
          const html = renderDigestHtml(digest, { week, appUrl });


          if (dry) {
            results.push({ family: mask(family.email), outcome: 'dry-run: would send', kind: digest.kind, ai: digest.generatedByAi, subject: `${child.name}'s Weekly Digest — ${week}` });
            continue;
          }
          const sendRes = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              from: 'Readily <contact@ablepam.ca>',
              to: [family.email],
              subject: `${child.name}'s Weekly Digest — ${week}`,
              html,
            }),
          });
          // Resend returns 401/403/422 etc. for bad keys or rejected sends; never report those as sent.
          const sendBody = await sendRes.text();
          if (!sendRes.ok) {
            console.error('[Readily] Resend REJECTED digest for', family.email, '- status', sendRes.status, sendBody.slice(0, 300));
            results.push({ family: mask(family.email), outcome: 'resend rejected', status: sendRes.status });
            continue;
          }
          results.push({ family: mask(family.email), outcome: 'sent', kind: digest.kind });
          console.log('[Readily] Digest sent successfully to', family.email, '- Resend status', sendRes.status, sendBody.slice(0, 120));
        } catch(e) {
          console.error(`[Readily] Error for family ${family.id}:`, e.message);
          results.push({ family: mask(family.email), outcome: 'error', message: e.message });
        }
      }
      console.log('[Readily] Digest cron complete');
    } catch(e) {
      console.error('[Readily] Cron error:', e.message);
    }
  };

  // Use waitUntil if available (Vercel edge), otherwise just run
  if (dry) {
    await processAll();
    return new Response(JSON.stringify({ dry: true, results }, null, 2), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }
  if (ctx?.waitUntil) {
    ctx.waitUntil(processAll());
  } else {
    processAll();
  }

  return new Response(JSON.stringify({ status: 'processing' }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
}
