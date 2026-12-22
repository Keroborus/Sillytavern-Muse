// Muse 1.0.0: a writing assistant for SillyTavern. A chat with a model of your choice (a Connection Profile), outside
// the roleplay: brainstorm, build a persona or a character, write or rework a section, edit. Whatever it writes can be
// saved as a new persona, into a persona, as a new character, into a character's fields, or as lorebook entries; with
// Dossier installed also as sections (into a persona's editor, the Sections library, or back into the section it is
// working on).
//
// Nothing here touches the open chat. Conversations are kept in user/files/muse.json (several, by title). The chosen
// profile and its model are used only for these requests (ConnectionManagerRequestService); SillyTavern's own
// connection stays as it is.
//
// For other extensions: window.Muse = { open({ attach }), close(), isOpen() }. attach is one of
//   { kind: 'persona', av, draft?: () => ({ description, title }) }, { kind: 'character', chid },
//   { kind: 'lorebook', name }, or a section { kind: 'section', title, get: () => section, put?: section => bool }.

import { saveSettingsDebounced, getCharacters, characters, this_chid, default_user_avatar } from '../../../../script.js';
import { power_user } from '../../../power-user.js';
import { initPersona, getUserAvatars, user_avatar } from '../../../personas.js';
import { world_names, loadWorldInfo, saveWorldInfo, createWorldInfoEntry, createNewWorldInfo, updateWorldInfoList } from '../../../world-info.js';

