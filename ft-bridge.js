/* Family Table · bridge between the book designer (family-table.html) and Tableau's database.
   Loaded before the builder's own script. It:
   - checks she is signed in and owns the book (?book=<id>)
   - loads the book's recipes, photos and saved design, and hands them to the builder (ftLoadBook)
   - autosaves: recipe text goes back to the `recipes` table (one source of truth with the dashboard),
     layout / order / design go to `recipe_books.design`, photos go to the private recipe-photos bucket
   - takes payment or a promo code (redeem_book_code) (R399 per book, PayFast via payfast-initiate) and removes the watermark once paid (ftSetPaid)
   Contract with the builder: see builder-round5-prompt.md (FT_HOST). */
(function(){
"use strict";
const SB_URL = 'https://aalpoaixingjehgnbfop.supabase.co';
const SB_KEY = 'sb_publishable_ubTdSPCyUwus8voOcwY3kA_SGWO8edE';
const BUCKET = 'recipe-photos';
const SIGN_SECONDS = 60 * 60 * 24 * 7;        // signed photo links last a week (a long design session never loses its photos)
const SAVE_DELAY = 1500, POLL_MS = 15000;
const TEXT = ['name','category','contributor','ingredients','method','message','serves'];
const IMG = ['recipeImage','guestImage'];

const BOOK_ID = (new URLSearchParams(location.search).get('book') || '').trim();
const sb = window.supabase.createClient(SB_URL, SB_KEY, {auth:{persistSession:true, autoRefreshToken:true}});

let book = null;                 // the recipe_books row
let lastDb = {};                 // recipe id → what the database holds now (text + photo paths + original)
let lastDesignJson = '';         // the design as last saved
const pathOf = new Map();        // signed URL → storage path
const unsigned = {};             // recipe id → photo paths we couldn't get a link for (never clear those by accident)
const newRecipeLang = {};       // recipe id → language of a recipe added from the bank (two-language books)
let saveTimer = null, saving = false, again = false, ready = false, failCount = 0;

const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random()*16|0; return (c === 'x' ? r : (r&0x3|0x8)).toString(16); }));

window.FT_HOST = {
  hosted: true,
  paid: false,
  bookUrl: location.href.split('#')[0],
  newId: uuid,
  uploadImage: async function(dataUrl, kind){
    if(!book) throw new Error('not ready');
    const blob = await (await fetch(dataUrl)).blob();
    const path = book.id + '/ft-' + (kind || 'img') + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7) + '.jpg';
    const { error } = await sb.storage.from(BUCKET).upload(path, blob, {contentType:'image/jpeg', upsert:false});
    if(error) throw error;
    const url = await signOne(path);
    if(!url) throw new Error('sign failed');
    return url;
  },
  changed: function(){ if(!ready) return; clearTimeout(saveTimer); saveTimer = setTimeout(save, SAVE_DELAY); setStatus('pending'); },
  buy: function(){ showBuy(); }
};

/* ---------- recipe bank inside the designer (next to "+ Add recipe manually") ---------- */
let bankRows = null;
function watchBankButton(){
  const put = () => {
    const add = document.getElementById('btnAddRecipe');
    if(!add || document.getElementById('ftBankBtn')) return;
    const b = document.createElement('button');
    b.type = 'button'; b.id = 'ftBankBtn'; b.className = 'btn secondary'; b.style.marginRight = '8px';
    b.textContent = '+ Add from the recipe bank';
    b.addEventListener('click', openBankFt);
    add.parentNode.insertBefore(b, add);
  };
  put();
  new MutationObserver(put).observe(document.body, {childList:true, subtree:true});
}
/* ---------- Design step 1: the book's language (two-language books only) ---------- */
function watchBookLang(){
  const put = () => {
    if(book.lang !== 'both') return;
    const pal = document.querySelector('.design-section[data-sec="palette"]');
    let card = document.getElementById('ftBookLang');
    if(!pal || pal.hidden){ if(card) card.remove(); return; }
    if(card && card.nextElementSibling === pal) return;
    if(card) card.remove();
    const L = bookLang();
    card = document.createElement('div');
    card.id = 'ftBookLang'; card.className = 'card';
    card.innerHTML = '<h3 style="margin:0 0 4px">The book\'s language</h3>' +
      '<p class="hint" style="margin:0 0 12px">Chapter names, headings (Ingredients / Bestanddele) and the contents page follow this. Guests can still send recipes in either language, and each recipe stays in the language it was written in.</p>' +
      '<div class="row" style="gap:8px">' +
      ['af','en'].map(k => '<button type="button" class="btn secondary" data-ftlang="' + k + '" aria-pressed="' + (k === L) + '"' + (k === L ? ' style="background:#343834;color:#fff;border-color:#343834"' : '') + '>' + (k === L ? '✓ ' : '') + (k === 'af' ? 'Afrikaans' : 'English') + '</button>').join('') +
      '</div><p class="hint" id="ftBookLangMsg" style="margin:10px 0 0" hidden></p>';
    pal.parentNode.insertBefore(card, pal);
    card.querySelectorAll('[data-ftlang]').forEach(btn => btn.addEventListener('click', () => setBookLang(btn.dataset.ftlang)));
  };
  put();
  new MutationObserver(put).observe(document.body, {childList:true, subtree:true});
}
async function setBookLang(L){
  if(L === bookLang()) return;
  const msg = document.getElementById('ftBookLangMsg');
  const say = t => { if(msg){ msg.hidden = false; msg.textContent = t; } };
  say(L === 'af' ? 'Besig om oor te skakel…' : 'Switching…');
  document.querySelectorAll('#ftBookLang [data-ftlang]').forEach(b => b.disabled = true);
  try{
    await save();                                   // keep every change made so far
    const { error } = await sb.from('recipe_books').update({ book_lang: L }).eq('id', book.id);
    if(error) throw error;
    leaving = true; location.reload();              // loading again switches the standard names and headings
  }catch(e){
    console.error(e); say('That didn\'t work. Please try again.');
    document.querySelectorAll('#ftBookLang [data-ftlang]').forEach(b => b.disabled = false);
  }
}

