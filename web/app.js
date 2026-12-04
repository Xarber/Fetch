import { icon, decorateIcons, actionIcon, actionLabel } from './icons.js';
import { installMotion, enter } from './motion.js';
installMotion();
decorateIcons();
const $ = (id) => { const el = document.getElementById(id); if (!el)
    throw new Error(`Missing element ${id}`); return el; };
const input = (id) => $(id);
const managed = document.documentElement.dataset.managed === 'true';
if (managed) {
    $('login-title').textContent = 'Sign in to Fetch';
    $('password').setAttribute('aria-label', 'Password');
    actionLabel($('login-submit'), 'Sign in', 'shield');
    actionLabel($('session-button'), 'Sign in', 'shield');
}
const accountPath = 'account/xcenter';
const restoredSession = 'restored-cookie-session';
function sessionHeaders() {
    return { 'X-Fetch-Web': '1', ...(token && token !== restoredSession ? { Authorization: `Bearer ${token}` } : {}) };
}
let accountAvailable = false;
let xcenterOnly = false;
let signInModeReady = !managed;
let account = { linked: false };
let attempt = null;
let pendingBrowser = null;
let pollTimer;
let historyCursor;
let syncInFlight = false;
let lastHistorySync = 0;
let pictureVersion = 0;
let accountPhoto;
let lastPresetSync = 0;
let backingUpFile = false;
let lastFileBackup = 0;
let presetSyncCursor;
let lastAccountRefresh = 0;
const accountRecords = new Map();
let token = '';
let jobs = [];
let inspected = null;
let requestKey = crypto.randomUUID();
let view = 'overview';
let developer = false;
let taps = 0;
let lastTap = 0;
let lastInteraction = Date.now();
let editing = null;
const titles = { overview: 'Overview', queue: 'Download queue', library: 'Media library', history: 'History', server: 'Server & security', settings: 'Settings', about: 'About Fetch', ideas: 'Developer ideas' };
let toastTimer;
function toast(message) { $('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6500); }
function bytes(value) { if (value == null)
    return 'Unknown'; if (value < 1024)
    return `${value} B`; const i = Math.min(3, Math.floor(Math.log(value) / Math.log(1024))); return `${(value / 1024 ** i).toFixed(i === 3 ? 1 : 0)} ${['B', 'KB', 'MB', 'GB'][i]}`; }
function node(tag, text, cls) { const e = document.createElement(tag); if (text)
    e.textContent = text; if (cls)
    e.className = cls; return e; }
function button(label, run, cls = 'button') { const b = node('button', label, cls); b.type = 'button'; b.dataset.label = label; const meaning = actionIcon(label); if (meaning)
    b.prepend(icon(meaning)); b.onclick = () => { b.disabled = true; Promise.resolve().then(run).catch(e => toast(String(e.message ?? e))).finally(() => { b.disabled = false; }); }; return b; }
async function api(path, method = 'GET', body) {
    if (!token && path !== 'auth/login') {
        if (signInModeReady && !xcenterOnly)
            $('login-dialog').showModal();
        throw new Error('Connect to your server first.');
    }
    const response = await fetch(`/api/v1/${path}`, { method, headers: { 'Content-Type': 'application/json', ...sessionHeaders() }, body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store' });
    const result = response.status === 204 ? {} : await response.json();
    if (!response.ok) {
        if (response.status === 401 && path !== 'auth/login') {
            token = '';
            resetAccount();
            connected(false);
        }
        throw new Error(typeof result.detail === 'string' ? result.detail : `Request failed (${response.status})`);
    }
    return result;
}
function connected(online) { $('connection-dot').classList.toggle('online', online); $('connection-label').textContent = online ? 'Server connected' : 'Not connected'; actionLabel($('session-button'), token ? 'Sign out' : xcenterOnly ? 'Sign in with X-Center ID' : managed ? 'Sign in' : 'Connect server', token ? 'logout' : managed ? 'shield' : 'server'); }
function navigate(target) {
    if (target === 'ideas' && !developer)
        return;
    if (view !== target && target !== 'ideas') {
        developer = false;
        taps = 0;
        $('ideas-nav').hidden = true;
    }
    view = target;
    $('session-button').hidden = target === 'settings' && accountAvailable;
    document.querySelectorAll('.view').forEach(e => { e.hidden = e.id !== `view-${target}`; });
    document.querySelectorAll('[data-view]').forEach(e => e.classList.toggle('active', e.dataset.view === target));
    $('breadcrumb').textContent = titles[target] ?? target;
    enter($('view-' + target));
    if (target === 'ideas')
        renderIdeas();
    if (target === 'settings' && token && accountAvailable)
        void refreshAccount().catch(e => toast(e.message));
    if (target === 'server' && token && !managed)
        void diagnostics().catch(e => toast(e.message));
}
function renderJobs() {
    const active = jobs.filter(j => ['queued', 'downloading', 'postprocessing', 'pausing', 'paused'].includes(j.state));
    $('queue-count').textContent = String(active.length);
    $('stat-active').textContent = String(active.length);
    $('stat-ready').textContent = String(jobs.filter(j => j.state === 'ready').length);
    const search = input('library-search').value.toLowerCase();
    const sets = { 'recent-jobs': jobs.slice(0, 4), 'queue-jobs': active, 'library-jobs': jobs.filter(j => j.state === 'ready' && j.title.toLowerCase().includes(search)), 'history-jobs': jobs.filter(j => !active.includes(j)) };
    for (const [id, list] of Object.entries(sets)) {
        const container = $(id);
        const signature = JSON.stringify([list, Boolean(token), Boolean(account.can_save_files && !account.reconnect)]);
        if (container.dataset.signature === signature)
            continue;
        container.dataset.signature = signature;
        const previous = new Set(Array.from(container.querySelectorAll('[data-job-id]')).map(el => el.dataset.jobId));
        const focused = document.activeElement instanceof HTMLButtonElement && container.contains(document.activeElement) ? { job: document.activeElement.closest('[data-job-id]')?.dataset.jobId, label: document.activeElement.dataset.label } : null;
        container.replaceChildren();
        if (!list.length) {
            const empty = node('div', undefined, 'empty');
            const emptyIcon = node('div', undefined, 'empty-symbol');
            emptyIcon.append(icon('download'));
            empty.append(emptyIcon, node('strong', token ? 'Nothing here yet' : 'Your next great find starts here'), node('p', token ? 'New downloads will appear here.' : 'Sign in, then paste your first link.'));
            container.append(empty);
        }
        for (const job of list) {
            const row = node('article', undefined, 'job');
            row.dataset.jobId = job.id;
            const symbol = node('div', undefined, 'job-icon');
            symbol.append(icon(job.state === 'ready' ? 'check' : job.state === 'failed' ? 'alert' : 'download'));
            row.append(symbol);
            const body = node('div', undefined, 'job-content');
            body.append(node('h3', job.title));
            const details = [job.progress.stage ?? job.state];
            if (job.progress.downloaded_bytes != null)
                details.push(`${bytes(job.progress.downloaded_bytes)}${job.progress.total_bytes ? ` / ${job.progress.total_estimated ? '≈ ' : ''}${bytes(job.progress.total_bytes)}` : ''}`);
            if (job.progress.speed)
                details.push(`${bytes(job.progress.speed)}/s`);
            if (job.size)
                details.push(bytes(job.size));
            body.append(node('p', details.join(' · ')));
            if (job.error)
                body.append(node('p', job.error));
            if (job.state === 'downloading' && job.progress.total_bytes) {
                const progress = node('progress');
                progress.max = job.progress.total_bytes;
                progress.value = job.progress.downloaded_bytes ?? 0;
                progress.setAttribute('aria-label', 'Server download progress');
                body.append(progress);
            }
            row.append(body, node('span', job.state.replaceAll('_', ' '), 'status'));
            const actions = node('div', undefined, 'job-actions');
            if (job.state === 'ready') {
                actions.append(button('Save file ↓', () => saveFile(job), 'button primary'));
                if (account.can_save_files && !account.reconnect)
                    actions.append(button('Save to X-Center Files', async () => {
                        await api(`${accountPath}/files/${job.id}`, 'POST');
                        toast('Saved to X-Center Files.');
                    }));
            }
            for (const [label, action, states] of [['Pause', 'pause', ['queued', 'downloading']], ['Resume', 'resume', ['paused']], ['Retry', 'retry', ['failed', 'cancelled']], ['Cancel', 'cancel', ['queued', 'downloading', 'postprocessing', 'paused']]]) {
                if (states.includes(job.state))
                    actions.append(button(label, async () => { await api(`downloads/${job.id}/${action}`, 'POST'); await refresh(); }));
            }
            if (['ready', 'failed', 'cancelled', 'expired', 'paused'].includes(job.state))
                actions.append(button('Remove', async () => { if (confirm('Delete this server artifact and history entry? This cannot be undone.')) {
                    await api(`downloads/${job.id}`, 'DELETE');
                    await refresh();
                } }));
            if (job.state === 'queued')
                actions.append(button('Move first', async () => { await api(`downloads/${job.id}`, 'PATCH', { priority: 100 }); await refresh(); }));
            row.append(actions);
            container.append(row);
            if (!previous.has(job.id))
                enter(row, 'row');
        }
        if (focused?.job && focused.label)
            container.querySelector(`[data-job-id="${CSS.escape(focused.job)}"] button[data-label="${CSS.escape(focused.label)}"]`)?.focus({ preventScroll: true });
    }
}
async function refresh() { if (!token)
    return; try {
    jobs = await api('downloads');
    const status = await api('status');
    $('stat-storage').textContent = bytes(status.storage.free);
    connected(true);
    if (!status.worker_online)
        $('connection-label').textContent = 'Worker offline';
    renderJobs();
    void syncAccountHistory();
    void syncAccountPresets();
    void backUpAccountFile();
    if (accountAvailable && Date.now() - lastAccountRefresh >= 60000)
        void refreshAccount().catch(() => { });
}
catch {
    connected(false);
} }
function downloadJSON(value, name) { const a = node('a'); const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' })); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000); }
async function saveFile(job) {
    const ticket = await api(`downloads/${job.id}/transfer`, 'POST');
    if (ticket.size > 128 * 1024 ** 2)
        throw new Error('For files over 128 MB, use the native Fetch client for streaming background transfers. Browser saving currently verifies the whole file in memory.');
    const response = await fetch(ticket.path, { headers: { Authorization: `Bearer ${ticket.token}` }, cache: 'no-store' });
    if (!response.ok)
        throw new Error('File transfer failed. Request a fresh transfer and retry.');
    const data = await response.arrayBuffer();
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data))).map(x => x.toString(16).padStart(2, '0')).join('');
    if (data.byteLength !== ticket.size || hash !== ticket.sha256)
        throw new Error('File checksum mismatch. The file was not saved.');
    const url = URL.createObjectURL(new Blob([data], { type: response.headers.get('Content-Type') ?? 'application/octet-stream' }));
    const a = node('a');
    a.href = url;
    a.download = ticket.filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    await api(`transfers/${ticket.id}/complete`, 'POST', { sha256: hash });
    toast('File verified. Your browser will handle saving it.');
}
const enteredKey = 'fetch.workspace-entered.v1';
let entered = false;
try {
    entered = localStorage.getItem(enteredKey) === 'yes';
}
catch { /* Storage may be unavailable. */ }
function routeWorkspace(target, record = true, focus = true) {
    if (!Object.hasOwn(titles, target) || (target === 'ideas' && !developer))
        target = 'overview';
    $('product').hidden = true;
    $('workspace').hidden = false;
    entered = true;
    try {
        localStorage.setItem(enteredKey, 'yes');
    }
    catch { /* The preference survives this document session. */ }
    if (record)
        history.pushState(null, '', target === 'overview' ? '/#app' : '/#' + target);
    navigate(target);
    if (focus) {
        const heading = $('view-' + target).querySelector('h1');
        if (heading) {
            heading.tabIndex = -1;
            heading.focus();
        }
    }
}
function routeProduct(record = true, focus = true) {
    document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
    $('workspace').hidden = true;
    $('product').hidden = false;
    if (record)
        history.pushState({ fetchView: 'product' }, '', '/?welcome');
    enter($('product').querySelector('.hero-copy'));
    if (focus) {
        const heading = $('hero-title');
        heading.tabIndex = -1;
        heading.focus();
    }
}
function restoreRoute(fromHistory = false) {
    const route = location.hash.slice(1);
    if (route === 'app' || Object.hasOwn(titles, route))
        routeWorkspace(route === 'app' ? 'overview' : route, false, false);
    else if (new URLSearchParams(location.search).has('welcome') || (fromHistory && history.state?.fetchView === 'product') || !entered || route === 'how' || route === 'platforms')
        routeProduct(false, false);
    else
        routeWorkspace('overview', false, false);
}
window.addEventListener('popstate', () => restoreRoute(true));
window.addEventListener('hashchange', () => restoreRoute(true));
document.querySelectorAll('[data-open-app], [data-show-product], #product-link').forEach(link => {
    link.addEventListener('click', event => {
        if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
            return;
        event.preventDefault();
        if (link.hasAttribute('data-open-app'))
            routeWorkspace(view);
        else
            routeProduct();
    });
});
document.querySelectorAll('[data-view]').forEach(el => el.onclick = () => routeWorkspace(el.dataset.view ?? 'overview'));
document.querySelectorAll('[data-go]').forEach(el => el.onclick = () => routeWorkspace(el.dataset.go ?? 'overview'));
restoreRoute();
if (!$("product").hidden)
    history.replaceState({ fetchView: "product" }, "", location.href);
document.querySelectorAll('[data-close]').forEach(e => e.onclick = () => $(e.dataset.close ?? '').close());
$('session-button').onclick = () => { if (token) {
    void api('auth/logout', 'POST').finally(() => { token = ''; jobs = []; resetAccount(); connected(false); renderJobs(); });
}
else if (!signInModeReady) {
    toast('Sign-in is unavailable. Reload to try again.');
}
else if (xcenterOnly) {
    void startManagedSignIn().catch(error => toast(error.message));
}
else
    $('login-dialog').showModal(); };
$('login-form').onsubmit = async (e) => { e.preventDefault(); $('login-error').textContent = ''; try {
    const result = await api('auth/login', 'POST', { username: input('username').value, password: input('password').value, device_name: 'Fetch Web' });
    token = result.token;
    input('password').value = '';
    $('login-dialog').close();
    await refresh();
    if (accountAvailable)
        void refreshAccount().catch(e => toast(e.message));
}
catch (error) {
    $('login-error').textContent = error.message;
} };
$('inspect-form').onsubmit = async (e) => {
    e.preventDefault();
    const b = $('inspect-button');
    b.disabled = true;
    b.textContent = 'Inspecting…';
    try {
        inspected = await api('media/inspect', 'POST', { url: input('source-url').value });
        requestKey = crypto.randomUUID();
        $('media-title').textContent = inspected.title;
        $('media-meta').textContent = [inspected.creator, inspected.source, inspected.duration ? `${Math.round(inspected.duration)} seconds` : null].filter(Boolean).join(' · ');
        $('format-id').replaceChildren();
        $('audio-id').replaceChildren(new Option('None', ''));
        $('format-details').replaceChildren();
        for (const f of inspected.formats) {
            const label = [f.format_id, f.ext, f.height ? `${f.height}p` : null, f.vcodec, f.acodec].filter(Boolean).join(' · ');
            $('format-id').add(new Option(label, f.format_id));
            if (f.vcodec === 'none')
                $('audio-id').add(new Option(label, f.format_id));
            $('format-details').append(node('p', label));
        }
        const preset = $('preset');
        preset.value = localPreset();
        preset.dispatchEvent(new Event('change'));
        input('authorized').checked = false;
        $('media-dialog').showModal();
    }
    catch (error) {
        toast(error.message);
    }
    finally {
        b.disabled = false;
        actionLabel(b, 'Inspect link', 'search');
    }
};
$('preset').onchange = () => { $('custom-selectors').hidden = $('preset').value !== 'custom'; };
$('download-form').onsubmit = async (e) => {
    e.preventDefault();
    if (!inspected)
        return;
    const b = $('queue-button');
    b.disabled = true;
    try {
        const preset = $('preset').value;
        await api('downloads', 'POST', { inspection_id: inspected.id, request_key: requestKey, authorized: input('authorized').checked, selection: { preset, audio_format: $('audio-format').value, format_id: preset === 'custom' ? $('format-id').value : null, audio_id: preset === 'custom' ? ($('audio-id').value || null) : null, subtitles: input('subtitles').checked } });
        $('media-dialog').close();
        input('source-url').value = '';
        toast('Queued on your server.');
        await refresh();
    }
    catch (error) {
        toast(error.message);
    }
    finally {
        b.disabled = false;
    }
};
$('batch-toggle').onclick = () => { $('batch-form').hidden = !$('batch-form').hidden; };
$('batch-form').onsubmit = async (e) => { e.preventDefault(); const urls = [...new Set($('batch-urls').value.split('\n').map(x => x.trim()).filter(Boolean))]; if (urls.length > 50) {
    toast('Use at most 50 links per batch.');
    return;
} let count = 0; const b = $('batch-form').querySelector('button'); b.disabled = true; try {
    for (const url of urls) {
        const info = await api('media/inspect', 'POST', { url });
        await api('downloads', 'POST', { inspection_id: info.id, request_key: crypto.randomUUID(), authorized: input('batch-authorized').checked, selection: { preset: 'compatible' } });
        count++;
    }
    toast(`Queued ${count} items.`);
}
catch (error) {
    toast(`Queued ${count} items. ${error.message}`);
}
finally {
    b.disabled = false;
    await refresh();
} };
input('library-search').oninput = renderJobs;
$('export-history').onclick = () => downloadJSON({ exportedAt: new Date().toISOString(), jobs }, 'Fetch-history.json');
async function diagnostics() {
    const versions = await api('versions');
    $('diagnostics').textContent = Object.entries(versions).map(([k, v]) => `${k}: ${v}`).join('\n');
    try {
        const settings = await api('admin/settings');
        input('concurrency').value = String(settings.concurrency);
        input('retention').value = String(settings.retention_hours);
    }
    catch { /* Paired devices may inspect versions without administration. */ }
}
$('refresh-diagnostics').onclick = () => { void diagnostics().catch(e => toast(e.message)); };
$('settings-form').onsubmit = async (e) => { e.preventDefault(); try {
    await api('admin/settings', 'PATCH', { concurrency: Number(input('concurrency').value), retention_hours: Number(input('retention').value) });
    toast('Resource policies saved.');
}
catch (error) {
    toast(error.message);
} };
$('pair-button').onclick = async () => { try {
    const pair = await api('pairing/start', 'POST', { server_url: location.origin });
    $('pair-result').textContent = `${pair.challenge}\nExpires in 3 minutes. Enter in Fetch on your trusted device.`;
    if (pair.qr_data_uri) {
        const qr = node('img');
        qr.src = pair.qr_data_uri;
        qr.alt = 'One-use Fetch device pairing QR code';
        qr.width = 240;
        qr.height = 240;
        $('pair-result').append(qr);
    }
}
catch (error) {
    toast(error.message);
} };
$('refresh-devices').onclick = async () => { try {
    const devices = await api('devices');
    $('devices').replaceChildren();
    for (const d of devices) {
        const row = node('p', `${d.name}${d.admin ? ' · admin' : ''} `);
        row.append(button('Revoke', async () => { if (confirm(`Revoke ${d.name}?`)) {
            await api(`devices/${d.id}`, 'DELETE');
            row.remove();
        } }));
        $('devices').append(row);
    }
}
catch (error) {
    toast(error.message);
} };
let ideaStorageLocked = false;
function readIdeas() { try {
    const stored = localStorage.getItem('fetch.ideas.v1');
    return stored ? validateArchive(JSON.parse(stored)).ideas : [];
}
catch {
    ideaStorageLocked = true;
    toast('Ideas storage could not be read. Existing data was preserved.');
    return [];
} }
let ideas = managed ? [] : readIdeas();
function archive() { return { schemaVersion: 1, project: 'org.openrecode.fetch', exportedAt: Date.now() / 1000, ideas }; }
function persistIdeas(next) { if (ideaStorageLocked) {
    toast("Existing Ideas storage is unreadable and was preserved. Export the recovery file before repairing storage.");
    return;
} try {
    localStorage.setItem('fetch.ideas.v1', JSON.stringify({ ...archive(), ideas: next }));
    ideas = next;
    renderIdeas();
}
catch {
    toast('Could not save ideas. Export your collection before closing this browser.');
} }
function renderIdeas() {
    const list = $('ideas-list');
    list.replaceChildren();
    const query = input('idea-search').value.toLowerCase();
    for (const idea of [...ideas].sort((a, b) => b.modified - a.modified).filter(i => `${i.title} ${i.description}`.toLowerCase().includes(query))) {
        const row = node('article', undefined, 'panel');
        row.append(node('h2', idea.title), node('p', `${idea.category} · ${idea.priority} · ${idea.status}`));
        const details = node('details');
        details.append(node('summary', 'Description & history'), node('p', idea.description), node('p', idea.history.join('\n')));
        row.append(details);
        const actions = node('div', undefined, 'toolbar');
        actions.append(button('Edit', () => editIdea(idea)), button('Duplicate', () => { persistIdeas([...ideas, { ...structuredClone(idea), id: crypto.randomUUID(), title: idea.title + ' (copy)', created: Date.now() / 1000, modified: Date.now() / 1000 }]); }), button('Delete', () => { if (confirm('Delete this recorded idea?'))
            persistIdeas(ideas.filter(i => i.id !== idea.id)); }));
        row.append(actions);
        list.append(row);
    }
    if (!ideas.length)
        list.append(node('p', 'No ideas yet. Record your next improvement, even offline.'));
}
function editIdea(idea) { editing = idea?.id ?? null; input('idea-title').value = idea?.title ?? ''; $('idea-description').value = idea?.description ?? ''; $('idea-category').value = idea?.category ?? 'Feature'; $('idea-priority').value = idea?.priority ?? 'Normal'; $('idea-status').value = idea?.status ?? 'pending'; $('idea-dialog').showModal(); }
$('new-idea').onclick = () => editIdea();
$('idea-form').onsubmit = e => { e.preventDefault(); const previous = ideas.find(i => i.id === editing); const status = $('idea-status').value; const now = Date.now() / 1000; const idea = { id: editing ?? crypto.randomUUID(), title: input('idea-title').value.trim(), description: $('idea-description').value, category: $('idea-category').value, priority: $('idea-priority').value, status, created: previous?.created ?? now, modified: now, implementationReferences: previous?.implementationReferences ?? [], history: [...(previous?.history ?? []), `${new Date().toISOString()}: ${status}`] }; if (!idea.title)
    return; persistIdeas([...ideas.filter(i => i.id !== editing), idea]); $('idea-dialog').close(); };
$('export-ideas').onclick = () => { if (ideaStorageLocked) {
    const raw = localStorage.getItem('fetch.ideas.v1') ?? '';
    const url = URL.createObjectURL(new Blob([raw], { type: 'application/json' }));
    const link = node('a');
    link.href = url;
    link.download = 'Fetch-Ideas-recovery.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}
else
    downloadJSON(archive(), 'Fetch-Ideas.json'); };
input('idea-search').oninput = renderIdeas;
function validateArchive(value) {
    if (!value || typeof value !== 'object')
        throw new Error('Invalid ideas file');
    const a = value;
    if (a.schemaVersion !== 1 || a.project !== 'org.openrecode.fetch' || !Array.isArray(a.ideas) || a.ideas.length > 10000)
        throw new Error('Unsupported ideas schema or project');
    const ids = new Set();
    for (const idea of a.ideas) {
        if (typeof idea.id !== 'string' || !idea.id || ids.has(idea.id) || typeof idea.title !== 'string' || !idea.title || idea.title.length > 500 || typeof idea.description !== 'string' || idea.description.length > 50000 || !['Feature', 'Improvement', 'Bug Fix', 'UI/UX', 'Performance', 'Other'].includes(idea.category) || !['Low', 'Normal', 'High', 'Critical'].includes(idea.priority) || !['pending', 'approved', 'deferred', 'inProgress', 'implemented', 'rejected'].includes(idea.status) || !Array.isArray(idea.history) || !idea.history.every(h => typeof h === 'string') || !Array.isArray(idea.implementationReferences) || !idea.implementationReferences.every(h => typeof h === 'string') || !Number.isFinite(idea.created) || !Number.isFinite(idea.modified))
            throw new Error('Invalid idea entry');
        ids.add(idea.id);
    }
    return a;
}
input('import-ideas').onchange = async () => { const file = input('import-ideas').files?.[0]; if (!file)
    return; try {
    if (file.size > 10_000_000)
        throw new Error('Ideas file too large');
    const incoming = validateArchive(JSON.parse(await file.text()));
    if (!confirm(`Import ${incoming.ideas.length} ideas? Existing ideas are preserved. Conflicts become separate copies.`))
        return;
    const merged = [...ideas];
    for (const idea of incoming.ideas) {
        const old = merged.find(i => i.id === idea.id);
        if (!old)
            merged.push(idea);
        else if (JSON.stringify(old, Object.keys(old).sort()) !== JSON.stringify(idea, Object.keys(idea).sort()))
            merged.push({ ...idea, id: crypto.randomUUID(), title: idea.title + ' (imported conflict)', history: [...idea.history, `Conflict preserved from ${idea.id}`] });
    }
    persistIdeas(merged);
}
catch (error) {
    toast(error.message);
}
finally {
    input('import-ideas').value = '';
} };
function unlockDeveloper() { if (managed)
    return; const now = Date.now(); taps = now - lastTap < 2000 ? taps + 1 : 1; lastTap = now; if (taps === 3) {
    developer = true;
    $('ideas-nav').hidden = false;
    toast('Developer options enabled.');
} }
$('version-button').onclick = unlockDeveloper;
$('version-button-about').onclick = unlockDeveloper;
for (const event of ['pointerdown', 'keydown', 'scroll'])
    document.addEventListener(event, () => { lastInteraction = Date.now(); }, { passive: true });
setInterval(() => { if (developer && Date.now() - lastInteraction > 30000) {
    developer = false;
    $('ideas-nav').hidden = true;
    if (view === 'ideas')
        navigate('about');
} }, 1000);
setInterval(() => { if (document.visibilityState === 'visible')
    void refresh(); }, 3000);
window.addEventListener('online', () => { $('offline').hidden = true; void refresh(); });
window.addEventListener('offline', () => { $('offline').hidden = false; connected(false); });
$('offline').hidden = navigator.onLine;
renderJobs();
let pendingWorker = null;
if ('serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/sw.js').then(reg => {
        const offer = () => { pendingWorker = reg.waiting; if (pendingWorker) {
            $('update-banner').hidden = false;
            void workerRelease(pendingWorker).then(data => renderRelease($('update-notes'), data)).catch(() => { $('update-notes').textContent = 'Version details unavailable. Review About Fetch before reloading.'; });
        } };
        offer();
        reg.addEventListener('updatefound', () => { const worker = reg.installing; worker?.addEventListener('statechange', () => { if (worker.state === 'installed' && navigator.serviceWorker.controller)
            offer(); }); });
    }).catch(() => toast('Offline support could not be registered in this browser.'));
}
$('apply-update').onclick = () => { if (!confirm('Reload Fetch now? Finish or export unsaved form entries first.'))
    return; pendingWorker?.postMessage({ type: 'ACTIVATE' }); };
navigator.serviceWorker?.addEventListener('controllerchange', () => { if (pendingWorker)
    location.reload(); });
let install = null;
window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); install = event; $('install-button').hidden = false; });
$('install-button').onclick = () => { void install?.prompt(); };
function workerRelease(worker) { return new Promise((resolve, reject) => { const channel = new MessageChannel(); const timer = setTimeout(() => reject(new Error('Release details unavailable')), 3000); channel.port1.onmessage = e => { clearTimeout(timer); resolve(e.data); }; worker.postMessage({ type: 'RELEASE_METADATA' }, [channel.port2]); }); }
function renderRelease(container, data) { container.replaceChildren(); container.append(node('h3', `Fetch ${data.version}`)); const icons = { 'server.rack': '▤', 'folder': '▣', 'arrow.down.circle': '↓' }; for (const item of data.highlights ?? [])
    container.append(node('p', `${icons[item.icon] ?? '✦'} ${item.text}`)); const details = node('details'); details.append(node('summary', 'Fixes & Improvements')); for (const text of data.fixes ?? [])
    details.append(node('p', text)); container.append(details); }