const LOG = '[Muse]';
const ctx = () => SillyTavern.getContext();
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = (p = 'm') => `${p}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const toast = (msg, kind = 'success', title = 'Muse') => globalThis.toastr?.[kind]?.(msg, title, { timeOut: kind === 'error' ? 8000 : 3500 });
const dossier = () => window.CharacterWorkspace || null;
const secLib = () => dossier()?.sections || null;
const personaName = av => power_user.personas?.[av] ?? '';
const fieldsText = fields => (fields || []).filter(f => String(f.value ?? '').trim()).map(f => `${f.label}: ${String(f.value).trim()}`).join('\n');
const sectionText = s => (Array.isArray(s?.fields) ? fieldsText(s.fields) : String(s?.content ?? ''));
const composeText = (core, list) => [String(core || '').trim(), ...list.map(s => { const t = sectionText(s).trim(); return t ? `[${s.title || 'Section'}: ${t}]` : ''; })].filter(Boolean).join('\n\n');

const FILE = 'muse.json';
const icon = (n, extra = '') => `<i class="fa-solid ${n} ${extra}" aria-hidden="true"></i>`;
const S = { open: false, el: null, data: null, loaded: false, busy: false, abort: null, attach: [], thread: null };

const SYSTEM = `You are a writing assistant and brainstorming partner for interactive fiction and roleplay in SillyTavern. You help the user invent and refine characters (character cards), personas (the user's own characters), sections of character sheets, lorebook entries, settings and story ideas.
Be a real collaborator: offer concrete, specific ideas with some flair, build on what the user likes, and ask a few focused questions when the brief is thin (not a long questionnaire). Avoid generic filler and clichés unless asked for them.
When you draft a character sheet or a section, write it as short labelled lines ("Label: value") under clear headings, so it is easy to save. When you edit the user's text, keep their voice and say briefly what you changed.
Do not roleplay as the character or continue a story unless the user asks you to.`;

const STARTERS = [
    ['Brainstorm', 'fa-lightbulb', 'Let\'s brainstorm. I have a rough idea and want to explore it with you: '],
    ['Build a persona', 'fa-user-pen', 'Help me build a new persona (my own character) step by step. Ask me what you need, a few questions at a time, then draft it as sections.'],
    ['Build a character', 'fa-id-card', 'Help me build a new character card step by step: description, personality, scenario, first message and example dialogue. Ask me what you need first.'],
    ['Write a section', 'fa-list', 'Write a section for a character sheet about: '],
    ['Edit what\'s attached', 'fa-pen-nib', 'Read what I attached and suggest how to make it stronger: tighter wording, more specific details, anything missing or contradictory. Then offer a revised version.'],
];

/* ------------------------------------------------------------------ the file */

function blank() { return { threads: [], current: null, profile: '', maxTokens: 1600 }; }
async function load() {
    if (S.loaded) return;
    try {
        const r = await fetch(`/user/files/${FILE}`, { cache: 'no-store' });
        S.data = r.ok ? { ...blank(), ...(await r.json()) } : blank();
    } catch { S.data = blank(); }
    S.loaded = true;
}
let saveTimer = 0;
function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
        try {
            const json = JSON.stringify(S.data);
            const b64 = btoa(unescape(encodeURIComponent(json)));
            const r = await fetch('/api/files/upload', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ name: FILE, data: b64 }) });
            if (!r.ok) throw new Error(`upload ${r.status}`);
        } catch (e) { console.warn(LOG, 'assistant: could not save the conversations', e); }
    }, 600);
}
const thread = () => S.data?.threads.find(t => t.id === S.data.current) || null;
function newThread(title = 'New conversation') {
    const t = { id: uid('t'), title, created: Date.now(), updated: Date.now(), messages: [] };
    S.data.threads.unshift(t);
    S.data.current = t.id;
    save();
    return t;
}

/* ------------------------------------------------------------------ the model */

function profiles() {
    try { return ctx().ConnectionManagerRequestService.getSupportedProfiles(); } catch { return []; }
}
function profileId() {
    const all = profiles();
    if (all.some(p => p.id === S.data.profile)) return S.data.profile;
    const sel = ctx().extensionSettings?.connectionManager?.selectedProfile;
    return all.find(p => p.id === sel)?.id || all[0]?.id || '';
}
/** Send messages to the chosen profile. onText(textSoFar) while it streams. Returns the reply. */
async function ask(messages, { onText, maxTokens, signal } = {}) {
    const id = profileId();
    if (!id) throw new Error('No Connection Profile to use. Make one in SillyTavern\'s Connection Profiles (the plug icon), then pick it here.');
    const svc = ctx().ConnectionManagerRequestService;
    const max = maxTokens || Number(S.data.maxTokens) || 1600;
    if (onText) {
        try {
            const gen = await svc.sendRequest(id, messages, max, { stream: true, signal, extractData: true, includePreset: true, includeInstruct: true });
            if (typeof gen === 'function') {
                let text = '';
                for await (const chunk of gen()) { text = chunk?.text ?? text; onText(text); }
                return text;
            }
            return String(gen?.content ?? '');
        } catch (e) {
            if (signal?.aborted) throw e;
            console.warn(LOG, 'assistant: streaming failed, trying without', e);
        }
    }
    const res = await svc.sendRequest(id, messages, max, { stream: false, signal, extractData: true, includePreset: true, includeInstruct: true });
    return String(res?.content ?? '');
}

/* ------------------------------------------------------------------ what is attached */

const cut = (t, n = 12000) => { t = String(t || ''); return t.length > n ? `${t.slice(0, n)}\n[…cut, ${t.length - n} more characters]` : t; };
function attachLabel(a) {
    switch (a.kind) {
        case 'persona': return `${icon('fa-user')} ${esc(personaName(a.av))} <small>persona</small>`;
        case 'character': return `${icon('fa-id-card')} ${esc(characters[a.chid]?.name || 'character')} <small>character</small>`;
        case 'section': case 'libSection': case 'draftSection': return `${icon('fa-list')} ${esc(a.title || 'Section')} <small>section</small>`;
        case 'lorebook': return `${icon('fa-book-atlas')} ${esc(a.name)} <small>lorebook</small>`;
        default: return 'Attached';
    }
}
async function attachText(a) {
    switch (a.kind) {
        case 'persona': {
            const snap = a.draft ? a.draft() : null, d = power_user.persona_descriptions?.[a.av] || {};
            const text = snap ? snap.description : d.description;
            return `PERSONA "${personaName(a.av)}"${(snap?.title || d.title) ? ` (${snap?.title || d.title})` : ''}:\n${cut(text)}`;
        }
        case 'character': {
            const c = characters[a.chid]; if (!c) return '';
            const f = k => c.data?.[k] ?? c[k] ?? '';
            return `CHARACTER "${c.name}":\nDescription:\n${cut(f('description'), 8000)}\n\nPersonality: ${cut(f('personality'), 2000)}\nScenario: ${cut(f('scenario'), 2000)}\nFirst message:\n${cut(f('first_mes'), 3000)}`;
        }
        case 'section': case 'libSection': case 'draftSection': {
            const s = a.get?.(); if (!s) return '';
            return `SECTION "${s.title || 'Untitled'}":\n${cut(sectionText(s), 8000)}`;
        }
        case 'lorebook': {
            try {
                const data = await loadWorldInfo(a.name);
                const entries = Object.values(data?.entries || {}).filter(e => !e.disable);
                return `LOREBOOK "${a.name}" (${entries.length} entries):\n${cut(entries.map(e => `- ${e.comment || '(untitled)'} [keys: ${(e.key || []).join(', ')}]: ${e.content}`).join('\n'), 14000)}`;
            } catch { return ''; }
        }
    }
    return '';
}

/* ------------------------------------------------------------------ the panel */

export async function openAssistant({ attach } = {}) {
    await load();
    if (attach) {
        const same = S.attach.find(a => a.kind === attach.kind && (a.av ?? a.id ?? a.name ?? a.chid ?? a.title) === (attach.av ?? attach.id ?? attach.name ?? attach.chid ?? attach.title));
        if (same) Object.assign(same, attach); else S.attach.push(attach);
    }
    if (!thread()) (S.data.threads[0] ? (S.data.current = S.data.threads[0].id) : newThread());
    if (!S.open) build();
    paint();
    setTimeout(() => S.el?.querySelector('.muse-input')?.focus(), 50);
}
export function closeAssistant() {
    if (!S.open) return;
    S.abort?.abort();
    S.el.remove();
    Object.assign(S, { open: false, el: null });
    document.documentElement.classList.remove('muse-open');
}
export const isAssistantOpen = () => S.open;

function build() {
    S.open = true;
    const el = document.createElement('aside');
    el.className = 'muse-panel';
    el.setAttribute('aria-label', 'Muse, the writing assistant');
    el.innerHTML = `
      <header class="muse-head">
        <b class="muse-title">${icon('fa-feather-pointed')} Muse</b>
        <select class="text_pole muse-threads" aria-label="Conversation"></select>
        <button type="button" class="muse-ib" data-a="new" title="New conversation">${icon('fa-plus')}</button>
        <button type="button" class="muse-ib" data-a="thread-menu" title="Conversation options">${icon('fa-ellipsis')}</button>
        <button type="button" class="muse-ib" data-a="close" title="Close">${icon('fa-xmark')}</button>
      </header>
      <div class="muse-conf">
        <label>${icon('fa-plug')}<select class="text_pole muse-profile" aria-label="Connection profile"></select></label>
        <label title="Longest reply">${icon('fa-ruler-horizontal')}<select class="text_pole muse-max" aria-label="Longest reply">${[600, 1000, 1600, 2500, 4000, 8000].map(n => `<option value="${n}">${n} tokens</option>`).join('')}</select></label>
      </div>
      <div class="muse-attach"></div>
      <div class="muse-msgs" aria-live="polite"></div>
      <form class="muse-form">
        <textarea class="text_pole muse-input" rows="3" placeholder="Ask, brainstorm, or paste something to work on… (Enter sends, Shift+Enter for a new line)"></textarea>
        <div class="muse-send-row">
          <button type="button" class="muse-ib" data-a="add" title="Attach something to work on">${icon('fa-paperclip')}</button>
          <span class="muse-grow"></span>
          <button type="button" class="menu_button muse-stop" data-a="stop" hidden>${icon('fa-stop')} Stop</button>
          <button type="submit" class="menu_button muse-send">${icon('fa-paper-plane')} Send</button>
        </div>
      </form>`;
    document.body.append(el);
    S.el = el;
    document.documentElement.classList.add('muse-open');
    el.addEventListener('click', e => {
        const b = e.target.closest('[data-a]'); if (!b || b.disabled) return;
        e.preventDefault();
        Promise.resolve(act(b.dataset.a, b)).catch(err => { console.error(LOG, err); toast(String(err.message || err), 'error'); });
    });
    el.querySelector('.muse-form').addEventListener('submit', e => { e.preventDefault(); send(); });
    const input = el.querySelector('.muse-input');
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
    input.addEventListener('input', () => { input.style.height = 'auto'; input.style.height = `${Math.min(240, input.scrollHeight + 2)}px`; });
    el.querySelector('.muse-threads').addEventListener('change', e => { S.data.current = e.target.value; save(); paint(); });
    el.querySelector('.muse-profile').addEventListener('change', e => { S.data.profile = e.target.value; save(); });
    el.querySelector('.muse-max').addEventListener('change', e => { S.data.maxTokens = Number(e.target.value); save(); });
    el.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { e.stopPropagation(); if (S.busy) S.abort?.abort(); else closeAssistant(); } });
}

function paint() {
    if (!S.open) return;
    const el = S.el, t = thread();
    el.querySelector('.muse-threads').innerHTML = S.data.threads.map(x => `<option value="${esc(x.id)}"${x.id === S.data.current ? ' selected' : ''}>${esc(x.title)}</option>`).join('');
    const ps = profiles(), pid = profileId();
    el.querySelector('.muse-profile').innerHTML = ps.length ? ps.map(p => `<option value="${esc(p.id)}"${p.id === pid ? ' selected' : ''}>${esc(p.name)}</option>`).join('') : '<option value="">No connection profiles</option>';
    el.querySelector('.muse-max').value = String(S.data.maxTokens || 1600);
    el.querySelector('.muse-attach').innerHTML = S.attach.map((a, i) => `<span class="muse-chip">${attachLabel(a)}<button type="button" data-a="unattach" data-i="${i}" title="Take it off" aria-label="Take it off">${icon('fa-xmark')}</button></span>`).join('');
    paintMessages();
}
function md(t) {
    // a little formatting: **bold**, *italics*, headings, lists; everything escaped first
    return esc(t).replace(/^### (.*)$/gm, '<h5>$1</h5>').replace(/^## (.*)$/gm, '<h4>$1</h4>').replace(/^# (.*)$/gm, '<h4>$1</h4>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
        .replace(/^\s*[-*] (.*)$/gm, '<span class="muse-li">• $1</span>');
}
function paintMessages() {
    const box = S.el.querySelector('.muse-msgs'), t = thread();
    if (!t?.messages.length) {
        box.innerHTML = `<div class="muse-hello"><p>A writing partner for characters, personas, sections and lore. It uses the connection profile picked above, not your chat, and nothing here goes into the roleplay.</p>
          <div class="muse-starters">${STARTERS.map(([l, ic], i) => `<button type="button" class="muse-starter" data-a="starter" data-i="${i}">${icon(ic)} ${esc(l)}</button>`).join('')}</div>
          <p class="muse-small">Attach a persona, character, section or lorebook with ${icon('fa-paperclip')} to work on it. Any reply can be saved with its ${icon('fa-floppy-disk')} button.</p></div>`;
        return;
    }
    box.innerHTML = t.messages.map((m, i) => `<div class="muse-msg is-${m.role}" data-i="${i}">
        <div class="muse-bubble">${md(m.content) || (m.role === 'assistant' && S.busy && i === t.messages.length - 1 ? '<span class="muse-dots"><i></i><i></i><i></i></span>' : '')}</div>
        ${m.role === 'assistant' && !(S.busy && i === t.messages.length - 1) ? `<div class="muse-tools">
          <button type="button" class="muse-ib" data-a="save" data-i="${i}" title="Save this…">${icon('fa-floppy-disk')}</button>
          <button type="button" class="muse-ib" data-a="copy" data-i="${i}" title="Copy">${icon('fa-copy')}</button>
          ${i === t.messages.length - 1 ? `<button type="button" class="muse-ib" data-a="retry" data-i="${i}" title="Write it again">${icon('fa-rotate-right')}</button>` : ''}
          <button type="button" class="muse-ib" data-a="del" data-i="${i}" title="Delete this message">${icon('fa-trash-can')}</button></div>`
        : m.role === 'user' && !S.busy ? `<div class="muse-tools"><button type="button" class="muse-ib" data-a="edit" data-i="${i}" title="Edit and send again">${icon('fa-pen')}</button><button type="button" class="muse-ib" data-a="del" data-i="${i}" title="Delete this message">${icon('fa-trash-can')}</button></div>` : ''}
      </div>`).join('');
    box.scrollTop = box.scrollHeight;
}

/* ------------------------------------------------------------------ talking */

async function buildPrompt(t) {
    const extra = (await Promise.all(S.attach.map(attachText))).filter(Boolean);
    const sys = extra.length ? `${SYSTEM}\n\nThe user attached this to work on:\n\n${extra.join('\n\n---\n\n')}` : SYSTEM;
    // the most recent messages, within about 60 000 characters
    const out = []; let n = 0;
    for (let i = t.messages.length - 1; i >= 0; i--) {
        const m = t.messages[i]; if (!m.content) continue;
        n += m.content.length; if (n > 60000 && out.length) break;
        out.unshift({ role: m.role, content: m.content });
    }
    return [{ role: 'system', content: sys }, ...out];
}
async function send(textIn) {
    if (S.busy) return;
    const input = S.el.querySelector('.muse-input');
    const text = String(textIn ?? input.value).trim();
    if (!text) return;
    const t = thread() || newThread();
    t.messages.push({ role: 'user', content: text, at: Date.now() });
    if (t.messages.length === 1) t.title = text.replace(/\s+/g, ' ').slice(0, 48) + (text.length > 48 ? '…' : '');
    input.value = ''; input.style.height = '';
    await reply(t);
}
async function reply(t) {
    const msg = { role: 'assistant', content: '', at: Date.now() };
    t.messages.push(msg);
    setBusy(true);
    paint();
    try {
        const prompt = await buildPrompt({ messages: t.messages.slice(0, -1) });
        const bubble = () => S.el?.querySelector(`.muse-msg[data-i="${t.messages.length - 1}"] .muse-bubble`);
        msg.content = await ask(prompt, { signal: S.abort.signal, onText: txt => { msg.content = txt; const b = bubble(); if (b) { b.innerHTML = md(txt); S.el.querySelector('.muse-msgs').scrollTop = 1e9; } } });
        if (!msg.content.trim()) throw new Error('The model sent back nothing.');
    } catch (e) {
        if (S.abort?.signal.aborted) { if (!msg.content) t.messages.pop(); }
        else { t.messages.pop(); toast(String(e.message || e), 'error'); console.error(LOG, e); }
    } finally {
        t.updated = Date.now();
        setBusy(false); save(); paint();
    }
}
function setBusy(on) {
    S.busy = on;
    S.abort = on ? new AbortController() : null;
    if (!S.el) return;
    S.el.querySelector('.muse-stop').hidden = !on;
    S.el.querySelector('.muse-send').disabled = on;
}

/* ------------------------------------------------------------------ actions */

async function act(name, b) {
    const t = thread(), i = Number(b.dataset.i);
    switch (name) {
        case 'close': return closeAssistant();
        case 'new': newThread(); S.attach = S.attach.filter(a => a.kind !== 'draftSection'); return paint();
        case 'stop': S.abort?.abort(); return;
        case 'starter': { const st = STARTERS[i]; const inp = S.el.querySelector('.muse-input'); inp.value = st[2]; inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); if (!st[2].endsWith(': ')) send(); return; }
        case 'unattach': S.attach.splice(i, 1); return paint();
        case 'add': return addMenu(b);
        case 'thread-menu': return menu(b, [
            { label: 'Rename this conversation', icon: 'fa-pen', run: async () => { const n = await ctx().Popup.show.input('Name', '', t?.title || ''); if (n && t) { t.title = String(n).slice(0, 80); save(); paint(); } } },
            { label: 'Copy the whole conversation', icon: 'fa-copy', run: () => copyOut((t?.messages || []).map(m => `${m.role === 'user' ? 'Me' : 'Assistant'}:\n${m.content}`).join('\n\n')) },
            { label: 'Delete this conversation', icon: 'fa-trash-can', danger: true, run: async () => { if (t && await ctx().Popup.show.confirm(`Delete "${esc(t.title)}"?`, 'It can\'t be brought back.')) { S.data.threads = S.data.threads.filter(x => x.id !== t.id); S.data.current = S.data.threads[0]?.id || null; if (!S.data.current) newThread(); save(); paint(); } } },
        ]);
        case 'copy': return copyOut(t.messages[i]?.content || '');
        case 'del': t.messages.splice(i, 1); save(); return paint();
        case 'retry': t.messages.splice(i, 1); return reply(t);
        case 'edit': {
            const m = t.messages[i]; if (!m) return;
            const inp = S.el.querySelector('.muse-input'); inp.value = m.content;
            t.messages.splice(i); save(); paint(); inp.focus();
            return;
        }
        case 'save': return saveMenu(b, t.messages[i]?.content || '', t);
    }
}

let menuEl = null;
function closeMenu() { menuEl?.remove(); menuEl = null; }
function menu(anchor, items) {
    closeMenu();
    menuEl = document.createElement('div');
    menuEl.className = 'muse-menu';
    menuEl.innerHTML = items.map((it, k) => it.sep ? '<div class="muse-menu-sep"></div>' : `<button type="button" class="muse-menu-item${it.danger ? ' muse-danger' : ''}" data-k="${k}">${icon(it.icon || 'fa-circle')}<span>${esc(it.label)}</span></button>`).join('');
    document.body.append(menuEl);
    const r = anchor.getBoundingClientRect(), w = Math.min(300, innerWidth - 16);
    menuEl.style.width = `${w}px`;
    menuEl.style.left = `${Math.min(Math.max(8, r.right - w), innerWidth - w - 8)}px`;
    const h = menuEl.offsetHeight;
    menuEl.style.top = `${r.bottom + 6 + h > innerHeight - 8 ? Math.max(8, r.top - 6 - h) : r.bottom + 6}px`;
    menuEl.addEventListener('click', e => { const x = e.target.closest('[data-k]'); if (!x) return; const it = items[Number(x.dataset.k)]; closeMenu(); Promise.resolve(it.run?.()).catch(err => { console.error(LOG, err); toast(String(err.message || err), 'error'); }); });
}
document.addEventListener('pointerdown', e => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }, true);

async function addMenu(anchor) {
    const items = [];
    if (user_avatar && personaName(user_avatar)) items.push({ label: `The persona in use: ${personaName(user_avatar)}`, icon: 'fa-user', run: () => { S.attach.push({ kind: 'persona', av: user_avatar }); paint(); } });
    items.push({ label: 'A persona…', icon: 'fa-user', run: async () => { const a = await pickPersona('Attach which persona?'); if (a) { S.attach.push({ kind: 'persona', av: a }); paint(); } } });
    if (this_chid !== undefined && characters[this_chid]) items.push({ label: `The character: ${characters[this_chid].name}`, icon: 'fa-id-card', run: () => { S.attach.push({ kind: 'character', chid: Number(this_chid) }); paint(); } });
    items.push({ label: 'A character…', icon: 'fa-id-card', run: async () => { const c = await pickCharacter('Attach which character?'); if (c != null) { S.attach.push({ kind: 'character', chid: c }); paint(); } } });
    if (secLib()?.list().length) items.push({ label: 'A section from Dossier\'s library…', icon: 'fa-list', run: async () => { const id = await pickLibSection(); if (id) { S.attach.push(secLib().attach(id)); paint(); } } });
    items.push({ label: 'A lorebook…', icon: 'fa-book-atlas', run: async () => { const n = await pickLorebook({ allowNew: false }); if (n) { S.attach.push({ kind: 'lorebook', name: n }); paint(); } } });
    menu(anchor, items);
}

/* ------------------------------------------------------------------ pickers */

async function pickFromList(title, rows, { search = 'Find…' } = {}) {
    const { Popup, POPUP_TYPE } = ctx();
    const box = document.createElement('div');
    box.className = 'muse-pick';
    let picked = null;
    box.innerHTML = `<h3>${esc(title)}</h3><input type="search" class="text_pole" placeholder="${esc(search)}" autocomplete="off">
      <div class="muse-pick-list">${rows.map((r, k) => `<button type="button" class="muse-pick-row${r.img ? ' is-persona' : ''}" data-k="${k}">${r.img ? `<img src="${esc(r.img)}" alt="" loading="lazy">` : ''}<b>${esc(r.label)}</b>${r.sub ? `<small>${esc(r.sub)}</small>` : ''}</button>`).join('')}</div>`;
    const input = box.querySelector('input');
    input.addEventListener('input', () => { const q = input.value.trim().toLowerCase(); box.querySelectorAll('.muse-pick-row').forEach(b => { const r = rows[Number(b.dataset.k)]; b.hidden = !!q && !`${r.label} ${r.sub || ''}`.toLowerCase().includes(q); }); });
    const p = new Popup(box, POPUP_TYPE.TEXT, '', { okButton: false, cancelButton: 'Cancel', wide: true, allowVerticalScrolling: true });
    box.addEventListener('click', e => { const b = e.target.closest('.muse-pick-row'); if (b) { picked = rows[Number(b.dataset.k)].value; p.complete(1); } });
    setTimeout(() => input.focus(), 50);
    await p.show();
    return picked;
}
function pickPersona(title) {
    if (dossier()?.pickPersona) return dossier().pickPersona(title);
    const c = ctx();
    const rows = Object.entries(power_user.personas || {}).map(([av, name]) => ({ value: av, label: name, sub: power_user.persona_descriptions?.[av]?.title || '', img: c.getThumbnailUrl('persona', av) })).sort((a, b) => a.label.localeCompare(b.label));
    return pickFromList(title, rows, { search: 'Find a persona…' });
}
function pickCharacter(title) {
    const c = ctx();
    const rows = characters.map((ch, k) => ({ value: k, label: ch.name, sub: (ch.data?.creator_notes || '').slice(0, 80), img: c.getThumbnailUrl('avatar', ch.avatar) })).sort((a, b) => a.label.localeCompare(b.label));
    return pickFromList(title, rows, { search: 'Find a character…' });
}
function pickLibSection() {
    return pickFromList('Which saved section?', secLib().list().map(x => ({ value: x.id, label: x.title || 'Untitled', sub: sectionText(x).slice(0, 100) })), { search: 'Find a section…' });
}
async function pickLorebook({ allowNew = true } = {}) {
    const names = [...(world_names || [])].sort((a, b) => a.localeCompare(b));
    const rows = [...(allowNew ? [{ value: '\u0000new', label: '+ A new lorebook…' }] : []), ...names.map(n => ({ value: n, label: n }))];
    const v = await pickFromList('Which lorebook?', rows, { search: 'Find a lorebook…' });
    if (v !== '\u0000new') return v;
    const name = String(await ctx().Popup.show.input('New lorebook', 'A name for it.', '') || '').trim();
    if (!name) return null;
    if (!await createNewWorldInfo(name)) return null;
    await updateWorldInfoList();
    return name;
}

/* ------------------------------------------------------------------ saving what it wrote */

const SHAPES = {
    persona: 'a persona (the user\'s own character): {"name": string, "title": string (a few words, optional), "description": string (the main description, a short paragraph, may be empty), "sections": [{"title": string, "fields": [{"label": string, "value": string}]} or {"title": string, "content": string}]}',
    sections: 'character-sheet sections: {"sections": [{"title": string, "fields": [{"label": string, "value": string}]} or {"title": string, "content": string}]}',
    section: 'one character-sheet section: {"title": string, "fields": [{"label": string, "value": string}]} or {"title": string, "content": string}',
    character: 'a character card: {"name": string, "description": string, "personality": string, "scenario": string, "first_mes": string, "mes_example": string (example dialogue using {{char}} and {{user}}, each example starting with <START>), "tags": [string]}',
    lore: 'lorebook entries: {"entries": [{"title": string, "keys": [string] (words that bring the entry in), "content": string}]}',
};
/** Ask the model to turn a reply (and the conversation around it) into JSON of the given shape. */
async function extract(kind, text, t) {
    const recent = (t?.messages || []).slice(-10).map(m => `${m.role === 'user' ? 'USER' : 'ASSISTANT'}: ${cut(m.content, 6000)}`).join('\n\n');
    const messages = [
        { role: 'system', content: `You turn writing into structured data. Reply with ONLY a JSON object, no commentary and no code fences. The shape is ${SHAPES[kind]}. Use the text exactly where you can; fill gaps from the conversation, and leave out what isn't there. Keep "Label: value" lines as fields.` },
        { role: 'user', content: `The conversation so far, for context:\n\n${recent}\n\n---\n\nTurn THIS text into the JSON:\n\n${text}` },
    ];
    toast('Getting it ready…', 'info');
    const out = await ask(messages, { maxTokens: Math.max(2000, Number(S.data.maxTokens) || 0) });
    const json = parseJson(out);
    if (!json) throw new Error('The model didn\'t send back something that could be read. Try again, or copy the text instead.');
    return json;
}
function parseJson(s) {
    s = String(s || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    const m = s.match(/```(?:json)?\s*([\s\S]*?)```/i); if (m) s = m[1];
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try { return JSON.parse(s.slice(a, b + 1)); } catch { try { return JSON.parse(s.slice(a, b + 1).replace(/,\s*([}\]])/g, '$1')); } catch { return null; } }
}
/** A section from the JSON (fields, or text), and back from a text box ("Label: value" lines become fields). */
function secFromJson(x) {
    if (!x) return null;
    const fields = Array.isArray(x.fields) ? x.fields.filter(f => f && (f.label || f.value)).map(f => ({ id: uid('f'), label: String(f.label ?? ''), value: String(f.value ?? '') })) : null;
    return { id: uid('s'), title: String(x.title || 'Section'), enabled: true, collapsed: false, fields: fields?.length ? fields : null, content: fields?.length ? fieldsText(fields) : String(x.content ?? x.text ?? '') };
}
function secFromText(title, text) {
    const lines = String(text || '').split('\n').filter(l => l.trim());
    const asFields = lines.length && lines.every(l => /^[^:\n]{1,60}:\s?/.test(l));
    const fields = asFields ? lines.map(l => { const m = l.match(/^([^:]{1,60}):\s?(.*)$/); return { id: uid('f'), label: m[1].trim(), value: m[2] }; }) : null;
    return { id: uid('s'), title: String(title || 'Section'), enabled: true, collapsed: false, fields, content: fields ? fieldsText(fields) : String(text || '') };
}

