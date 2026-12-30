// A playlist can list the same recording under a different album and video ID.
// Keep the original selection intact. Each playlist entry can satisfy one request.
function recording(row) {
  const clean = value => typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase() : '';
  const title = clean(row.title);
  const artists = row.artists?.map(artist => clean(artist.name)).sort();
  if (!title || !artists?.length || artists.includes('')) return;
  if (!/^(?:\d+:[0-5]\d|\d+):[0-5]\d$/.test(row.duration)) return;
  const seconds = row.duration.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  if (!Number.isSafeInteger(seconds) || !seconds) return;
  return { key: JSON.stringify([title, artists]), seconds, id: row.id };
}

export async function comparePlaylist(job, rows, details) {
  const sent = job.ids.slice(0, job.sent);
  const missing = new Set(sent);
  const seen = new Set();
  const other = new Map();
  const extraCopies = [];
  // Reserve every exact match before considering any substitute.
  for (const row of rows) {
    if (seen.has(row.id)) extraCopies.push(row);
    else if (!missing.delete(row.id)) other.set(row.id, row);
    seen.add(row.id);
  }
  const exact = sent.length - missing.size;
  let incomplete = 0, selected;
  if (missing.size && other.size) {
    const groups = new Map();
    function include(row, side) {
      const song = recording(row);
      if (!song) { incomplete++; return; }
      if (!groups.has(song.key)) groups.set(song.key, { saved: [], listed: [] });
      groups.get(song.key)[side].push(song);
    }
    selected = await details([...missing]);
    incomplete += missing.size - selected.length;
    for (const row of selected) include(row, 'saved');
    // Never count a later, unsent selection as a substitute and then send it again.
    const unsent = new Set(job.ids.slice(job.sent));
    for (const row of other.values()) if (!unsent.has(row.id)) include(row, 'listed');
    const shortestFirst = (a, b) => a.seconds - b.seconds;
    for (const { saved, listed } of groups.values()) {
      // Pair the shortest compatible durations first. An arbitrary choice
      // could take the only match available to a longer recording.
      saved.sort(shortestFirst);
      listed.sort(shortestFirst);
      let i = 0;
      for (const song of listed) {
        while (i < saved.length && saved[i].seconds < song.seconds - 15) i++;
        if (i < saved.length && saved[i].seconds <= song.seconds + 15) {
          missing.delete(saved[i++].id);
          other.delete(song.id);
        }
      }
    }
  }
  const checked = sent.filter(id => !missing.has(id));
  const substitutes = checked.length - exact;
  // Only a failed check needs names for the private log. A short playlist
  // that catches up on the next read needs no catalog lookup.
  async function recordDifferences(record) {
    const describe = row => (row.title ? '“' + row.title + '” ' : '') +
      (row.artists?.length ? 'by ' + row.artists.map(a => a.name).join(', ') + ' ' : '') + '(' + row.id + ')';
    if (missing.size) {
      const byId = new Map((selected ?? await details([...missing])).map(song => [song.id, song]));
      for (const id of missing) record('Missing song · ' + describe(byId.get(id) || {id}));
    }
    for (const song of other.values()) record('Unexpected song · ' + describe(song));
    for (const song of extraCopies) record('Extra copy · ' + describe(song));
  }
  return { checked, exact, substitutes, missing: missing.size, unexpected: other.size,
    duplicates: extraCopies.length, incomplete, allConfirmed: sent.slice(0, job.confirmed).every(id => !missing.has(id)),
    recordDifferences };
}
