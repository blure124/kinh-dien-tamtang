// public/_worker.js

async function hashPIN(pin) {
  const msgUint8 = new TextEncoder().encode(pin);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

function stripHtml(html) {
  return (html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseDpdSummary(summaryHtml) {
  if (!summaryHtml) return [];
  const entries = [];
  const pRegex = /<p[^>]*class=["']?summary["']?[^>]*>([\s\S]*?)<\/p>/gi;
  let match;
  while ((match = pRegex.exec(summaryHtml)) !== null) {
    const block = match[1];
    const headMatch = block.match(/<a[^>]*class=["']?summary-link["']?[^>]*>([\s\S]*?)<\/a>/i);
    const headword = headMatch ? stripHtml(headMatch[1]) : '';
    const boldMatch = block.match(/<b>([\s\S]*?)<\/b>/i);
    const boldMeaning = boldMatch ? stripHtml(boldMatch[1]) : '';

    // Remove anchor links and trailing arrow to isolate POS + extra meaning
    let cleaned = block
      .replace(/<a[^>]*class=["']?summary-link["']?[^>]*>[\s\S]*?<\/a>/gi, '')
      .replace(/►/g, '');
    const fullText = stripHtml(cleaned);

    // Extract POS token at the start (e.g. masc., fem., nt., adj., ind., pr., aor., pp., ger., grammar., sandhi.)
    let pos = '';
    let restText = fullText;
    const posMatch = fullText.match(/^([a-zA-Z]+\.)\s*(.*)$/);
    if (posMatch) {
      pos = posMatch[1];
      restText = posMatch[2];
    }

    const meaningEn = boldMeaning || restText;
    const extraEn = boldMeaning && restText !== boldMeaning ? restText.replace(boldMeaning, '').replace(/^[;\s]+/, '').trim() : '';

    if (headword || meaningEn) {
      entries.push({
        headword,
        pos,
        meaning_en: meaningEn,
        extra_en: extraEn,
        is_grammar: pos === 'grammar.' || headword.startsWith('grammar:')
      });
    }
  }
  return entries;
}

async function translateEnToViBatch(texts) {
  if (!texts || texts.length === 0) return [];
  const joined = texts.join('\n');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=vi&dt=t&q=${encodeURIComponent(joined)}`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) return [];
    const data = await res.json();
    const translatedFull = (data && data[0] ? data[0].map(seg => seg[0]).join('') : '').trim();
    return translatedFull.split('\n').map(s => s.trim());
  } catch (e) {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function handlePaliDict(rawQuery, corsHeaders) {
  const cleaned = (rawQuery || '')
    .trim()
    .toLowerCase()
    .replace(/^[“"‘'(`\[—\-,.;:!?]+|[”"’')`\]—\-,.;:!?]+$/g, '');

  if (!cleaned) {
    return new Response(JSON.stringify({ word: '', entries: [], source: 'none' }), { status: 200, headers: corsHeaders });
  }

  // DPD prefers ṃ over ṁ in some lookups, SuttaCentral prefers ṁ
  const variants = [cleaned];
  if (cleaned.includes('ṁ')) variants.push(cleaned.replace(/ṁ/g, 'ṃ'));
  else if (cleaned.includes('ṃ')) variants.push(cleaned.replace(/ṃ/g, 'ṁ'));

  let entries = [];
  let source = 'none';

  // 1. Try Digital Pāḷi Dictionary (DPD)
  for (const v of variants) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const dpdRes = await fetch(`https://dpdict.net/search_json?q=${encodeURIComponent(v)}`, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TamTangPali/1.0)' }
      });
      clearTimeout(timer);
      if (dpdRes.ok) {
        const dpdData = await dpdRes.json();
        const parsed = parseDpdSummary(dpdData.summary_html);
        if (parsed.length > 0) {
          entries = parsed.slice(0, 12);
          source = 'DPD (Digital Pāḷi Dictionary)';
          break;
        }
      }
    } catch (e) {}
  }

  // 2. Fallback to SuttaCentral Dictionary API
  if (entries.length === 0) {
    const scWord = cleaned.replace(/ṃ/g, 'ṁ');
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const scRes = await fetch(`https://suttacentral.net/api/dictionary_full/${encodeURIComponent(scWord)}`, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TamTangPali/1.0)' }
      });
      clearTimeout(timer);
      if (scRes.ok) {
        const scData = await scRes.json();
        if (Array.isArray(scData) && scData.length > 0) {
          entries = scData.slice(0, 8).map(item => ({
            headword: item.entry || scWord,
            pos: item.grammar || '',
            meaning_en: Array.isArray(item.definition) ? item.definition.slice(0, 3).join('; ') : (item.definition || ''),
            extra_en: '',
            is_grammar: false
          }));
          source = 'SuttaCentral Dictionary';
        }
      }
    } catch (e) {}
  }

  // 3. Batch-translate concise English meanings to Vietnamese
  const nonGrammarIndices = [];
  const toTranslate = [];
  entries.forEach((ent, idx) => {
    if (!ent.is_grammar && ent.meaning_en && toTranslate.length < 6) {
      nonGrammarIndices.push(idx);
      toTranslate.push(ent.meaning_en.slice(0, 220));
    }
  });

  if (toTranslate.length > 0) {
    const viList = await translateEnToViBatch(toTranslate);
    nonGrammarIndices.forEach((entryIdx, tIdx) => {
      if (viList[tIdx]) {
        entries[entryIdx].meaning_vi = viList[tIdx];
      }
    });
  }

  return new Response(
    JSON.stringify({ word: cleaned, source, entries }),
    {
      status: 200,
      headers: {
        ...corsHeaders,
        'Cache-Control': 'public, max-age=86400'
      }
    }
  );
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    const corsHeaders = {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname.startsWith('/api/')) {
      // API 0: Tra cứu Từ điển Pali - Anh - Việt (Không cần D1 Database)
      if (url.pathname === '/api/pali-dict') {
        const query = url.searchParams.get('q') || '';
        return handlePaliDict(query, corsHeaders);
      }

      // 1. Kiểm tra Binding DB
      if (!env.DB) {
        return new Response(JSON.stringify({ error: 'Chưa cấu hình Binding D1 Database (DB) trên Cloudflare Dashboard.' }), { status: 500, headers: corsHeaders });
      }

      try {
        // API 1: Tra cứu Tìm kiếm (FTS5)
        if (url.pathname === '/api/search') {
          const query = url.searchParams.get('q');
          if (!query) return new Response(JSON.stringify([]), { status: 200, headers: corsHeaders });
          
          const cleanQuery = query.replace(/[^\p{L}\p{N}\s]/gu, '').trim();
          if (cleanQuery.length < 1) return new Response(JSON.stringify([]), { status: 200, headers: corsHeaders });

          // Chuẩn hóa từ khóa FTS5 chống lỗi syntax
          const words = cleanQuery.split(/\s+/).filter(Boolean);
          const ftsQuery = words.map(w => `"${w}"*`).join(' AND ');

          try {
            const { results } = await env.DB.prepare(`
              SELECT url_kinh, title, snippet(SearchIndex, 2, '<mark class="bg-yellow-200 text-gray-900 font-bold px-1 rounded">', '</mark>', '...', 25) as snippet
              FROM SearchIndex
              WHERE SearchIndex MATCH ?
              ORDER BY rank
              LIMIT 30
            `).bind(ftsQuery).all();
            
            return new Response(JSON.stringify(results || []), { status: 200, headers: corsHeaders });
          } catch(sqlErr) {
            return new Response(JSON.stringify({ error: 'Bảng dữ liệu tìm kiếm chưa được khởi tạo. Hãy nạp seed-search.sql vào D1.' }), { status: 500, headers: corsHeaders });
          }
        }

        // API 2: Đăng ký
        if (request.method === 'POST' && url.pathname === '/api/register') {
          const { username, pin } = await request.json();
          if (!username || !pin || pin.length !== 6) {
            return new Response(JSON.stringify({ error: 'Username và mã PIN 6 số là bắt buộc' }), { status: 400, headers: corsHeaders });
          }

          const existing = await env.DB.prepare("SELECT username FROM Users WHERE username = ?").bind(username).first();
          if (existing) {
            return new Response(JSON.stringify({ error: 'Tài khoản đã tồn tại' }), { status: 400, headers: corsHeaders });
          }

          const pinHash = await hashPIN(pin);
          await env.DB.prepare("INSERT INTO Users (username, pin_hash) VALUES (?, ?)").bind(username, pinHash).run();
          return new Response(JSON.stringify({ success: true, message: 'Đăng ký thành công' }), { status: 200, headers: corsHeaders });
        }

        // API 3: Đăng nhập
        if (request.method === 'POST' && url.pathname === '/api/login') {
          const { username, pin } = await request.json();
          const pinHash = await hashPIN(pin);

          const user = await env.DB.prepare("SELECT username FROM Users WHERE username = ? AND pin_hash = ?").bind(username, pinHash).first();
          if (!user) {
            return new Response(JSON.stringify({ error: 'Sai tài khoản hoặc mã PIN' }), { status: 401, headers: corsHeaders });
          }

          const token = btoa(JSON.stringify({ username, exp: Date.now() + (86400000 * 30) }));
          return new Response(JSON.stringify({ success: true, token, username }), { status: 200, headers: corsHeaders });
        }

        // API 4: Bookmarks
        if (url.pathname === '/api/bookmarks') {
          const authHeader = request.headers.get('Authorization');
          if (!authHeader) return new Response(JSON.stringify({ error: 'Chưa đăng nhập' }), { status: 401, headers: corsHeaders });
          
          const tokenStr = authHeader.replace('Bearer ', '');
          let username = '';
          try {
            const tokenData = JSON.parse(atob(tokenStr));
            if (tokenData.exp < Date.now()) throw new Error('Token hết hạn');
            username = tokenData.username;
          } catch(e) {
            return new Response(JSON.stringify({ error: 'Token không hợp lệ' }), { status: 401, headers: corsHeaders });
          }

          if (request.method === 'POST') {
            const { url_kinh, selected_text, note_content } = await request.json();
            const cleanUrl = decodeURIComponent(url_kinh);
            await env.DB.prepare(
              "INSERT INTO Bookmarks (username, url_kinh, paragraph_id, start_offset, end_offset, selected_text, note_content) VALUES (?, ?, ?, ?, ?, ?, ?)"
            ).bind(username, cleanUrl, "global", 0, 0, selected_text, note_content || '').run();
            return new Response(JSON.stringify({ success: true }), { status: 200, headers: corsHeaders });
          }

          if (request.method === 'GET') {
            const urlKinh = url.searchParams.get('url');
            if (urlKinh) {
              const cleanUrl = decodeURIComponent(urlKinh);
              const { results } = await env.DB.prepare(
                "SELECT id, selected_text, note_content FROM Bookmarks WHERE username = ? AND url_kinh = ?"
              ).bind(username, cleanUrl).all();
              return new Response(JSON.stringify(results || []), { status: 200, headers: corsHeaders });
            } else {
              const { results } = await env.DB.prepare(
                "SELECT id, url_kinh, selected_text, note_content, updated_at FROM Bookmarks WHERE username = ? ORDER BY updated_at DESC"
              ).bind(username).all();
              return new Response(JSON.stringify(results || []), { status: 200, headers: corsHeaders });
            }
          }

          if (request.method === 'DELETE') {
            const { id } = await request.json();
            await env.DB.prepare("DELETE FROM Bookmarks WHERE id = ? AND username = ?").bind(id, username).run();
            return new Response(JSON.stringify({ success: true }), { status: 200, headers: corsHeaders });
          }
        }

        // API 5: Progress
        if (url.pathname === '/api/progress') {
          const authHeader = request.headers.get('Authorization');
          if (!authHeader) return new Response(JSON.stringify({ error: 'Chưa đăng nhập' }), { status: 401, headers: corsHeaders });
          
          const tokenStr = authHeader.replace('Bearer ', '');
          let username = '';
          try {
            const tokenData = JSON.parse(atob(tokenStr));
            username = tokenData.username;
          } catch(e) {
            return new Response(JSON.stringify({ error: 'Token không hợp lệ' }), { status: 401, headers: corsHeaders });
          }

          if (request.method === 'POST') {
            const { url_kinh, scroll_y, text_snippet } = await request.json();
            const cleanUrl = decodeURIComponent(url_kinh);

            await env.DB.prepare("DELETE FROM Bookmarks WHERE username = ? AND url_kinh = ? AND selected_text = '[PROGRESS]'").bind(username, cleanUrl).run();
            
            const noteData = JSON.stringify({ y: scroll_y, text: text_snippet || '' });
            
            await env.DB.prepare(
              "INSERT INTO Bookmarks (username, url_kinh, paragraph_id, start_offset, end_offset, selected_text, note_content) VALUES (?, ?, 'PROGRESS', 0, 0, '[PROGRESS]', ?)"
            ).bind(username, cleanUrl, noteData).run();
            return new Response(JSON.stringify({ success: true }), { status: 200, headers: corsHeaders });
          }

          if (request.method === 'GET') {
            const urlKinh = url.searchParams.get('url');
            if (urlKinh) {
               const cleanUrl = decodeURIComponent(urlKinh);
               const record = await env.DB.prepare("SELECT note_content FROM Bookmarks WHERE username = ? AND url_kinh = ? AND selected_text = '[PROGRESS]'").bind(username, cleanUrl).first();
               return new Response(JSON.stringify({ data: record ? record.note_content : null }), { status: 200, headers: corsHeaders });
            }
          }
        }

        return new Response(JSON.stringify({ error: 'API route not found' }), { status: 404, headers: corsHeaders });

      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    return env.ASSETS.fetch(request);
  }
};