if ('serviceWorker' in navigator) {
    void navigator.serviceWorker.ready.then(reg => reg.active ? workerRelease(reg.active) : null).then(data => { if (!data)
        return; const previous = localStorage.getItem('fetch.lastWebBuild'); localStorage.setItem('fetch.lastWebBuild', data.webBuild); if (previous && previous !== data.webBuild) {
        renderRelease($('whatsnew-notes'), data);
        if (!$('workspace').hidden)
            $('whatsnew-dialog').showModal();
    } }).catch(() => { });
}
$('source-button').onclick = async () => { try {
    if (!token)
        throw new Error('Connect before downloading this server’s corresponding source.');
    const response = await fetch('/api/v1/source', { headers: sessionHeaders(), cache: 'no-store' });
    if (!response.ok)
        throw new Error('The server administrator has not prepared a source archive for this revision.');
    const url = URL.createObjectURL(await response.blob());
    const link = node('a');
    link.href = url;
    link.download = 'Fetch-corresponding-source.tar.gz';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}
catch (error) {
    toast(error.message);
} };
function localPreset() {
    const value = $('default-preset').value;
    return value === 'audio' || value === 'best' ? value : 'compatible';
}
const presetPreference = $('default-preset');
try {
    const saved = localStorage.getItem('fetch.default-preset');
    if (saved === 'compatible' || saved === 'best' || saved === 'audio')
        presetPreference.value = saved;
}
catch { /* Storage may be unavailable. */ }
presetPreference.addEventListener('change', () => {
    try {
        localStorage.setItem('fetch.default-preset', localPreset());
    }
    catch {
        toast('This preference will last until this page closes.');
    }
    if (token && account.settings && !account.reconnect)
        void saveAccountPreset().catch(e => toast(e.message));
});
function renderAccountHistory() {
    $('account-history').hidden = !account.history || !!account.reconnect;
    $('account-history-actions').replaceChildren(button('Sync history', async () => { await syncHistory(); }), ...(historyCursor ? [button('Load more', async () => { await syncHistory(historyCursor); })] : []));
    const rows = [...accountRecords.values()].sort((left, right) => right.created - left.created);
    $('account-history-records').replaceChildren(...rows.map(record => node('li', `${record.title} · ${new Date(record.created * 1000).toLocaleDateString()} · ${bytes(record.size)}${record.state ? ' · ' + record.state : ''}`)));
}
async function syncHistory(cursor, quiet = false) {
    const session = token;
    const result = await api(`${accountPath}/history`, 'POST', { cursor });
    if (token !== session || !account.history)
        return false;
    if (!cursor)
        accountRecords.clear();
    for (const record of result.records)
        accountRecords.set(record.id, record);
    historyCursor = result.cursor;
    renderAccountHistory();
    if (result.more_to_sync && !quiet)
        toast('Some earlier downloads remain. Choose Sync history again to continue.');
    return result.more_to_sync;
}
function resetAccount() {
    clearTimeout(pollTimer);
    pendingBrowser?.close();
    pendingBrowser = null;
    attempt = null;
    account = { linked: false };
    lastHistorySync = 0;
    pictureVersion++;
    if (accountPhoto)
        URL.revokeObjectURL(accountPhoto);
    accountPhoto = undefined;
    lastPresetSync = 0;
    lastFileBackup = 0;
    lastAccountRefresh = 0;
    presetSyncCursor = undefined;
    accountRecords.clear();
    historyCursor = undefined;
    renderAccount();
}
async function refreshAccount() {
    const session = token;
    lastAccountRefresh = Date.now();
    const value = await api(accountPath);
    if (token !== session)
        return;
    if (!value.history) {
        accountRecords.clear();
        historyCursor = undefined;
    }
    const hadHistory = account.history;
    const changedProfile = account.username !== value.username || account.has_picture !== value.has_picture;
    account = value;
    if (!attempt)
        renderAccount();
    if (changedProfile)
        void showAccountPicture();
    if (value.history && !hadHistory)
        void syncAccountHistory();
    if (account.settings && !account.reconnect) {
        void restoreAccountPreset();
        void syncAccountPresets();
    }
    void backUpAccountFile();
    renderJobs();
}
async function startAccountLink(files) {
    // Open synchronously from the click so the browser can permit the new tab.
    const opened = window.open('about:blank', '_blank');
    if (!opened)
        throw new Error('Allow the sign-in tab and try again.');
    const browser = opened;
    browser.opener = null;
    const session = token;
    let link;
    try {
        link = await api(`${accountPath}/link`, 'POST', { files });
        const url = new URL(link.url);
        if (url.origin !== location.origin || !url.pathname.startsWith('/api/v1/account/xcenter/open/') || token !== session) {
            throw new Error('This sign-in link is unavailable.');
        }
        browser.location.replace(url);
    }
    catch (error) {
        browser.close();
        throw error;
    }
    pendingBrowser = browser;
    attempt = link.id;
    $('account-status').textContent = 'Finish signing in in the X-Center ID tab.';
    const cancel = button('Cancel connection', async () => {
        await api(`${accountPath}/link/${link.id}`, 'DELETE');
        clearTimeout(pollTimer);
        browser.close();
        attempt = null;
        pendingBrowser = null;
        renderAccount();
    });
    $('account-actions').replaceChildren(cancel);
    const deadline = Date.now() + 600_000;
    async function poll() {
        if (attempt !== link.id || token !== session)
            return;
        try {
            const result = await api(`${accountPath}/link/${link.id}`);
            if (attempt !== link.id || token !== session)
                return;
            if (result.state === 'ready') {
                $('account-status').textContent = `Connect as ${result.name}?`;
                $('account-actions').prepend(button('Confirm connection', async () => {
                    await api(`${accountPath}/link/${link.id}`, 'POST');
                    attempt = null;
                    pendingBrowser = null;
                    accountRecords.clear();
                    historyCursor = undefined;
                    browser.close();
                    await refreshAccount();
                }, 'button primary'));
                return;
            }
            if (result.state === 'failed' || Date.now() > deadline || browser.closed)
                throw new Error('X-Center ID sign-in ended. Try again.');
            pollTimer = setTimeout(() => void poll(), 1600);
        }
        catch (error) {
            if (attempt !== link.id)
                return;
            attempt = null;
            pendingBrowser = null;
            browser.close();
            renderAccount();
            toast(error.message);
        }
    }
    void poll();
}
async function saveAccountPreset() {
    const session = token;
    const preset = localPreset();
    const record = await api(`${accountPath}/preferences`);
    if (token !== session || !account.settings || preset !== localPreset())
        return;
    const preferences = { ...(record.preferences ?? { wifi_only: false, automatic_updates: true }), default_preset: preset };
    await api(`${accountPath}/preferences`, 'PUT', { revision: record.revision, preferences });
}
async function restoreAccountPreset() {
    const session = token;
    try {
        const snapshot = await api(`${accountPath}/preferences`);
        if (token !== session || !account.settings)
            return;
        if (!snapshot.preferences) {
            await saveAccountPreset();
            return;
        }
        presetPreference.value = snapshot.preferences.default_preset;
        localStorage.setItem('fetch.default-preset', localPreset());
    }
    catch { /* Keep the local preference when account storage is unavailable. */ }
}
async function backUpAccountFile() {
    if (!account.files || account.reconnect || backingUpFile || Date.now() - lastFileBackup < 60_000)
        return;
    backingUpFile = true;
    lastFileBackup = Date.now();
    try {
        await api(`${accountPath}/file-backup`, 'POST');
    }
    catch (error) {
        if (account.files && token)
            toast(error.message);
    }
    finally {
        backingUpFile = false;
    }
}
async function syncAccountPresets() {
    if (!account.settings || account.reconnect || Date.now() - lastPresetSync < 60000)
        return;
    lastPresetSync = Date.now();
    const session = token;
    try {
        for (let batch = 0; batch < 4 && account.settings && token === session; batch++) {
            const page = await api(`${accountPath}/presets`, 'POST', { cursor: presetSyncCursor });
            if (token !== session)
                break;
            presetSyncCursor = page.more_to_sync ? undefined : page.cursor;
            if (!presetSyncCursor && !page.more_to_sync)
                break;
        }
    }
    catch { /* Retain current presets and retry on the next refresh. */ }
}
async function syncAccountHistory() {
    if (!account.history || account.reconnect || syncInFlight || Date.now() - lastHistorySync < 60000)
        return;
    syncInFlight = true;
    lastHistorySync = Date.now();
    const session = token;
    try {
        for (let batch = 0; batch < 4 && token === session && account.history; batch++) {
            if (!await syncHistory(undefined, true))
                break;
        }
    }
    catch { /* The local history remains available and the next refresh can retry. */ }
    finally {
        syncInFlight = false;
    }
}
async function showAccountPicture() {
    const version = ++pictureVersion;
    if (accountPhoto)
        URL.revokeObjectURL(accountPhoto);
    accountPhoto = undefined;
    if (!account.linked || !account.has_picture)
        return;
    try {
        const photo = await api(`${accountPath}/photo`);
        if (version !== pictureVersion || !['image/png', 'image/jpeg', 'image/webp'].includes(photo.type))
            return;
        const data = Uint8Array.from(atob(photo.content), char => char.charCodeAt(0));
        accountPhoto = URL.createObjectURL(new Blob([data], { type: photo.type }));
        renderAccount();
    }
    catch { /* The account name and username remain visible. */ }
}
function renderAccount() {
    const overview = $('account-overview');
    if (account.client_id && overview.getAttribute('client-id') !== account.client_id)
        overview.setAttribute('client-id', account.client_id);
    overview.signIn = async () => {
        if (xcenterOnly)
            await startManagedSignIn();
        else if (token)
            await startAccountLink(false);
        else
            $('login-dialog').showModal();
    };
    overview.signOut = async () => {
        await api('auth/logout', 'POST');
        token = '';
        jobs = [];
        resetAccount();
        connected(false);
        renderJobs();
    };
    overview.profile = account.linked ? {
        name: [account.given_name, account.family_name].filter(Boolean).join(' ') || account.name || 'X-Center ID',
        username: account.username || '',
        picture: accountPhoto,
    } : null;
    $('account-sync').hidden = !account.can_sync || !!account.reconnect;
    $('account-status').textContent = account.reconnect
        ? 'Reconnect your account to continue syncing.'
        : account.linked && !account.stays_signed_in ? 'This session only' : '';
    const actions = $('account-actions');
    actions.replaceChildren();
    if (token) {
        if (account.linked && (account.reconnect || !account.can_sync))
            actions.append(button(account.linked ? 'Reconnect X-Center ID' : 'Connect X-Center ID', () => startAccountLink(!!account.can_save_files), 'button primary'));
        if (account.linked && !account.can_save_files && !account.reconnect)
            actions.append(button('Enable saving to Files', () => startAccountLink(true)));
        if (account.linked && !xcenterOnly)
            actions.append(button('Disconnect', async () => {
                await api(accountPath, 'DELETE');
                if (token === restoredSession) {
                    token = '';
                    jobs = [];
                    connected(false);
                }
                resetAccount();
                renderJobs();
            }));
    }
    input('sync-settings').checked = !!account.settings;
    input('sync-history').checked = !!account.history;
    input('sync-files').checked = !!account.files;
    $('settings-sync-actions').replaceChildren();
    if (account.settings) {
        $('settings-sync-actions').append(button('Use account settings', async () => {
            const record = await api(`${accountPath}/preferences`);
            if (!record.preferences) {
                toast('No settings are saved to this account yet.');
                return;
            }
            presetPreference.value = record.preferences.default_preset;
            try {
                localStorage.setItem('fetch.default-preset', localPreset());
            }
            catch { /* Keep the value for this page. */ }
            toast('Account settings applied.');
        }), button('Save settings to account', async () => {
            const record = await api(`${accountPath}/preferences`);
            const preferences = { ...(record.preferences ?? { wifi_only: false, automatic_updates: true }), default_preset: localPreset() };
            await api(`${accountPath}/preferences`, 'PUT', { revision: record.revision, preferences });
            toast('Settings saved to account.');
        }));
    }
    renderAccountHistory();
}
for (const id of ['sync-settings', 'sync-history', 'sync-files'])
    input(id).addEventListener('change', async () => {
        const settings = input('sync-settings');
        const history = input('sync-history');
        const files = input('sync-files');
        const controls = [settings, history, files];
        controls.forEach(control => { control.disabled = true; });
        try {
            await api(`${accountPath}/choices`, 'PUT', { settings: settings.checked, history: history.checked, files: files.checked });
            await refreshAccount();
        }
        catch (error) {
            renderAccount();
            toast(error.message);
        }
        finally {
            controls.forEach(control => { control.disabled = false; });
        }
    });