/** Every field as "Label: value", the empty ones too (so they survive the round trip through the text box). */
const fullText = s => (Array.isArray(s?.fields) ? s.fields.map(f => `${f.label}: ${f.value ?? ''}`.trimEnd()).join('\n') : String(s?.content ?? ''));
/** What goes back into a section: its title stays; fields with the same label take the new value, new ones go last. */
function mergeInto(cur, add) {
    if (!cur || !add) return add;
    const out = { ...add, title: cur.title || add.title };
    if (Array.isArray(cur.fields) && Array.isArray(add.fields)) {
        const fields = cur.fields.map(f => ({ ...f }));
        for (const nf of add.fields) {
            const same = fields.find(f => f.label.trim().toLowerCase() === nf.label.trim().toLowerCase());
            if (same) { if (String(nf.value).trim()) same.value = nf.value; } else fields.push(nf);
        }
        out.fields = fields; out.content = fieldsText(fields);
    } else if (Array.isArray(cur.fields) && !add.fields) {
        out.fields = cur.fields; out.content = fieldsText(cur.fields);
        const extra = String(add.content || '').trim(); if (extra) { out.fields = [...cur.fields, { id: uid('f'), label: 'Notes', value: extra }]; out.content = fieldsText(out.fields); }
    }
    return out;
}
/** A window to look over (and change) what will be saved. rows: [{ k, label, value, big }], plus optional section boxes. */
async function review(title, rows, { sections = null, okText = 'Save', note = '' } = {}) {
    const { Popup, POPUP_TYPE, POPUP_RESULT } = ctx();
    const box = document.createElement('div');
    box.className = 'muse-review';
    box.innerHTML = `<h3>${esc(title)}</h3>${note ? `<p class="muse-hint">${note}</p>` : ''}
      ${rows.map(r => `<label class="muse-f"><span>${esc(r.label)}</span>${r.big ? `<textarea class="text_pole" rows="${r.rows || 5}" data-k="${esc(r.k)}">${esc(r.value)}</textarea>` : `<input type="text" class="text_pole" data-k="${esc(r.k)}" value="${esc(r.value)}">`}</label>`).join('')}
      ${sections ? `<div class="muse-rsecs">${sections.map((s, k) => `<fieldset class="muse-rsec" data-s="${k}"><legend><label><input type="checkbox" data-s-on checked> <input type="text" class="text_pole" data-s-title value="${esc(s.title)}"></label></legend><textarea class="text_pole" rows="${Math.min(16, Math.max(3, fullText(s).split('\n').length + 1))}" data-s-text>${esc(fullText(s))}</textarea></fieldset>`).join('')}</div>` : ''}`;
    const r = await new Popup(box, POPUP_TYPE.CONFIRM, '', { okButton: okText, cancelButton: 'Cancel', wide: true, large: (sections?.length || 0) > 1, allowVerticalScrolling: true }).show();
    if (r !== POPUP_RESULT.AFFIRMATIVE) return null;
    const out = {};
    box.querySelectorAll('[data-k]').forEach(x => { out[x.dataset.k] = x.value; });
    if (sections) out.sections = [...box.querySelectorAll('.muse-rsec')].filter(f => f.querySelector('[data-s-on]').checked).map(f => secFromText(f.querySelector('[data-s-title]').value, f.querySelector('[data-s-text]').value));
    return out;
}

