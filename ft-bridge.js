/* Family Table · bridge between the book designer (family-table.html) and Tableau's database.
   Loaded before the builder's own script. It:
   - checks she is signed in and owns the book (?book=<id>)
   - loads the book's recipes, photos and saved design, and hands them to the builder (ftLoadBook)
   - autosaves: recipe text goes back to the `recipes` table (one source of truth with the dashboard),
     layout / order / design go to `recipe_books.design`, photos go to the private recipe-photos bucket
   - removes the watermark once the book is paid for (ftSetPaid)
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

/* ---------- small UI: loading cover + save status ---------- */
function css(){
  const st = document.createElement('style');
  st.textContent =
    '#ftCover{position:fixed;inset:0;background:#fffdfa;z-index:99999;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:14px;font:500 15px "Plus Jakarta Sans",system-ui,sans-serif;color:#7a7068;text-align:center;padding:20px}' +
    '#ftCover b{color:#343834;font-size:18px}#ftCover a{color:#6e8a70}' +
    '#ftStatus{position:fixed;right:16px;bottom:16px;z-index:9000;font:600 12.5px "Plus Jakarta Sans",system-ui,sans-serif;padding:7px 14px;border-radius:999px;background:#f2efea;color:#6e8a70;border:1px solid #ddd9cc;box-shadow:0 6px 18px rgba(52,56,52,.08);transition:opacity .3s}' +
    '#ftStatus.err{background:rgba(224,80,80,.08);color:#c9574c;border-color:#f0c4bf}' +
    '#ftBuy{position:fixed;inset:0;background:rgba(52,56,52,.35);z-index:99998;display:flex;align-items:center;justify-content:center;padding:16px}' +
    '#ftBuy .bx{background:#fffdfa;border-radius:14px;max-width:440px;padding:26px;font:500 15px/1.55 "Plus Jakarta Sans",system-ui,sans-serif;color:#343834;box-shadow:0 18px 50px rgba(52,56,52,.18)}' +
    '#ftBuy h3{margin:0 0 10px;font-size:20px}#ftBuy p{margin:0 0 16px;color:#7a7068}' +
    '#ftBuy button{font:inherit;font-weight:600;border-radius:999px;padding:10px 20px;cursor:pointer;border:1px solid #ddd9cc;background:transparent;color:#343834}';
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
  el.classList.toggle('err', kind === 'error');
  el.style.opacity = '1';
  el.innerHTML = (kind === 'saving' || kind === 'pending' ? 'Saving…' : kind === 'error' ? 'Not saved yet. Trying again…' : 'All changes saved ✓') +
    ' <span style="opacity:.5">·</span> <a href="/recipes#book/' + encodeURIComponent(BOOK_ID) + '" style="color:inherit">My recipe books</a>';
  if(kind === 'saved'){ clearTimeout(el._t); el._t = setTimeout(() => { el.style.opacity = '.75'; }, 2500); }
}
function showBuy(){
  if(document.getElementById('ftBuy')) return;
  const d = document.createElement('div'); d.id = 'ftBuy';
  d.innerHTML = '<div class="bx"><h3>Almost there</h3><p>Payment for Family Table books opens very soon. Your book is saved, so nothing is lost. ' +
    'If your event is close, email <a href="mailto:hello@tableauevents.co.za?subject=Family%20Table%20book">hello@tableauevents.co.za</a> and we\'ll unlock it for you.</p>' +
    '<button type="button">Back to my book</button></div>';
  document.body.appendChild(d);
  const close = () => d.remove();
  d.querySelector('button').addEventListener('click', close);
  d.addEventListener('click', e => { if(e.target === d) close(); });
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
function setupCategories(){
  const af = book.lang === 'af';
  catToLabel = {}; labelToCat = {};
  (book.categories || []).forEach(c => {
    const label = af ? (c.af || c.en) : c.en;
    catToLabel[c.en] = label; labelToCat[label] = c.en;
  });
}
const label = key => catToLabel[key] || key || '';
const keyOf = lab => labelToCat[lab] || lab || '';


/* ---------- the organiser switched the book's language after she started designing ---------- */
const DEFAULT_LABELS = {
  en: {labelContents:'Contents', labelIngredients:'Ingredients', labelMethod:'Method', labelServes:'Serves', labelWithLove:'with love', subtitle:'RECIPES WITH LOVE'},
  af: {labelContents:'Inhoud', labelIngredients:'Bestanddele', labelMethod:'Metode', labelServes:'Genoeg vir', labelWithLove:'met liefde', subtitle:'RESEPTE MET LIEFDE'}
};
function switchLanguage(settings, from, to){
  const map = {};
  (book.categories || []).forEach(c => {
    const a = from === 'af' ? (c.af || c.en) : c.en, b = to === 'af' ? (c.af || c.en) : c.en;
    if(a && b) map[a] = b;
  });
  const rename = x => map[x] || x;
  if(Array.isArray(settings.categories)) settings.categories = settings.categories.map(rename);
  ['categoryImages','categoryImagePositions','categoryDivider'].forEach(k => {
    const o = settings[k];
    if(o && typeof o === 'object' && !Array.isArray(o)){ const n = {}; Object.keys(o).forEach(key => n[rename(key)] = o[key]); settings[k] = n; }
  });
  // only swap words she never changed herself
  Object.keys(DEFAULT_LABELS[from]).forEach(k => { if(settings[k] === DEFAULT_LABELS[from][k]) settings[k] = DEFAULT_LABELS[to][k]; });
  return settings;
}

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
    return Object.assign({}, m, {
      id: r.id, name: r.name, category: label(r.category), contributor: r.contributor,
      ingredients: lines(r.ingredients), method: lines(r.method), message: r.message || '', serves: r.serves || '',
      recipeImage: r.dish_photo ? (signed[r.dish_photo] || (keep(r.id, 'dish_photo', r.dish_photo), null)) : null,
      guestImage: r.guest_photo ? (signed[r.guest_photo] || (keep(r.id, 'guest_photo', r.guest_photo), null)) : null,
      layout: m.layout || null,
      labelIngredients: m.labelIngredients || '', labelMethod: m.labelMethod || '', labelServes: m.labelServes || ''
    });
  });

  let settings = design && design.settings ? walk(design.settings, fromRef) : null;
  const newLang = book.lang === 'af' ? 'af' : 'en', oldLang = (design && design.lang) || newLang;
  if(settings && oldLang !== newLang) settings = switchLanguage(settings, oldLang, newLang);
  // her own category order from the designer wins; categories added on the dashboard later go at the end
  const bookCats = (book.categories || []).map(c => label(c.en));
  const categories = settings && Array.isArray(settings.categories) && settings.categories.length
    ? settings.categories.slice().concat(bookCats.filter(c => settings.categories.indexOf(c) === -1))
    : bookCats;
  const data = {
    settings,
    pageInserts: design && design.pageInserts ? walk(design.pageInserts, fromRef) : null,
    recipes: list, categories, honoree: book.honoree || ''
  };
  // a category a guest chose that isn't in the book's list (e.g. renamed later) still gets a section
  list.forEach(r => { if(r.category && categories.indexOf(r.category) === -1) categories.push(r.category); });

  window.FT_HOST.paid = !!book.paid;
  window.ftLoadBook(data);
  if(!design && book.lang === 'af' && typeof window.ftGetBook === 'function'){
    const s = window.ftGetBook().settings;
    Object.assign(s, DEFAULT_LABELS.af);
    if(typeof render === 'function') render();
  }
  lastDesignJson = design ? JSON.stringify(design) : '';
  ready = true;
  uncover();
  if(!design) save();                       // store the starting design straight away
  setInterval(() => { if(!saving && changedSinceSave()) save(); }, POLL_MS);   // also catches undo/redo
  document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'hidden' && changedSinceSave()) save(); });
  window.addEventListener('beforeunload', e => { if(saving || saveTimer || changedSinceSave()){ save(); e.preventDefault(); e.returnValue = ''; } });
}
function keep(id, key, path){ (unsigned[id] = unsigned[id] || {})[key] = path; }
function lines(t){ return String(t || '').split('\n').map(s => s.trim()).filter(Boolean); }