async function startManagedSignIn() {
    const opened = window.open('about:blank', '_blank');
    if (!opened)
        throw new Error('Allow the X-Center ID sign-in tab and try again.');
    opened.opener = null;
    const trigger = $('session-button');
    trigger.disabled = true;
    try {
        const base = `/api/v1/${accountPath}/signin`;
        const start = await fetch(base, { method: 'POST', cache: 'no-store' });
        if (!start.ok)
            throw new Error('Could not start X-Center ID sign-in.');
        const link = await start.json();
        const url = new URL(link.url);
        if (url.origin !== location.origin || !url.pathname.startsWith('/api/v1/account/xcenter/open/')) {
            throw new Error('The sign-in address is unavailable.');
        }
        opened.location.replace(url);
        const deadline = Date.now() + 600_000;
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 1500));
            const response = await fetch(`${base}/${encodeURIComponent(link.id)}`, {
                method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fetch-Web': '1' },
                body: JSON.stringify({ proof: link.proof }), cache: 'no-store',
            });
            if (!response.ok)
                break;
            const result = await response.json();
            if (result.state === 'denied')
                throw new Error('This private Fetch server is linked to a different X-Center ID. Sign in with the account registered for Fetch.');
            if (result.state === 'ready') {
                token = restoredSession;
                await refresh();
                await refreshAccount();
                return;
            }
            if (result.state === 'failed' || opened.closed)
                break;
        }
        throw new Error('X-Center ID sign-in ended. Try again.');
    }
    finally {
        opened.close();
        trigger.disabled = false;
    }
}
void fetch(`/api/v1/${accountPath}/sign-in-mode`, { cache: 'no-store' })
    .then(response => {
    if (!response.ok)
        throw new Error('Sign-in mode unavailable');
    return response.json();
})
    .then((mode) => {
    signInModeReady = true;
    xcenterOnly = mode.xcenter_only === true;
    if (xcenterOnly)
        connected(!!token);
}).catch(() => { });
void fetch(`/api/v1/${accountPath}/available`, { cache: 'no-store' })
    .then(async (response) => { if (response.ok)
    accountAvailable = (await response.json()).available === true; })
    .then(async () => {
    $('account-nav').hidden = !accountAvailable;
    $('session-button').hidden = view === 'settings' && accountAvailable;
    renderAccount();
    if (!accountAvailable)
        return;
    if (!token) {
        const response = await fetch('/api/v1/auth/session', { headers: sessionHeaders(), cache: 'no-store' });
        if (!response.ok || token)
            return;
        token = restoredSession;
        await refresh();
    }
    if (token)
        await refreshAccount();
})
    .catch(() => { });