async function saveMenu(anchor, text, t) {
    if (!text.trim()) return;
    const items = [];
    const back = S.attach.filter(a => a.put);
    for (const a of back) items.push({ label: `Back into "${a.title || 'the section'}"`, icon: 'fa-arrow-turn-down', run: () => saveBack(a, text, t) });
    const per = S.attach.find(a => a.kind === 'persona');
    const how = dossier()?.openPersonaWith ? '(as sections)' : '(added to its description)';
    if (per) items.push({ label: `Into ${personaName(per.av)} ${how}`, icon: 'fa-user-pen', run: () => saveIntoPersona(text, t, per.av) });
    items.push({ label: 'As a new persona…', icon: 'fa-user-plus', run: () => saveNewPersona(text, t) });
    items.push({ label: `Into a persona ${how}…`, icon: 'fa-user-pen', run: () => saveIntoPersona(text, t) });
    items.push({ sep: true });
    items.push({ label: 'As a new character…', icon: 'fa-id-card', run: () => saveNewCharacter(text, t) });
    items.push({ label: 'Into a character\'s fields…', icon: 'fa-pen-to-square', run: () => saveIntoCharacter(text, t) });
    items.push({ sep: true });
    if (secLib()) items.push({ label: 'To Dossier\'s Sections library', icon: 'fa-box-archive', run: () => saveToLib(text, t) });
    items.push({ label: 'As lorebook entries…', icon: 'fa-book-atlas', run: () => saveLore(text, t) });
    menu(anchor, items);
}
async function saveBack(a, text, t) {
    const j = await extract('section', text, t);
    const s = mergeInto(a.get?.(), secFromJson(j));
    const ok = await review(`Back into "${a.title || 'the section'}"`, [], { sections: [s], okText: 'Put it back', note: 'Fields with the same label are filled in; new ones are added at the end. Change anything before it goes back.' });
    if (!ok?.sections?.[0]) return;
    if (a.put(ok.sections[0])) toast(a.kind === 'draftSection' ? 'Done. Save the persona to keep it.' : 'Put back.', 'success');
}
async function saveToLib(text, t) {
    const j = await extract('sections', text, t);
    const list = (Array.isArray(j.sections) ? j.sections : [j]).map(secFromJson).filter(Boolean);
    const ok = await review('Save to the Sections library', [], { sections: list, okText: 'Save' });
    if (!ok?.sections?.length) return;
    for (const s of ok.sections) secLib().save(s);
    toast(`Saved ${ok.sections.length} section${ok.sections.length > 1 ? 's' : ''} to the library.`, 'success');
}
async function saveIntoPersona(text, t, av) {
    av = av || await pickPersona('Add the sections to which persona?');
    if (!av) return;
    const j = await extract('sections', text, t);
    const list = (Array.isArray(j.sections) ? j.sections : [j]).map(secFromJson).filter(Boolean);
    const ok = await review(`Add to ${personaName(av)}`, [], { sections: list, okText: 'Add them', note: dossier()?.openPersonaWith ? 'They go into the persona editor as unsaved changes, so you can look them over and Save.' : 'They are added to the end of the description.' });
    if (!ok?.sections?.length) return;
    if (dossier()?.openPersonaWith) { await dossier().openPersonaWith(av, { sections: ok.sections }); return; }
    // without Dossier: the sections go at the end of the description, as "[Title: text]"
    const d = power_user.persona_descriptions?.[av];
    if (!d) { toast('That persona has no description to add to.', 'warning'); return; }
    d.description = composeText(d.description, ok.sections);
    if (av === user_avatar) power_user.persona_description = d.description;
    saveSettingsDebounced();
    toast(`Added ${ok.sections.length} part${ok.sections.length > 1 ? 's' : ''} to ${personaName(av)}'s description.`);
}
async function saveNewPersona(text, t) {
    const j = await extract('persona', text, t);
    const list = (Array.isArray(j.sections) ? j.sections : []).map(secFromJson).filter(Boolean);
    const ok = await review('A new persona', [
        { k: 'name', label: 'Name', value: j.name || '' },
        { k: 'title', label: 'Title (shown in lists, not sent)', value: j.title || '' },
        { k: 'core', label: 'Main description', value: j.description || '', big: true, rows: 4 },
    ], { sections: list, okText: 'Make the persona' });
    if (!ok) return;
    const name = String(ok.name || '').trim();
    if (!name) { toast('It needs a name.', 'warning'); return; }
    if (dossier()?.createPersonaFrom) { await dossier().createPersonaFrom({ name, title: ok.title || '', core: ok.core || '', sections: ok.sections }); return; }
    const av = `${Date.now()}-${name.replace(/[^a-zA-Z0-9]/g, '') || 'persona'}.png`;
    await initPersona(av, name, composeText(ok.core, ok.sections), String(ok.title || ''));
    const blob = await (await fetch(default_user_avatar)).blob();
    const form = new FormData();
    form.append('avatar', new File([blob], 'avatar.png', { type: 'image/png' }));
    form.append('overwrite_name', av);
    const h = { ...ctx().getRequestHeaders() }; delete h['Content-Type']; delete h['content-type'];
    await fetch('/api/avatars/upload', { method: 'POST', headers: h, body: form, cache: 'no-cache' });
    try { await getUserAvatars(true, av); } catch { /* panel not ready */ }
    saveSettingsDebounced();
    toast(`Made the persona ${name}. Find it in Persona Management.`);
}
const CHAR_FIELDS = [['name', 'Name', false], ['description', 'Description', true, 8], ['personality', 'Personality', true, 3], ['scenario', 'Scenario', true, 3], ['first_mes', 'First message', true, 6], ['mes_example', 'Example dialogue', true, 6], ['tags', 'Tags (comma separated)', false]];
async function saveNewCharacter(text, t) {
    const j = await extract('character', text, t);
    const ok = await review('A new character', CHAR_FIELDS.map(([k, label, big, rows]) => ({ k, label, big, rows, value: k === 'tags' ? (Array.isArray(j.tags) ? j.tags.join(', ') : String(j.tags || '')) : String(j[k] || '') })), { okText: 'Make the character' });
    if (!ok) return;
    const name = String(ok.name || '').trim();
    if (!name) { toast('It needs a name.', 'warning'); return; }
    const form = new FormData();
    form.append('ch_name', name);
    for (const [k] of CHAR_FIELDS) if (k !== 'name') form.append(k, String(ok[k] || ''));
    form.append('creator_notes', 'Made with the Dossier assistant');
    form.append('talkativeness', '0.5'); form.append('fav', 'false');
    const h = { ...ctx().getRequestHeaders() }; delete h['Content-Type']; delete h['content-type'];
    const r = await fetch('/api/characters/create', { method: 'POST', headers: h, body: form, cache: 'no-cache' });
    if (!r.ok) throw new Error(`The character could not be made (${r.status}).`);
    const file = await r.text();
    await getCharacters();
    window.CharacterWorkspace?.updateLibrary?.({ rebuild: true });
    toast(`Made the character ${name}. It's in your character list${file ? ` (${file})` : ''}.`, 'success');
}
const FIELD_IDS = { description: '#description_textarea', personality: '#personality_textarea', scenario: '#scenario_pole', first_mes: '#firstmessage_textarea', mes_example: '#mes_example_textarea' };
async function saveIntoCharacter(text, t) {
    const chid = await pickCharacter('Into which character?');
    if (chid == null) return;
    const ch = characters[chid]; if (!ch) return;
    const j = await extract('character', text, t);
    const keys = Object.keys(FIELD_IDS).filter(k => String(j[k] || '').trim());
    if (!keys.length) { toast('Nothing in it fits a character\'s fields.', 'warning'); return; }
    const ok = await review(`Into ${ch.name}`, keys.map(k => ({ k, label: `${CHAR_FIELDS.find(x => x[0] === k)[1]} (replaces what's there; empty the box to leave it as it is)`, value: String(j[k]), big: true, rows: 5 })), { okText: 'Write them in' });
    if (!ok) return;
    const patch = Object.fromEntries(keys.filter(k => String(ok[k] || '').trim()).map(k => [k, String(ok[k])]));
    if (!Object.keys(patch).length) return;
    if (Number(this_chid) === Number(chid)) {
        // the character open in SillyTavern: through its own fields, so its own save keeps it
        for (const [k, v] of Object.entries(patch)) { const el = document.querySelector(FIELD_IDS[k]); if (el) { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); } }
    } else {
        const r = await fetch('/api/characters/merge-attributes', { method: 'POST', headers: ctx().getRequestHeaders(), body: JSON.stringify({ avatar: ch.avatar, ...patch, data: { ...patch } }) });
        if (!r.ok) throw new Error(`${ch.name} could not be changed (${r.status}).`);
        await getCharacters();
    }
    toast(`Wrote ${Object.keys(patch).length} field${Object.keys(patch).length > 1 ? 's' : ''} into ${ch.name}.`, 'success');
}
async function saveLore(text, t) {
    const j = await extract('lore', text, t);
    const entries = (Array.isArray(j.entries) ? j.entries : [j]).filter(e => e && (e.content || e.title));
    if (!entries.length) { toast('Nothing in it reads as a lorebook entry.', 'warning'); return; }
    const book = await pickLorebook();
    if (!book) return;
    const rows = entries.flatMap((e, k) => [
        { k: `t${k}`, label: `Entry ${k + 1}: title`, value: String(e.title || '') },
        { k: `k${k}`, label: 'Keys (comma separated)', value: (Array.isArray(e.keys) ? e.keys : String(e.keys || '').split(',')).map(x => String(x).trim()).filter(Boolean).join(', ') },
        { k: `c${k}`, label: 'Content', value: String(e.content || ''), big: true, rows: 5 },
    ]);
    const ok = await review(`Add to the lorebook "${book}"`, rows, { okText: `Add ${entries.length} entr${entries.length > 1 ? 'ies' : 'y'}`, note: 'Empty an entry\'s content to leave it out.' });
    if (!ok) return;
    const data = await loadWorldInfo(book);
    if (!data) throw new Error(`The lorebook "${book}" could not be read.`);
    data.entries ??= {};
    let n = 0;
    entries.forEach((_, k) => {
        const content = String(ok[`c${k}`] || '').trim(); if (!content) return;
        const e = createWorldInfoEntry(book, data); if (!e) return;
        e.comment = String(ok[`t${k}`] || '').trim();
        e.key = String(ok[`k${k}`] || '').split(',').map(x => x.trim()).filter(Boolean);
        e.content = content;
        n++;
    });
    await saveWorldInfo(book, data, true);
    try { ctx().reloadWorldInfoEditor?.(book); } catch { /* editor not open */ }
    toast(`Added ${n} entr${n === 1 ? 'y' : 'ies'} to ${book}.`, 'success');
}