async function openBankFt(){
  if(!bankRows){
    const { data, error } = await sb.from('recipe_bank').select('*').order('category').order('title_en');
    if(error){ alert('The recipe bank isn\'t available right now. Please try again later.'); return; }
    bankRows = data || [];
  }
  const esc = x => String(x == null ? '' : x).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const cats = (book.categories || []).map(c => c.en);
  const live = () => window.ftGetBook().recipes;
  const allSecs = () => cats.concat([...new Set(bankRows.map(b => b.category))].filter(k => cats.indexOf(k) === -1));
  const countIn = k => live().filter(r => keyOf(r.category) === k).length;
  let lang = bookLang();
  let sec = cats.find(k => countIn(k) < 2 && bankRows.some(b => b.category === k)) || '';
  const ov = document.createElement('div'); ov.id = 'ftBank';
  ov.innerHTML = '<div class="bx" role="dialog" aria-modal="true">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><h3>The recipe bank</h3><button class="x" aria-label="Close">×</button></div>' +
    '<p style="margin:6px 0 12px;color:#7a7068;font-size:13.5px">Tried-and-tested recipes from the Family Table kitchen. They go into your book without a name or message, and you can change them like any other recipe.</p>' +
    '<div class="tools"><select id="ftBankSec"></select>' + (book.lang === 'both' ? '<span class="lg"><button data-l="en">English</button><button data-l="af">Afrikaans</button></span>' : '') + '</div>' +
    '<div class="list" id="ftBankList"></div></div>';
  document.body.appendChild(ov);
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = e => { if(e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  ov.querySelector('.x').addEventListener('click', close);
  ov.addEventListener('click', e => { if(e.target === ov) close(); });
  const selEl = ov.querySelector('#ftBankSec');
  const fillSel = () => { selEl.innerHTML = '<option value="">All sections</option>' + allSecs().map(k => '<option value="' + esc(k) + '">' + esc(secName(k)) + ' (' + countIn(k) + ' in your book)</option>').join(''); selEl.value = sec; };
  selEl.addEventListener('change', () => { sec = selEl.value; draw(); });
  ov.querySelectorAll('.lg button').forEach(b => b.addEventListener('click', () => { lang = b.dataset.l; draw(); }));
  function draw(){
    fillSel();
    ov.querySelectorAll('.lg button').forEach(b => b.classList.toggle('on', b.dataset.l === lang));
    const T = b => lang === 'af' ? (b.title_af || b.title_en) : (b.title_en || b.title_af);
    const have = new Set(live().map(r => String(r.name || '').trim().toLowerCase()));
    const list = bankRows.filter(b => !sec || b.category === sec);
    ov.querySelector('#ftBankList').innerHTML = list.length ? list.map(b => {
      const ing = ((lang === 'af' && b.ingredients_af) ? b.ingredients_af : (b.ingredients_en || b.ingredients_af)) || '';
      const first = ing.split('\n').filter(l => l.trim() && !/:\s*$/.test(l)).slice(0, 4).join(', ');
      const pu = b.photo ? sb.storage.from('bank-photos').getPublicUrl(b.photo).data.publicUrl : '';
      return '<div class="row">' + (pu ? '<img src="' + esc(pu) + '" alt="" style="width:54px;height:54px;object-fit:cover;border-radius:8px;flex:none">' : '') + '<div class="m"><div class="t">' + esc(T(b)) + '</div><div class="s">' + esc(secName(b.category)) + (b.serves ? ' · ' + (lang === 'af' ? 'genoeg vir ' : 'serves ') + esc(b.serves) : '') + '</div><div class="i">' + esc(first) + '…</div></div>' +
        (b.needs_work ? '<span class="tag">Not finished yet</span>' : [b.title_en, b.title_af].some(x => x && have.has(String(x).trim().toLowerCase())) ? '<span class="tag ok">In your book ✓</span>' : '<button class="add" data-add="' + esc(b.id) + '">Add</button>') + '</div>';
    }).join('') : '<p style="color:#7a7068;padding:14px 2px">No bank recipes for this section yet.</p>';
    ov.querySelectorAll('[data-add]').forEach(btn => btn.addEventListener('click', async () => {
      const b = bankRows.find(x => String(x.id) === btn.dataset.add); if(!b) return;
      // the bank photo comes along: read it as a data URL, and the normal save uploads it into this book's own folder
      let photo = null;
      if(b.photo){
        btn.disabled = true; btn.textContent = 'Adding…';
        try{
          const blob = await (await fetch(sb.storage.from('bank-photos').getPublicUrl(b.photo).data.publicUrl)).blob();
          photo = await new Promise((ok, bad) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = bad; fr.readAsDataURL(blob); });
        }catch(e){ console.warn('[Family Table] bank photo not copied', e); }
      }
      const key = cats.indexOf(b.category) !== -1 ? b.category : await ensureBankSection(b.category);
      if(cats.indexOf(key) === -1) cats.push(key);
      const pick = (a, e) => (lang === 'af' && b[a]) ? b[a] : (b[e] || b[a] || '');
      const id = uuid();
      let r = { id, name: T(b), category: label(key), contributor: '', message: '', serves: b.serves || '',
        ingredients: lines(pick('ingredients_af', 'ingredients_en')), method: lines(pick('method_af', 'method_en')), layout: null,
        labelIngredients: '', labelMethod: '', labelServes: '', labelWithLove: '' };
      if(photo) r.recipeImage = photo;
      if(book.lang === 'both' && lang !== bookLang()){
        ['labelIngredients','labelMethod','labelServes','labelWithLove','labelContinues'].forEach(k => r[k] = DEFAULT_LABELS[lang][k]);
        r.autoWords = lang;
      }
      if(typeof normalizeLoadedRecipe === 'function') r = normalizeLoadedRecipe(r);
      newRecipeLang[id] = lang;
      window.ftGetBook().recipes.push(r);
      if(typeof render === 'function') render();
      window.FT_HOST.changed();
      draw();
    }));
  }
  draw();
}

/* ---------- Recipes step: chapters open and close (all closed at first; the ones she opens are remembered per book on this device) ---------- */
const openCats = (() => { try { return new Set(JSON.parse(localStorage.getItem('ft-open-' + BOOK_ID) || '[]')); } catch(e){ return new Set(); } })();
const saveOpen = () => { try { localStorage.setItem('ft-open-' + BOOK_ID, JSON.stringify([...openCats])); } catch(e){} };
let seenRecipeIds = null;   // a recipe added after the book opened shows its chapter, so she sees where it went
function applyCatFolding(){
  const tb = document.getElementById('recipeRows'); if(!tb) return;
  const heads = [...tb.querySelectorAll('tr.cat-group-row')];
  const ids = [...tb.querySelectorAll('tr.clickable[data-id]')].map(el => el.dataset.id);
  if(seenRecipeIds === null) seenRecipeIds = new Set(ids);
  const fresh = new Set(ids.filter(id => !seenRecipeIds.has(id))); ids.forEach(id => seenRecipeIds.add(id));
  let changed = false;
  heads.forEach(h => {
    const td = h.firstElementChild; if(!td) return;
    const name = (td.dataset.ftCat || td.textContent).trim();
    td.dataset.ftCat = name;
    if(td.colSpan < 7) td.colSpan = 7;   // the chapter bar spans the full table width
    let el = h.nextElementSibling;
    while(el && !el.classList.contains('cat-group-row')){
      if(fresh.has(el.dataset.id) && !openCats.has(name)){ openCats.add(name); changed = true; }
      el = el.nextElementSibling;
    }
    let n = 0; el = h.nextElementSibling;
    const closed = !openCats.has(name);
    while(el && !el.classList.contains('cat-group-row')){
      if(el.classList.contains('clickable')) n++;
      el.style.display = closed ? 'none' : '';
      el = el.nextElementSibling;
    }
    const want = (closed ? '▸ ' : '▾ ') + name + ' · ' + n + (n === 1 ? ' recipe' : ' recipes');
    if(td.textContent !== want) td.textContent = want;
    h.style.cursor = 'pointer'; h.title = closed ? 'Show this chapter' : 'Hide this chapter';
    if(!h.dataset.ftFold){
      h.dataset.ftFold = '1';
      h.addEventListener('click', () => { const k = td.dataset.ftCat; openCats.has(k) ? openCats.delete(k) : openCats.add(k); saveOpen(); applyCatFolding(); });
    }
  });
  if(changed) saveOpen();
  // one button in the sticky header: open / close all chapters
  const add = document.getElementById('btnAddRecipe');
  if(add && heads.length){
    let t = document.getElementById('ftFoldAll');
    if(!t){
      t = document.createElement('button'); t.type = 'button'; t.id = 'ftFoldAll'; t.className = 'btn secondary'; t.style.marginRight = '8px';
      t.addEventListener('click', () => {
        const names = [...document.querySelectorAll('#recipeRows tr.cat-group-row td')].map(td => td.dataset.ftCat);
        const allOpen = names.every(n => openCats.has(n));
        names.forEach(n => allOpen ? openCats.delete(n) : openCats.add(n)); saveOpen(); applyCatFolding();
      });
      const bank = document.getElementById('ftBankBtn');
      (bank || add).parentNode.insertBefore(t, bank || add);
    }
    const names = heads.map(h => h.firstElementChild.dataset.ftCat);
    const label = names.every(n => openCats.has(n)) ? 'Close all chapters' : 'Open all chapters';
    if(t.textContent !== label) t.textContent = label;
  }
}
function watchCatFolding(){
  let busy = false;
  new MutationObserver(() => { if(busy) return; busy = true; requestAnimationFrame(() => { applyCatFolding(); busy = false; }); })
    .observe(document.body, {childList:true, subtree:true});
  applyCatFolding();
}

/* ---------- small UI: loading cover + save status ---------- */
function css(){
  const st = document.createElement('style');
  st.textContent =
    '#ftCover{position:fixed;inset:0;background:#fffdfa;z-index:99999;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:14px;font:500 15px "Plus Jakarta Sans",system-ui,sans-serif;color:#7a7068;text-align:center;padding:20px}' +
    '#ftCover b{color:#343834;font-size:18px}#ftCover a{color:#6e8a70}' +
    '#ftBack{display:block;margin:0 0 18px;padding:8px 12px;border-radius:10px;background:rgba(148,171,150,.18);color:#6e8a70;font:600 13px "Plus Jakarta Sans",system-ui,sans-serif;text-decoration:none}#ftBack:hover{background:rgba(148,171,150,.3)}#ftBack span{display:block;font-weight:500;color:#7a7068;font-size:12px;margin-top:2px}' +
    '#ftStatus{position:fixed;right:16px;bottom:78px;z-index:9000;font:600 12.5px "Plus Jakarta Sans",system-ui,sans-serif;padding:7px 14px;border-radius:999px;background:#f2efea;color:#6e8a70;border:1px solid #ddd9cc;box-shadow:0 6px 18px rgba(52,56,52,.08);transition:opacity .3s}' +
    // an empty chapter is dimmed with opacity, which trapped its photo picker underneath the next chapter: dim its parts instead
    '.category-row.category-row-empty{opacity:1}' +
    '.category-row-empty>:not(.cat-thumb-wrap),.category-row-empty .cat-thumb-btn{opacity:.55}' +
    '.category-row:has(.cat-thumb-picker:not([hidden])){z-index:30}' +
    '.main-header:has(#btnAddRecipe){position:sticky;top:0;z-index:40;background:#fffdfa;box-shadow:0 6px 14px -12px rgba(52,56,52,.35)}' +
    '#ftStatus.side{position:static;margin:-12px 0 18px 2px;padding:0;background:none;border:none;box-shadow:none;font-size:12px;font-weight:600}' +
    '#ftStatus.err{background:rgba(224,80,80,.08);color:#c9574c;border-color:#f0c4bf}' +
    '#ftBuy{position:fixed;inset:0;background:rgba(52,56,52,.35);z-index:99998;display:flex;align-items:center;justify-content:center;padding:16px}' +
    '#ftBuy .bx{background:#fffdfa;border-radius:14px;max-width:440px;padding:26px;font:500 15px/1.55 "Plus Jakarta Sans",system-ui,sans-serif;color:#343834;box-shadow:0 18px 50px rgba(52,56,52,.18)}' +
    '#ftBank{position:fixed;inset:0;background:rgba(52,56,52,.35);z-index:99998;display:flex;align-items:center;justify-content:center;padding:16px}' +
    '#ftBank .bx{background:#fffdfa;border-radius:14px;width:min(620px,100%);max-height:86vh;display:flex;flex-direction:column;padding:22px 24px;font:500 14.5px/1.5 "Plus Jakarta Sans",system-ui,sans-serif;color:#343834;box-shadow:0 18px 50px rgba(52,56,52,.18)}' +
    '#ftBank h3{margin:0;font-size:20px}#ftBank .x{border:none;background:none;font-size:24px;line-height:1;cursor:pointer;color:#7a7068}' +
    '#ftBank .tools{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 12px}#ftBank select{font:inherit;padding:8px 12px;border:1px solid #ddd9cc;border-radius:10px;background:#fff;max-width:100%}' +
    '#ftBank .lg{display:flex;border:1px solid #ddd9cc;border-radius:999px;overflow:hidden}#ftBank .lg button{border:none;background:#fff;font:inherit;font-weight:600;font-size:13px;padding:7px 14px;cursor:pointer;color:#7a7068}#ftBank .lg button.on{background:#6e8a70;color:#fff}' +
    '#ftBank .list{overflow:auto;border-top:1px solid #eee9df}#ftBank .row{display:flex;gap:12px;align-items:center;padding:12px 2px;border-bottom:1px solid #eee9df}#ftBank .row .m{flex:1;min-width:0}' +
    '#ftBank .t{font-weight:700}#ftBank .s{font-size:12.5px;color:#7a7068}#ftBank .i{font-size:12.5px;color:#9a918a;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '#ftBank .add{font:inherit;font-weight:600;font-size:13px;border-radius:999px;padding:7px 16px;cursor:pointer;border:none;background:#6e8a70;color:#fff;white-space:nowrap}#ftBank .tag{font-size:12px;font-weight:600;color:#7a7068;white-space:nowrap}#ftBank .tag.ok{color:#6e8a70}' +
    '#ftBuy h3{margin:0 0 10px;font-size:20px}#ftBuy p{margin:0 0 16px;color:#7a7068}' +
    '#ftBuy button{font:inherit;font-weight:600;border-radius:999px;padding:10px 20px;cursor:pointer;border:1px solid #ddd9cc;background:transparent;color:#343834}' +
    '#ftBuy .code{display:flex;gap:8px;margin-top:10px}#ftBuy .code input{flex:1;min-width:0;font:inherit;padding:9px 14px;border:1px solid #ddd9cc;border-radius:999px;text-transform:uppercase;letter-spacing:.05em;background:#fff}' +
    '#ftBuy .row{display:flex;gap:10px;flex-wrap:wrap}#ftBuy .go{background:#f5ac9f;border-color:#f5ac9f;color:#5b3a33}#ftBuy .go:hover{background:#f09888}#ftBuy .go:disabled{opacity:.6;cursor:wait}' +
    '#ftToast{position:fixed;left:50%;top:18px;transform:translateX(-50%);z-index:99997;max-width:min(520px,calc(100vw - 32px));background:#fffdfa;border:1px solid #ddd9cc;border-left:4px solid #94ab96;border-radius:12px;padding:12px 16px;font:500 14px/1.5 "Plus Jakarta Sans",system-ui,sans-serif;color:#343834;box-shadow:0 12px 34px rgba(52,56,52,.14);transition:opacity .4s}#ftToast a{color:#6e8a70}';
  document.head.appendChild(st);
}
function cover(html){
  let c = document.getElementById('ftCover');
  if(!c){ c = document.createElement('div'); c.id = 'ftCover'; document.body.appendChild(c); }
  c.innerHTML = html;
}
function uncover(){ const c = document.getElementById('ftCover'); if(c) c.remove(); }
function setStatus(kind){
  let el = document.getElementById('ftStatus');
  if(!el){ el = document.createElement('div'); el.id = 'ftStatus'; document.body.appendChild(el); }
  // sits in the sidebar under "← My recipe books", so it never covers a button; floats only if there is no sidebar
  const back = document.getElementById('ftBack');
  if(back && el.previousElementSibling !== back){ back.parentNode.insertBefore(el, back.nextSibling); }
  const side = !!back;
  el.classList.toggle('side', side);
  el.classList.toggle('err', kind === 'error');
  el.style.opacity = '1';
  el.innerHTML = (kind === 'saving' || kind === 'pending' ? 'Saving…' : kind === 'error' ? 'Not saved yet. Trying again…' : 'All changes saved ✓') +
    (side ? '' : ' <span style="opacity:.5">·</span> <a href="/recipes#book/' + encodeURIComponent(BOOK_ID) + '" style="color:inherit">My recipe books</a>');
  if(kind === 'saved'){ clearTimeout(el._t); el._t = setTimeout(() => { el.style.opacity = '.75'; }, 2500); }
}
const PAY_URL = 'https://tableau-payfast-initiate.mash-stander.workers.dev';
const PRICE = 'R399';
let leaving = false;                       // true while we hand her over to PayFast (no "leave site?" prompt)
function showBuy(){
  if(document.getElementById('ftBuy')) return;
  const d = document.createElement('div'); d.id = 'ftBuy';
  d.innerHTML = '<div class="bx"><h3>Unlock your print-ready book</h3>' +
    '<p>Pay <b style="color:#343834">' + PRICE + ' once-off</b> for this book. The watermark goes away and you can download the PDF and cover for your printer. ' +
    'You can keep editing and download it again any time.</p>' +
    '<p style="font-size:13px">You pay safely on PayFast (card, Instant EFT and more) and come straight back here.</p>' +
    '<div class="row"><button type="button" class="go">Pay ' + PRICE + ' with PayFast</button><button type="button" class="no">Not now</button></div>' +
    '<p class="msg" style="margin:12px 0 0;font-size:13px;color:#c9574c"></p>' +
    '<p style="margin:14px 0 0;font-size:13px"><a href="#" class="havecode" style="color:#6e8a70">Have a code?</a></p>' +
    '<div class="code" hidden><input type="text" placeholder="FT-XXXX-XXXX" autocomplete="off" autocapitalize="characters" aria-label="Code">' +
    '<button type="button" class="use">Use code</button></div></div>';
  document.body.appendChild(d);
  const close = () => { if(!d.dataset.busy) d.remove(); };
  d.querySelector('.no').addEventListener('click', close);
  d.addEventListener('click', e => { if(e.target === d) close(); });
  d.querySelector('.go').addEventListener('click', () => pay(d));
  d.querySelector('.havecode').addEventListener('click', e => {
    e.preventDefault(); e.target.parentNode.hidden = true;
    const box = d.querySelector('.code'); box.hidden = false; box.querySelector('input').focus();
  });
  d.querySelector('.use').addEventListener('click', () => useCode(d));
  d.querySelector('.code input').addEventListener('keydown', e => { if(e.key === 'Enter') useCode(d); });
}
async function useCode(d){
  const inp = d.querySelector('.code input'), btn = d.querySelector('.use'), msg = d.querySelector('.msg');
  const code = inp.value.trim();
  if(!code){ inp.focus(); return; }
  btn.disabled = true; btn.textContent = 'Checking…'; msg.textContent = '';
  let verdict = 'error';
  try{
    const { data, error } = await sb.rpc('redeem_book_code', { p_book: book.id, p_code: code });
    if(!error) verdict = data;
  }catch(e){}
  btn.disabled = false; btn.textContent = 'Use code';
  if(verdict === 'ok' || verdict === 'paid'){
    book.paid = true; d.remove();
    if(typeof window.ftSetPaid === 'function') window.ftSetPaid(true); else window.FT_HOST.paid = true;
    toast('Your book is unlocked ✓ The watermark is gone. Go to <b>Export</b> to download it.', 10000);
    return;
  }
  msg.innerHTML = verdict === 'bad' ? 'That code doesn\'t work. Check it, or it may already have been used.'
    : verdict === 'signin' ? 'Please sign in again on <a href="/recipes" style="color:inherit">your recipe books</a> first.'
    : 'We couldn\'t check the code just now. Please try again.';
}
async function pay(d){
  const go = d.querySelector('.go'), msg = d.querySelector('.msg');
  d.dataset.busy = '1'; go.disabled = true; go.textContent = 'One moment…'; msg.textContent = '';
  try{
    if(changedSinceSave() || saveTimer){ clearTimeout(saveTimer); saveTimer = null; await save(); }
    const { data: sess } = await sb.auth.getSession();
    const user = sess && sess.session && sess.session.user;
    if(!user || !user.email) throw new Error('signin');
    const res = await fetch(PAY_URL, { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ tier: 10, email: user.email, firstName: '', userId: user.id, bookId: book.id }) });
    if(!res.ok) throw new Error('initiate ' + res.status);
    const { url, params } = await res.json();
    const f = document.createElement('form'); f.method = 'POST'; f.action = url; f.style.display = 'none';
    Object.keys(params).forEach(k => { const i = document.createElement('input'); i.type = 'hidden'; i.name = k; i.value = params[k]; f.appendChild(i); });
    document.body.appendChild(f);
    leaving = true; f.submit();
  }catch(err){
    delete d.dataset.busy; go.disabled = false; go.textContent = 'Pay ' + PRICE + ' with PayFast';
    msg.innerHTML = err.message === 'signin'
      ? 'Please sign in again on <a href="/recipes" style="color:inherit">your recipe books</a> first.'
      : 'We couldn\'t open PayFast just now. Please try again, or email <a href="mailto:hello@tableauevents.co.za" style="color:inherit">hello@tableauevents.co.za</a>.';
  }
}
/* back from PayFast: ?payment=success or ?payment=cancelled */
function toast(html, ms){
  let t = document.getElementById('ftToast');
  if(!t){ t = document.createElement('div'); t.id = 'ftToast'; document.body.appendChild(t); }
  t.innerHTML = html; t.style.opacity = '1';
  clearTimeout(t._t); if(ms) t._t = setTimeout(() => { t.style.opacity = '0'; }, ms);
}
async function afterPayFast(){
  const q = new URLSearchParams(location.search), result = q.get('payment');
  if(!result) return;
  q.delete('payment');
  history.replaceState(null, '', location.pathname + '?' + q.toString() + location.hash);
  if(result === 'cancelled'){ if(!book.paid) toast('Payment cancelled. Nothing was charged, and your book is just as you left it.', 6000); return; }
  if(book.paid){ toast('Your book is unlocked ✓ Go to <b>Export</b> to download it.', 8000); return; }
  toast('Thank you! Unlocking your book…');
  for(let i = 0; i < 30; i++){            // PayFast usually confirms within a few seconds; wait up to 90
    await new Promise(r => setTimeout(r, 3000));
    const { data } = await sb.from('recipe_books').select('paid').eq('id', book.id).maybeSingle();
    if(data && data.paid){
      book.paid = true;
      if(typeof window.ftSetPaid === 'function') window.ftSetPaid(true); else window.FT_HOST.paid = true;
      toast('Your book is unlocked ✓ The watermark is gone. Go to <b>Export</b> to download it.', 10000);
      return;
    }
  }
  toast('PayFast is still confirming your payment. Refresh this page in a minute or two. ' +
    'If the watermark is still there after that, email <a href="mailto:hello@tableauevents.co.za" style="color:inherit">hello@tableauevents.co.za</a>.');
}

