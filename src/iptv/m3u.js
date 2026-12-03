// M3U / M3U8 playlist parser (the "extended M3U" format IPTV players use).
//
//   #EXTM3U url-tvg="https://example.com/guide.xml"
//   #EXTINF:-1 tvg-id="News1.us" tvg-logo="https://..." group-title="News",News 1
//   #EXTVLCOPT:http-referrer=https://example.com/
//   https://example.com/news1.m3u8

const ATTR_RE = /([\w-]+)="([^"]*)"/g;

function attrs(text) {
  const out = {};
  for (const m of text.matchAll(ATTR_RE)) out[m[1].toLowerCase()] = m[2];
  return out;
}

// Split "#EXTINF:-1 a="b" c="d,e",Name" into attributes and the name, allowing
// commas inside quoted attribute values.
function splitExtinf(line) {
  const body = line.replace(/^#EXTINF:/i, '');
  let inQuote = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ',' && !inQuote) return { attrText: body.slice(0, i), name: body.slice(i + 1).trim() };
  }
  return { attrText: body, name: '' };
}

function parseM3U(text) {
  const lines = String(text || '').replace(/^﻿/, '').split(/\r?\n/);
  const header = { epgUrl: null };
  const entries = [];
  let cur = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXTM3U/i.test(line)) {
      const a = attrs(line);
      header.epgUrl = (a['url-tvg'] || a['x-tvg-url'] || '').split(',')[0].trim() || null;
    } else if (/^#EXTINF:/i.test(line)) {
      const { attrText, name } = splitExtinf(line);
      const a = attrs(attrText);
      cur = {
        name: name || a['tvg-name'] || '',
        tvgId: a['tvg-id'] || '',
        logo: a['tvg-logo'] || '',
        group: (a['group-title'] || '').split(';')[0].trim(),
        userAgent: a['user-agent'] || a['http-user-agent'] || '',
        referrer: a['http-referrer'] || a['referrer'] || '',
      };
    } else if (/^#EXTVLCOPT:/i.test(line) && cur) {
      const m = line.match(/^#EXTVLCOPT:([\w-]+)=(.*)$/i);
      if (m && /^http-referr?er$/i.test(m[1])) cur.referrer = m[2].trim();
      if (m && /^http-user-agent$/i.test(m[1])) cur.userAgent = m[2].trim();
    } else if (/^#EXTGRP:/i.test(line) && cur && !cur.group) {
      cur.group = line.slice(8).trim();
    } else if (!line.startsWith('#')) {
      // A stream address. Only web addresses are kept (no local files or rtmp).
      if (/^https?:\/\//i.test(line)) {
        const e = cur || { name: '', tvgId: '', logo: '', group: '', userAgent: '', referrer: '' };
        // Kodi style "url|User-Agent=...&Referer=..."
        const [url, opts] = line.split('|');
        if (opts) {
          for (const kv of opts.split('&')) {
            const [k, v = ''] = kv.split('=');
            if (/^user-agent$/i.test(k)) e.userAgent = decodeURIComponent(v);
            if (/^referr?er$/i.test(k)) e.referrer = decodeURIComponent(v);
          }
        }
        e.url = url;
        if (!e.name) e.name = url.replace(/^https?:\/\//, '').split(/[/?]/)[0];
        entries.push(e);
      }
      cur = null;
    }
  }
  return { ...header, entries };
}

module.exports = { parseM3U };
