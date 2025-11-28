import fetch from 'node-fetch';

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

async function chat(messages) {
  if (!OPENAI_API_KEY) throw new Error('Missing OPENAI_API_KEY');
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      messages,
      temperature: 0.4,
    }),
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '';
}

export async function generateEmail({ job, company, tone }) {
  const msg = [
    { role: 'system', content: 'You are a senior career coach and B2B copywriter. Write concise, high-signal emails that show clear value and fit. No fluff.' },
    { role: 'user', content:
`Write a tailored job application email.

Role: ${job.title || ''}
Company: ${job.company || ''}
Location: ${job.location || ''}

Top requirements:
- ${(job.requirements || []).slice(0,6).join('\n- ')}

Company quick facts:
Tagline: ${company.tagline || ''}
Products: ${(company.products || []).slice(0,5).join(', ')}
Recent news/posts: ${[...(company.recentNews||[]), ...(company.recentPosts||[])]
  .slice(0,3).map(p=>`${p.title ?? ''} (${p.url ?? ''})`).join(' | ')}

Constraints:
- 120–160 words
- 1 subject line + 2 alternatives
- Concrete value props with numbers where possible
- Call to action: short intro call
- Tone: ${tone || 'confident, concise, friendly'}
- If recruiter name available, address them`
    },
  ];
  return chat(msg);
}

export async function generateCheatSheet({ job, company }) {
  const msg = [
    { role: 'system', content: 'You produce one-page, punchy, zero-fluff interview prep notes.' },
    { role: 'user', content:
`Create a one-page interview prep cheat-sheet for ${job.title || ''} at ${job.company || ''}.

Sections:
1) Role Fit (3–5 bullets mapping my experience to their top requirements)
2) Company Snapshot (what they do, who they sell to, why now)
3) Talking Points (3 product or strategy insights tied to their site/blog/news)
4) Likely Questions → Tight Answers (6 Q&A, STAR where sensible)
5) Questions I’ll Ask Them (5 sharp, business-outcome-oriented)
6) Metrics I’ll Reference (3–5 quant examples)
7) 30-60-90 Outline (1–2 bullets per phase)
8) Sources (list the URLs we crawled)

DATA:
JOB = ${JSON.stringify(job)}
COMPANY = ${JSON.stringify(company)}

Style: short bullets. End with 3 red flags to verify.` },
  ];
  return chat(msg);
}