/* ---------- photos ---------- */
async function signOne(path){
  const { data } = await sb.storage.from(BUCKET).createSignedUrl(path, SIGN_SECONDS);
  if(data && data.signedUrl){ pathOf.set(data.signedUrl, path); return data.signedUrl; }
  return null;
}
async function signMany(paths){
  const out = {}, uniq = [...new Set(paths.filter(Boolean))];
  for(let i = 0; i < uniq.length; i += 100){
    const { data } = await sb.storage.from(BUCKET).createSignedUrls(uniq.slice(i, i + 100), SIGN_SECONDS);
    (data || []).forEach(s => { if(s.signedUrl){ out[s.path] = s.signedUrl; pathOf.set(s.signedUrl, s.path); } });
  }
  return out;
}
/* design JSON: images are stored as "sb:<path>"; in the builder they are signed URLs */
function walk(v, fn){
  if(typeof v === 'string') return fn(v);
  if(Array.isArray(v)) return v.map(x => walk(x, fn));
  if(v && typeof v === 'object'){ const o = {}; Object.keys(v).forEach(k => o[k] = walk(v[k], fn)); return o; }
  return v;
}
function collectRefs(v, acc){
  if(typeof v === 'string'){ if(v.startsWith('sb:')) acc.push(v.slice(3)); }
  else if(Array.isArray(v)) v.forEach(x => collectRefs(x, acc));
  else if(v && typeof v === 'object') Object.keys(v).forEach(k => collectRefs(v[k], acc));
  return acc;
}
const toRef = s => pathOf.has(s) ? 'sb:' + pathOf.get(s) : s;
const toPath = s => (s && pathOf.has(s)) ? pathOf.get(s) : null;

