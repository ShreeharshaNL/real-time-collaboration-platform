function humanize(value) {
    const words = String(value).toLowerCase().replaceAll('_', ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
}

function timestamp(value) {
    const iso = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

const dialog = document.querySelector('#recordDetail');
const list = document.querySelector('#recordEntries');
const status = document.querySelector('#recordStatus');
const more = document.querySelector('#recordMore');
let recordId;
let nextOffset;
let pending;

async function loadEntries() {
    pending?.abort();
    const request = new AbortController();
    pending = request;
    more.disabled = true;
    status.textContent = 'Loading…';
    try {
        const token = localStorage.getItem('sync_jwt');
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        const response = await fetch(`/api/tasks/${encodeURIComponent(recordId)}/activity?offset=${nextOffset}`, {
            signal: request.signal,
            headers,
        });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (request.signal.aborted) return;
        for (const row of data.entries) {
            const item = document.createElement('li');
            const title = document.createElement('strong');
            const content = document.createElement('p');
            title.textContent = row.from_status ? humanize(row.from_status) + ' → ' + humanize(row.to_status) : 'Created in ' + humanize(row.to_status);
            content.textContent = timestamp(row.created_at);
            item.append(title, content);
            list.append(item);
        }
        nextOffset = data.nextOffset;
        more.hidden = nextOffset === null;
        more.textContent = 'Show more';
        status.textContent = list.children.length ? list.children.length + ' entries shown' : 'No activity recorded yet.';
    } catch {
        if (request.signal.aborted) return;
        status.textContent = 'Could not load this record.';
        more.hidden = false;
        more.textContent = 'Retry';
    } finally {
        if (pending === request) more.disabled = false;
    }
}

document.addEventListener('click', event => {
    const button = event.target.closest('[data-record]');
    if (!button) return;
    recordId = button.dataset.record;
    nextOffset = 0;
    list.replaceChildren();
    more.hidden = true;
    document.querySelector('#recordName').textContent = button.dataset.name;
    dialog.showModal();
    loadEntries();
});
dialog.addEventListener('close', () => pending?.abort());
more.addEventListener('click', loadEntries);
