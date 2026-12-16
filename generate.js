module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Dozwolona tylko metoda POST.' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const promptText = String(body.prompt || '').trim();
    const target = String(body.target || 'round1');
    const customKey = String(body.customKey || '').trim();

    if (!promptText) {
      return res.status(400).json({ ok: false, error: 'Brak tematu pytań.' });
    }

    const apiKey = (
      customKey ||
      process.env.AI_API_KEY ||
      process.env.GROQ_API_KEY ||
      process.env.OPENROUTER_API_KEY ||
      process.env.GEMINI_API_KEY ||
      ''
    ).trim();

    if (!apiKey) {
      return res.status(500).json({
        ok: false,
        error: 'Brak klucza w zmiennych środowiskowych Vercel. Dodaj zmienną AI_API_KEY (lub GROQ_API_KEY / OPENROUTER_API_KEY / GEMINI_API_KEY) w Settings -> Environment Variables i zrób Redeploy.'
      });
    }

    const totalCats = target === 'both' ? 12 : 6;
    const systemPrompt = `Ułóż po polsku dokładnie ${totalCats} kategorii do teleturnieju Va Banque na temat: "${promptText}".
W każdej kategorii daj dokładnie 5 krótkich, konkretnych pytań (rosnąco trudnością) i krótką, jednoznaczną odpowiedź.
Liczby zapisuj cyframi, potęgi małą cyfrą w górze (np. 5², 2³). Nie używaj podwójnych cudzysłowów w tekstach (użyj „ ”).
Zwróć WYŁĄCZNIE sam JSON:
{"categories":[{"name":"Nazwa","questions":[["p1","o1"],["p2","o2"],["p3","o3"],["p4","o4"],["p5","o5"]]}]}`;

    const repairAndParseJson = (raw) => {
      if (!raw) return null;
      let s = String(raw).trim();
      s = s.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      s = s.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim();

      const firstBrace = s.indexOf('{');
      const firstBracket = s.indexOf('[');
      let start = -1;
      if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) start = firstBrace;
      else if (firstBracket !== -1) start = firstBracket;
      if (start === -1) return null;
      s = s.slice(start);

      const lastBrace = s.lastIndexOf('}');
      const lastBracket = s.lastIndexOf(']');
      const end = Math.max(lastBrace, lastBracket);
      if (end > 0) s = s.slice(0, end + 1);

      const cleanTrailing = (str) => str.replace(/,\s*([\]}])/g, '$1');
      try {
        return JSON.parse(cleanTrailing(s));
      } catch (e) {}

      let truncated = cleanTrailing(s).replace(/,\s*$/, '');
      const stack = [];
      let inStr = false;
      let escNext = false;
      for (let i = 0; i < truncated.length; i++) {
        const ch = truncated[i];
        if (escNext) { escNext = false; continue; }
        if (ch === '\\' && inStr) { escNext = true; continue; }
        if (ch === '"') { inStr = !inStr; continue; }
        if (!inStr) {
          if (ch === '{') stack.push('}');
          else if (ch === '[') stack.push(']');
          else if ((ch === '}' || ch === ']') && stack.length && stack[stack.length - 1] === ch) {
            stack.pop();
          }
        }
      }
      if (inStr) truncated += '"';
      truncated = cleanTrailing(truncated).replace(/,\s*$/, '');
      while (stack.length) truncated += stack.pop();
      try {
        return JSON.parse(cleanTrailing(truncated));
      } catch (e) {
        return null;
      }
    };

    const normalizeCategories = (rawList, expectedCount) => {
      if (!Array.isArray(rawList) || !rawList.length) return null;
      const out = [];
      for (let c = 0; c < Math.min(expectedCount, rawList.length); c++) {
        const item = rawList[c] || {};
        const name = String(item.name || item.category || `Kategoria ${c + 1}`).trim().slice(0, 45);
        const qs = Array.isArray(item.questions) ? item.questions : [];
        const pairs = [];
        for (let q = 0; q < 5; q++) {
          const entry = qs[q];
          if (Array.isArray(entry)) {
            pairs.push([String(entry[0] || 'Pytanie').trim(), String(entry[1] || 'Odpowiedź').trim()]);
          } else if (entry && typeof entry === 'object') {
            pairs.push([String(entry.q || entry.question || 'Pytanie').trim(), String(entry.a || entry.answer || 'Odpowiedź').trim()]);
          } else {
            pairs.push([`Pytanie ${q + 1} z kategorii ${name}`, 'Odpowiedź']);
          }
        }
        out.push({ name, questions: pairs });
      }
      while (out.length < expectedCount) {
        const idx = out.length + 1;
        out.push({
          name: `Kategoria ${idx}`,
          questions: Array.from({ length: 5 }, (_, k) => [`Pytanie ${k + 1}`, `Odpowiedź ${k + 1}`])
        });
      }
      return out;
    };

    const extractCategories = (rawText) => {
      let txt = String(rawText || '').trim();
      try {
        const outer = JSON.parse(txt);
        if (outer?.choices?.[0]?.message) {
          txt = outer.choices[0].message.content || outer.choices[0].message.reasoning || '';
        } else if (outer?.candidates?.[0]?.content?.parts?.[0]?.text) {
          txt = outer.candidates[0].content.parts[0].text;
        }
      } catch (e) {}
      const parsed = repairAndParseJson(txt);
      if (!parsed) return null;
      const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed.categories) ? parsed.categories : (Array.isArray(parsed.kategorie) ? parsed.kategorie : null));
      return normalizeCategories(list, totalCats);
    };

    let categories = null;
    let source = '';
    const errors = [];

    // 1. Groq (gsk_...)
    if (/^gsk_/i.test(apiKey)) {
      const groqModels = [
        { id: 'openai/gpt-oss-20b', label: 'Groq (GPT-OSS 20B)' },
        { id: 'llama-3.3-70b-versatile', label: 'Groq (Llama 3.3 70B)' },
        { id: 'llama-3.1-8b-instant', label: 'Groq (Llama 3.1 8B)' }
      ];
      for (const gm of groqModels) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 14000);
        try {
          const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            signal: ctrl.signal,
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + apiKey
            },
            body: JSON.stringify({
              model: gm.id,
              max_tokens: target === 'both' ? 3600 : 2000,
              temperature: 0.35,
              messages: [
                { role: 'system', content: 'Zwracasz wyłącznie poprawny obiekt JSON z kluczem "categories" po polsku.' },
                { role: 'user', content: systemPrompt }
              ]
            })
          });
          clearTimeout(t);
          const text = await resp.text();
          if (resp.ok) {
            const cats = extractCategories(text);
            if (cats && cats.length >= totalCats) {
              categories = cats;
              source = gm.label;
              break;
            }
            errors.push(`${gm.label}: niepoprawny JSON`);
          } else {
            errors.push(`${gm.label}: HTTP ${resp.status} ${text.slice(0, 80)}`);
            if (resp.status === 401) break;
          }
        } catch (err) {
          clearTimeout(t);
          errors.push(`${gm.label}: ${err.message || 'timeout'}`);
        }
      }
    }
    // 2. Google Gemini (AIza...)
    else if (/^AIza/.test(apiKey)) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 18000);
      try {
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: 'POST',
            signal: ctrl.signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: systemPrompt }] }],
              generationConfig: { temperature: 0.35, maxOutputTokens: 4096 }
            })
          }
        );
        clearTimeout(t);
        const text = await resp.text();
        if (resp.ok) {
          const cats = extractCategories(text);
          if (cats && cats.length >= totalCats) {
            categories = cats;
            source = 'Gemini 2.5 Flash';
          } else {
            errors.push('Gemini: niepoprawny JSON');
          }
        } else {
          errors.push(`Gemini: HTTP ${resp.status} ${text.slice(0, 80)}`);
        }
      } catch (err) {
        clearTimeout(t);
        errors.push(`Gemini: ${err.message || 'timeout'}`);
      }
    }
    // 3. OpenRouter (sk-or-...)
    else {
      const attempts = [
        { id: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning', timeout: 16000 },
        { id: 'openrouter/free', label: 'OpenRouter Auto-Free', timeout: 18000 }
      ];
      for (const att of attempts) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), att.timeout);
        try {
          const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            signal: ctrl.signal,
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + apiKey,
              'HTTP-Referer': 'https://va-banque.vercel.app',
              'X-Title': 'Va Banque'
            },
            body: JSON.stringify({
              model: att.id,
              max_tokens: target === 'both' ? 3200 : 1800,
              temperature: 0.35,
              reasoning: { enabled: false },
              messages: [
                { role: 'system', content: 'Zwracasz wyłącznie sam poprawny JSON po polsku bez żadnych komentarzy i bez myślenia.' },
                { role: 'user', content: systemPrompt }
              ]
            })
          });
          clearTimeout(t);
          const text = await resp.text();
          if (resp.ok) {
            const cats = extractCategories(text);
            if (cats && cats.length >= totalCats) {
              categories = cats;
              source = att.label;
              break;
            }
            errors.push(`${att.label}: niepoprawny JSON`);
          } else {
            errors.push(`${att.label}: HTTP ${resp.status} ${text.slice(0, 80)}`);
            if (resp.status === 401) break;
          }
        } catch (err) {
          clearTimeout(t);
          errors.push(`${att.label}: ${err.message || 'timeout'}`);
        }
      }
    }

    if (!categories) {
      return res.status(502).json({
        ok: false,
        error: errors.join(' | ') || 'Nie udało się uzyskać poprawnej odpowiedzi z AI.'
      });
    }

    return res.status(200).json({ ok: true, categories, source });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message || 'Błąd serwera Vercel.' });
  }
};