/* ---------- categories: the database keeps the English label as the key ---------- */
let catToLabel = {}, labelToCat = {};
// the language the book itself is printed in: 'af' or 'en' (two-language books: the organiser's choice, book_lang)
const bookLang = () => book.lang === 'af' ? 'af' : (book.lang === 'both' && book.book_lang === 'af') ? 'af' : 'en';
function setupCategories(){
  const af = bookLang() === 'af';
  catToLabel = {}; labelToCat = {};
  (book.categories || []).forEach(c => {
    const label = af ? (c.af || c.en) : c.en;
    catToLabel[c.en] = label; labelToCat[label] = c.en;
  });
  // also recognise a chapter by its other-language name, in any capitals
  (book.categories || []).forEach(c => [c.en, c.af].forEach(n => { if(n && !labelToCat[String(n).trim().toLowerCase()]) labelToCat[String(n).trim().toLowerCase()] = c.en; }));
}
const label = key => catToLabel[key] || key || '';
const keyOf = lab => labelToCat[lab] || labelToCat[String(lab || '').trim().toLowerCase()] || lab || '';
// Chapters renamed or added in the designer must also change in the book itself, or the guest
// form's "recipes so far" list (and the dashboard) lose track of those recipes.
async function syncChapterNames(b){
  const known = new Set((book.categories || []).map(c => c.en));
  const unknown = {};
  b.recipes.forEach(r => { const L = String(r.category || '').trim(); if(L && !known.has(keyOf(L))) (unknown[L] = unknown[L] || []).push(r); });
  const labels = Object.keys(unknown); if(!labels.length) return;
  const L = bookLang(); let cats = (book.categories || []).map(c => Object.assign({}, c));
  labels.forEach(lab => {
    const oldKeys = new Set(unknown[lab].map(r => lastDb[r.id] && lastDb[r.id].category).filter(Boolean));
    const k = oldKeys.size === 1 ? [...oldKeys][0] : null;
    const stillUsed = k && b.recipes.some(r => keyOf(r.category) === k && unknown[lab].indexOf(r) === -1);
    const entry = k && !stillUsed ? cats.find(c => c.en === k) : null;
    if(entry){ entry[L] = lab; if(L === 'en' && !entry.af) entry.af = lab; }     // a rename: same chapter, new name
    else cats.push({ en: lab, af: lab });                                          // a chapter she added in the designer
  });
  const { error } = await sb.from('recipe_books').update({ categories: cats }).eq('id', book.id);
  if(error){ console.warn('[Family Table] chapter names not saved to the book', error); return; }
  book.categories = cats; setupCategories();
}
// recipe-bank sections that aren't one of the standard chapters: their Afrikaans names
const BANK_SECTION_AF = { 'Cocktails':'Skemerkelkies', 'Entrées & Savoury':'Voorgeregte & Soutigheid', 'Breads & Soups':'Brode & Sop', 'Salads':'Slaaie',
  'Main Courses: Chicken':'Hoofgeregte: Hoender', 'Main Courses: Red Meat':'Hoofgeregte: Rooivleis', 'Main Courses: Pork':'Hoofgeregte: Vark',
  'Main Courses: Seafood':'Hoofgeregte: Seekos', 'Pasta':'Pasta', 'Side Dishes':'Bygeregte', 'Desserts & Baked Goods':'Nageregte & Gebak', 'Miscellaneous':'Allerlei' };