async function copyOut(text) {
    let ok = false;
    if (window.isSecureContext && navigator.clipboard) { try { await navigator.clipboard.writeText(text); ok = true; } catch { /* the older way */ } }
    if (!ok) {
        const box = document.createElement('textarea');
        box.value = text; box.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
        (document.querySelector('dialog[open]:last-of-type') ?? document.body).append(box);
        box.select(); try { ok = document.execCommand('copy'); } catch { /* no */ }
        box.remove();
    }
    toast(ok ? 'Copied' : 'Could not copy', ok ? 'success' : 'warning');
}

function addEntryPoints() {
    const menu = document.getElementById('extensionsMenu');
    if (menu && !document.getElementById('muse_menu_item')) {
        const it = document.createElement('div');
        it.id = 'muse_menu_item';
        it.className = 'list-group-item flex-container flexGap5 interactable';
        it.tabIndex = 0;
        it.innerHTML = '<div class="fa-solid fa-feather-pointed extensionsMenuExtensionButton"></div><span>Muse</span>';
        it.addEventListener('click', () => (S.open ? closeAssistant() : openAssistant()));
        menu.append(it);
    }
    const { SlashCommandParser, SlashCommand } = ctx();
    if (SlashCommandParser && SlashCommand) {
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'muse',
            callback: async (_a, value) => { await openAssistant(); const v = String(value ?? '').trim(); if (v) send(v); return ''; },
            helpString: 'Open Muse, the writing assistant. Anything after it is sent as your first message.',
        }));
    }
}

jQuery(() => {
    try {
        window.Muse = { open: openAssistant, close: closeAssistant, isOpen: isAssistantOpen };
        document.documentElement.classList.add('muse-on');
        addEntryPoints();
        console.log(LOG, 'ready');
    } catch (e) { console.error(LOG, 'failed to start', e); }
});
