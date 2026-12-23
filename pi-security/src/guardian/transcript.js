// Adapted from @mzwing/pi-permission-auto-review 1.0.2 (MIT).
import { approximateTokens, jsonBytes, serializeUnknown, truncateToFit } from './text.js';
import { decodeSession } from './session.js';
const MAX_RECENT_UNTRUSTED_ENTRIES = 40;
const TRANSCRIPT_TOKENS = {
    message: 10_000,
    tool: 10_000
};
const ENTRY_TOKENS = {
    message: 2_000,
    tool: 1_000
};
function transcriptEntries(event) {
    const { index } = event;
    switch(event.kind){
        case 'user':
            return [
                {
                    index,
                    kind: 'user',
                    label: 'user',
                    text: event.text
                }
            ];
        case 'assistant':
            return [
                {
                    index,
                    kind: 'assistant',
                    label: 'assistant',
                    text: event.text
                }
            ];
        case 'toolCall':
            return [
                {
                    index,
                    kind: 'tool',
                    label: `tool:${event.name}`,
                    text: serializeUnknown(event.input)
                }
            ];
        case 'toolResult':
            return event.text ? [
                {
                    index,
                    kind: 'tool',
                    label: `tool:${event.name}${event.isError ? ' (error)' : ''}`,
                    text: event.text
                }
            ] : [];
        case 'interaction':
            return [
                {
                    index,
                    kind: 'user_interaction',
                    label: `user_interaction:${event.name}`,
                    text: JSON.stringify(event.answers)
                }
            ];
        case 'userBash':
            if (event.excluded) return [];
            return [
                {
                    index,
                    kind: 'tool',
                    label: 'tool:user-bash',
                    text: `${event.command}\n${event.output}`
                }
            ];
        case 'note':
            return [
                {
                    index,
                    kind: 'assistant',
                    label: event.label,
                    text: event.text
                }
            ];
    }
}
function renderEntry(entry) {
    return JSON.stringify({
        index: entry.index,
        source: entry.kind,
        label: entry.label,
        content: entry.text
    });
}
function pool(entry) {
    return entry.kind === 'tool' ? 'tool' : 'message';
}
function pretruncate(entry) {
    const text = truncateToFit(entry.text, ENTRY_TOKENS[pool(entry)] * 4, (candidate)=>renderEntry({
            ...entry,
            text: candidate
        }));
    return text === entry.text ? entry : {
        ...entry,
        text,
        truncated: true
    };
}
function isTrusted(entry) {
    return entry.kind === 'user' || entry.kind === 'user_interaction';
}
export function renderTranscript(sessionEntries, from = 0) {
    const all = decodeSession(sessionEntries).filter((event)=>event.index >= from).flatMap(transcriptEntries).map(pretruncate);
    const trusted = all.filter(isTrusted);
    const selected = new Set();
    const used = {
        message: 0,
        tool: 0
    };
    const take = (entry, force = false)=>{
        const tokens = approximateTokens(renderEntry(entry));
        if (!force && used[pool(entry)] + tokens > TRANSCRIPT_TOKENS[pool(entry)]) {
            return false;
        }
        used[pool(entry)] += tokens;
        selected.add(entry);
        return true;
    };
    for (const anchor of [
        trusted[0],
        trusted.at(-1)
    ]){
        if (anchor !== undefined && !selected.has(anchor)) {
            take(anchor, true);
        }
    }
    for (const entry of trusted.toReversed()){
        if (!selected.has(entry)) {
            take(entry);
        }
    }
    let untrustedRetained = 0;
    for (const entry of all.toReversed()){
        if (!isTrusted(entry) && untrustedRetained < MAX_RECENT_UNTRUSTED_ENTRIES && take(entry)) {
            untrustedRetained += 1;
        }
    }
    const retained = all.filter((entry)=>selected.has(entry));
    const tally = (kind)=>{
        const matches = (entry)=>kind === undefined || entry.kind === kind;
        const kept = retained.filter(matches);
        return {
            retained: kept.length,
            omitted: all.filter(matches).length - kept.length,
            truncated: kept.filter((entry)=>entry.truncated === true).length
        };
    };
    const total = tally();
    const user = tally('user');
    const interaction = tally('user_interaction');
    const latest = trusted.at(-1);
    return {
        entries: retained.map(renderEntry),
        stats: {
            transcriptEntriesRetained: total.retained,
            transcriptEntriesOmitted: total.omitted,
            transcriptEntriesTruncated: total.truncated,
            directUserEntriesRetained: user.retained,
            directUserEntriesOmitted: user.omitted,
            directUserEntriesTruncated: user.truncated,
            userInteractionEntriesRetained: interaction.retained,
            userInteractionEntriesOmitted: interaction.omitted,
            userInteractionEntriesTruncated: interaction.truncated,
            latestTrustedEntryRetained: latest !== undefined && selected.has(latest)
        }
    };
}

export function evidenceLines(branch, from = 0) {
  const { entries, stats } = renderTranscript(branch, from);
  if (stats.transcriptEntriesOmitted) entries.push(JSON.stringify({ source: 'metadata', omittedEntries: stats.transcriptEntriesOmitted }));
  return entries;
}

export function fitEvidence(evidence, limit) {
  if (jsonBytes(evidence) <= limit) return evidence;
  // These outer records come from the trusted transcript decoder. Never take
  // a `source` or omission count from the text *inside* a record.
  const records = evidence.filter(r => r.source !== 'metadata');
  const omitted = evidence.find(r => r.source === 'metadata')?.omittedEntries ?? 0;
  const marker = n => ({ source: 'metadata', omittedEntries: n });
  const keep = new Set(records.filter(r => r.source === 'user' || r.source === 'user_interaction'));
  let room = limit - jsonBytes([...keep, marker(omitted + records.length)]);
  for (const record of records.toReversed()) {
    if (keep.has(record)) continue;
    const cost = jsonBytes(record) + 1; // includes its comma
    if (cost <= room) { keep.add(record); room -= cost; }
  }
  if (keep.size === records.length) return evidence;
  return [...records.filter(r => keep.has(r)), marker(omitted + records.length - keep.size)];
}