const secName = k => (book.categories || []).some(c => c.en === k) ? label(k) : (bookLang() === 'af' ? (BANK_SECTION_AF[k] || k) : k);
// a bank recipe from a section the book doesn't have yet: add that chapter to the book (and the guest form).
// If she already made a chapter with that name (English or Afrikaans) in the designer, that one is used.
async function ensureBankSection(en){
  if((book.categories || []).some(c => c.en === en)) return en;
  const af = BANK_SECTION_AF[en] || en;
  const st = window.ftGetBook().settings || {};
  const mine = (st.categories || []).find(c => [en, af].some(n => String(c).trim().toLowerCase() === n.toLowerCase()));
  const entry = { en, af };
  if(mine && bookLang() === 'af') entry.af = mine;          // Afrikaans book: keep her own chapter name
  book.categories = (book.categories || []).concat([entry]);
  setupCategories();
  const lab = label(en);
  if(mine && mine !== lab){                                  // English book with e.g. "cocktails": use the standard name for that chapter
    const b = window.ftGetBook();
    st.categories = st.categories.map(c => c === mine ? lab : c);
    b.recipes.forEach(r => { if(r.category === mine) r.category = lab; });
    ['categoryImages','categoryImagePositions','categoryImageColors','categoryImageAvgColors'].forEach(k => { const o = st[k]; if(o && o[mine] !== undefined){ o[lab] = o[mine]; delete o[mine]; } });
  }
  if(Array.isArray(st.categories) && st.categories.indexOf(lab) === -1) st.categories.push(lab);
  const { error } = await sb.from('recipe_books').update({ categories: book.categories }).eq('id', book.id);
  if(error) console.warn('[Family Table] new chapter not saved to the book', error);
  return en;
}