/* ---------- save ---------- */
function buildDesign(b){
  const meta = {};
  b.recipes.forEach(r => {
    const m = {};
    Object.keys(r).forEach(k => { if(k !== 'id' && TEXT.indexOf(k) === -1 && IMG.indexOf(k) === -1 && k.charAt(0) !== '_') m[k] = r[k]; });
    meta[r.id] = walk(m, toRef);
  });
  return { v:1, lang: book.lang === 'af' ? 'af' : 'en', settings: walk(b.settings, toRef), pageInserts: walk(b.pageInserts || [], toRef), order: b.recipes.map(r => r.id), meta };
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
    const seen = new Set();
    for(const r of b.recipes){
      seen.add(r.id);
      const now = rowFrom(r), was = lastDb[r.id];
      if(r.recipeImage && !now.dish_photo && String(r.recipeImage).startsWith('data:')) now.dish_photo = toPath(await window.FT_HOST.uploadImage(r.recipeImage, 'recipe'));
      if(r.guestImage && !now.guest_photo && String(r.guestImage).startsWith('data:')) now.guest_photo = toPath(await window.FT_HOST.uploadImage(r.guestImage, 'guest'));
      if(!was){
        const row = Object.assign({ id: r.id, book_id: book.id, status: 'in', lang: book.lang === 'af' ? 'af' : 'en', edited: false }, now);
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