/* ---------- the organiser switched the book's language after she started designing ---------- */
const DEFAULT_LABELS = {
  en: {labelContents:'Contents', labelIngredients:'Ingredients', labelMethod:'Method', labelServes:'Serves', labelWithLove:'with love', labelContinues:'continues', subtitle:'RECIPES WITH LOVE'},
  af: {labelContents:'Inhoud', labelIngredients:'Bestanddele', labelMethod:'Metode', labelServes:'Genoeg vir', labelWithLove:'met liefde', labelContinues:'vervolg', subtitle:'RESEPTE MET LIEFDE'}
};
function switchLanguage(settings, from, to){
  const map = {};
  (book.categories || []).forEach(c => {
    const a = from === 'af' ? (c.af || c.en) : c.en, b = to === 'af' ? (c.af || c.en) : c.en;
    if(a && b) map[a] = b;
  });
  const rename = x => map[x] || x;
  // if she already has a chapter under the new name, the two merge (the one higher up keeps its place and photo)
  if(Array.isArray(settings.categories)) settings.categories = settings.categories.map(rename).filter((c, i, a) => a.indexOf(c) === i);
  ['categoryImages','categoryImagePositions','categoryDivider','categoryImageColors','categoryImageAvgColors'].forEach(k => {
    const o = settings[k];
    if(o && typeof o === 'object' && !Array.isArray(o)){
      const n = {};
      Object.keys(o).forEach(key => { if(map[key] === undefined || o[map[key]] === undefined) n[key] = o[key]; });   // names that stay, or whose new name has nothing yet
      Object.keys(n).forEach(key => { const r = rename(key); if(r !== key){ if(n[r] === undefined) n[r] = n[key]; delete n[key]; } });
      settings[k] = n;
    }
  });
  // only swap words she never changed herself
  Object.keys(DEFAULT_LABELS[from]).forEach(k => { if(settings[k] === DEFAULT_LABELS[from][k]) settings[k] = DEFAULT_LABELS[to][k]; });
  return settings;
}

const NO_PHOTO_LAYOUTS = ['H1','H2','F6','no-photo','two-on-page','full-plain','half-plain','half-split','half-left','half-right',
  'half-left-square','half-right-square','half-top-landscape','half-top-split','half-square-split'];

/* ---------- load ---------- */
async function load(){
  css();
  cover('<b>Opening your book…</b>');
  if(!BOOK_ID){ cover('<b>Which book?</b><span>Open the designer from <a href="/recipes">your recipe books</a>.</span>'); return; }
  const { data: sess } = await sb.auth.getSession();
  if(!sess.session){ location.replace('/recipes#book/' + encodeURIComponent(BOOK_ID)); return; }

  const { data: b, error } = await sb.from('recipe_books').select('*').eq('id', BOOK_ID).is('deleted_at', null).maybeSingle();
  if(error || !b){ cover('<b>We couldn\'t open this book.</b><span>It may belong to another account. Go back to <a href="/recipes">your recipe books</a>.</span>'); return; }
  book = b; setupCategories();
  document.title = 'Family Table · ' + (book.honoree || 'Recipe book');

  const { data: rows } = await sb.from('recipes')
    .select('id,status,name,category,contributor,ingredients,method,message,serves,lang,dish_photo,guest_photo,original,created_at')
    .eq('book_id', book.id).neq('status', 'hidden').order('created_at', {ascending:true});
  const recipes = rows || [];

  const design = book.design || null;
  const signed = await signMany([].concat(...recipes.map(r => [r.dish_photo, r.guest_photo]), design ? collectRefs(design, []) : []));
  const fromRef = s => (typeof s === 'string' && s.startsWith('sb:')) ? (signed[s.slice(3)] || null) : s;
  const meta = (design && design.meta) || {};
  const order = (design && design.order) || [];
  recipes.sort((a, c) => {
    const ia = order.indexOf(a.id), ic = order.indexOf(c.id);
    if(ia === -1 && ic === -1) return 0;
    if(ia === -1) return 1; if(ic === -1) return -1;
    return ia - ic;
  });

  lastDb = {};
  const list = recipes.map(r => {
    lastDb[r.id] = { name:r.name, category:r.category, contributor:r.contributor, ingredients:r.ingredients, method:r.method,
      message:r.message, serves:r.serves, dish_photo:r.dish_photo, guest_photo:r.guest_photo, original:r.original, lang:r.lang };
    const m = meta[r.id] ? walk(meta[r.id], fromRef) : {};
    // a recipe that has a dish photo must not stay on a layout that hides it (older versions fixed
    // 'no photo' layouts before the photo arrived). Checked once per recipe; after that her own choice stands.
    if(r.dish_photo && !m.ftPhotoChecked){
      if(NO_PHOTO_LAYOUTS.indexOf(m.layout) !== -1) m.layout = null;   // back to Auto, which picks a photo layout
      m.ftPhotoChecked = true;
    }
    // two-language books: a recipe a guest wrote in the other language gets that language's words
    // (only empty fields, or words we filled in automatically before; she can still change them)
    if(book.lang === 'both'){
      const RL = r.lang === 'af' ? 'af' : 'en', BL = bookLang(), K = ['labelIngredients','labelMethod','labelServes','labelWithLove','labelContinues'];
      const auto = m.autoWords ? DEFAULT_LABELS[m.autoWords] : null;
      if(auto) K.forEach(k => { if(m[k] === auto[k]) m[k] = ''; });     // clear our own earlier words
      if(RL !== BL){ K.forEach(k => { if(!m[k]) m[k] = DEFAULT_LABELS[RL][k]; }); m.autoWords = RL; }
      else delete m.autoWords;
    }
    return Object.assign({}, m, {
      id: r.id, name: r.name, category: label(r.category), contributor: r.contributor,
      ingredients: lines(r.ingredients), method: lines(r.method), message: r.message || '', serves: r.serves || '',
      recipeImage: r.dish_photo ? (signed[r.dish_photo] || (keep(r.id, 'dish_photo', r.dish_photo), null)) : null,
      guestImage: r.guest_photo ? (signed[r.guest_photo] || (keep(r.id, 'guest_photo', r.guest_photo), null)) : null,
      layout: m.layout || null,
      labelIngredients: m.labelIngredients || '', labelMethod: m.labelMethod || '', labelServes: m.labelServes || '', labelWithLove: m.labelWithLove || ''
    });
  });

  let settings = design && design.settings ? walk(design.settings, fromRef) : null;
  const newLang = bookLang(), oldLang = (design && design.lang) || newLang;
  if(settings && oldLang !== newLang) settings = switchLanguage(settings, oldLang, newLang);
  // covers 2-5 no longer have a photo-transparency slider, but a value saved earlier still faded the photo
  if(settings) ['cover2','cover3','cover4','cover5'].forEach(k => { if(settings[k] && settings[k].imageOpacity != null && settings[k].imageOpacity < 100) settings[k].imageOpacity = 100; });
  // her own category order from the designer wins; categories added on the dashboard later go at the end
  const bookCats = (book.categories || []).map(c => label(c.en));
  let categories = settings && Array.isArray(settings.categories) && settings.categories.length
    ? settings.categories.slice().concat(bookCats.filter(c => settings.categories.indexOf(c) === -1))
    : bookCats;
  // one chapter per name: names that differ only in capitals, spaces or "&"/"en" spacing count as the same chapter.
  // The first one (her order) wins; recipes and photos of a double move to it.
  const normCat = x => String(x || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').replace(/\s*&\s*/g, ' & ').trim().toLowerCase();
  const firstOf = {};
  categories = categories.filter(c => { const k = normCat(c); if(firstOf[k] !== undefined) return false; firstOf[k] = c; return true; });
  list.forEach(r => { const k = normCat(r.category); if(firstOf[k] !== undefined) r.category = firstOf[k]; });
  if(settings){
    settings.categories = categories.slice();
    ['categoryImages','categoryImagePositions','categoryDivider','categoryImageColors','categoryImageAvgColors'].forEach(key => {
      const o = settings[key]; if(!o || typeof o !== 'object' || Array.isArray(o)) return;
      Object.keys(o).forEach(n => { const f = firstOf[normCat(n)]; if(f !== undefined && f !== n){ if(o[f] === undefined) o[f] = o[n]; delete o[n]; } });
    });
  }
  const data = {
    settings,
    pageInserts: design && design.pageInserts ? walk(design.pageInserts, fromRef) : null,
    halfPageCollages: design && design.halfPageCollages ? walk(design.halfPageCollages, fromRef) : [],
    recipes: list, categories, honoree: book.honoree || ''
  };
  // a category a guest chose that isn't in the book's list (e.g. renamed later) still gets a section
  list.forEach(r => { if(r.category && categories.indexOf(r.category) === -1) categories.push(r.category); });

  window.FT_HOST.paid = !!book.paid;
  window.ftLoadBook(data);
  if(!design && bookLang() === 'af' && typeof window.ftGetBook === 'function'){
    const s = window.ftGetBook().settings;
    Object.assign(s, DEFAULT_LABELS.af);
    if(typeof render === 'function') render();
  }
  // the "(continues)" word on a continued recipe page (new in v32): in the book's own language unless she changed it
  if(typeof window.ftGetBook === 'function'){
    const s = window.ftGetBook().settings, L = bookLang(), O = L === 'af' ? 'en' : 'af';
    if(s && (!s.labelContinues || s.labelContinues === DEFAULT_LABELS[O].labelContinues)){ s.labelContinues = DEFAULT_LABELS[L].labelContinues; if(typeof render === 'function') render(); }
  }
  lastDesignJson = design ? JSON.stringify(design) : '';
  ready = true;
  addBackLink();
  watchBankButton();
  watchBookLang();
  watchCatFolding();
  uncover();
  if(!design) save();                       // store the starting design straight away
  afterPayFast();
  setInterval(() => { if(!saving && changedSinceSave()) save(); }, POLL_MS);   // also catches undo/redo
  document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'hidden' && changedSinceSave()) save(); });
  window.addEventListener('beforeunload', e => { if(leaving) return; if(saving || saveTimer || changedSinceSave()){ save(); e.preventDefault(); e.returnValue = ''; } });
}
function keep(id, key, path){ (unsigned[id] = unsigned[id] || {})[key] = path; }
function addBackLink(){
  const side = document.querySelector('.sidebar');
  if(!side || document.getElementById('ftBack')) return;
  const a = document.createElement('a');
  a.id = 'ftBack'; a.href = '/recipes#book/' + encodeURIComponent(BOOK_ID);
  a.innerHTML = '← My recipe books<span>' + String(book.honoree || '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])) + '</span>';
  side.insertBefore(a, side.firstChild);
}
function lines(t){ return String(t || '').split('\n').map(s => s.trim()).filter(Boolean); }

/* ---------- save ---------- */
function buildDesign(b){
  const meta = {};
  b.recipes.forEach(r => {
    const m = {};
    Object.keys(r).forEach(k => { if(k !== 'id' && TEXT.indexOf(k) === -1 && IMG.indexOf(k) === -1 && k.charAt(0) !== '_') m[k] = r[k]; });
    meta[r.id] = walk(m, toRef);
  });
  return { v:1, lang: bookLang(), settings: walk(b.settings, toRef), pageInserts: walk(b.pageInserts || [], toRef), halfPageCollages: walk(b.halfPageCollages || [], toRef), order: b.recipes.map(r => r.id), meta };
}
function rowFrom(r){
  const u = unsigned[r.id] || {};
  return {
    name: String(r.name || '').trim(), category: keyOf(r.category), contributor: String(r.contributor || '').trim(),
    ingredients: (r.ingredients || []).join('\n'), method: (r.method || []).join('\n'),
    message: String(r.message || ''), serves: String(r.serves || '').replace(/^\s*(serves|genoeg vir)\s*/i, ''),
    dish_photo: r.recipeImage ? toPath(r.recipeImage) : (u.dish_photo || null),
    guest_photo: r.guestImage ? toPath(r.guestImage) : (u.guest_photo || null)
  };
}
function changedSinceSave(){
  if(!ready || typeof window.ftGetBook !== 'function') return false;
  const b = window.ftGetBook();
  if(JSON.stringify(buildDesign(b)) !== lastDesignJson) return true;
  const ids = new Set();
  for(const r of b.recipes){
    ids.add(r.id);
    const was = lastDb[r.id];
    if(!was) return true;
    const now = rowFrom(r);
    if(Object.keys(now).some(k => (now[k] || '') !== (was[k] || ''))) return true;
  }
  return Object.keys(lastDb).some(id => !ids.has(id));
}
async function save(){
  clearTimeout(saveTimer); saveTimer = null;
  if(!ready) return;
  if(saving){ again = true; return; }
  saving = true; setStatus('saving');
  try{
    const b = window.ftGetBook();
    await syncChapterNames(b);
    const seen = new Set();
    for(const r of b.recipes){
      seen.add(r.id);
      const now = rowFrom(r), was = lastDb[r.id];
      if(r.recipeImage && !now.dish_photo && String(r.recipeImage).startsWith('data:')) now.dish_photo = toPath(await window.FT_HOST.uploadImage(r.recipeImage, 'recipe'));
      if(r.guestImage && !now.guest_photo && String(r.guestImage).startsWith('data:')) now.guest_photo = toPath(await window.FT_HOST.uploadImage(r.guestImage, 'guest'));
      if(!was){
        const row = Object.assign({ id: r.id, book_id: book.id, status: 'in', lang: newRecipeLang[r.id] || bookLang(), edited: false }, now);
        const { error } = await sb.from('recipes').insert(row);
        if(error) throw error;
        lastDb[r.id] = Object.assign({ original: null, lang: row.lang }, now);
        continue;
      }
      const diff = {};
      Object.keys(now).forEach(k => { if((now[k] || '') !== (was[k] || '')) diff[k] = now[k]; });
      if(!Object.keys(diff).length) continue;
      const textChanged = TEXT.some(k => k in diff);
      if(textChanged){
        diff.edited = true;
        if(!was.original) diff.original = { name:was.name, contributor:was.contributor, category:was.category, serves:was.serves, ingredients:was.ingredients, method:was.method, message:was.message };
      }
      const { error } = await sb.from('recipes').update(diff).eq('id', r.id);
      if(error) throw error;
      Object.assign(was, now); if(diff.original) was.original = diff.original;
    }
    for(const id of Object.keys(lastDb)){
      if(seen.has(id)) continue;
      const { error } = await sb.from('recipes').update({ status: 'hidden' }).eq('id', id);   // removed from the book, never deleted
      if(error) throw error;
      delete lastDb[id];
    }
    const design = buildDesign(b), json = JSON.stringify(design);
    if(json !== lastDesignJson){
      const { error } = await sb.from('recipe_books').update({ design, updated_at: new Date().toISOString() }).eq('id', book.id);
      if(error) throw error;
      lastDesignJson = json;
    }
    failCount = 0; setStatus('saved');
  }catch(err){
    failCount++; setStatus('error');
    clearTimeout(saveTimer); saveTimer = setTimeout(save, Math.min(30000, 3000 * failCount));
  }
  saving = false;
  if(again){ again = false; save(); }
}

/* the bridge runs before the builder's script; start once the whole page (and the builder) is there */
if(document.readyState === 'complete') load(); else window.addEventListener('load', load);
})();
