#!/usr/bin/env node
// ============================================================================
// Telegram public-preview OSINT (public data only)
// ============================================================================
// Reads ONLY what Telegram serves to an anonymous visitor: the public preview
// pages at t.me/<username> and t.me/s/<channel>. No account, no cookies, no
// login, no member enumeration, no private groups, no bypassing privacy
// settings. Respect Telegram's terms and rate limits when you use it.
//
// Usage:
//   node tools/osint/telegram-public.mjs <@name | name | https://t.me/name>
//     [--posts N] [--json] [--out FILE]
//
// Exit codes: 0 data found, 1 nothing public, 2 wrong call.

import https from 'node:https';
import fs from 'node:fs';

const MAX_BYTES = 2 * 1024 * 1024;
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/u;
const MIN_INTERVAL_MS = 1500;
let lastRequestAt = 0;

export function parseTarget(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('target required');
  let value = raw.trim();
  value = value.replace(/^https?:\/\/(?:www\.)?t\.me\//iu, '').replace(/^t\.me\//iu, '');
  value = value.replace(/^@/u, '').replace(/\/+$/u, '');
  const feed = value.match(/^(?:s\/)?([A-Za-z][A-Za-z0-9_]{3,31})$/u);
  if (!feed) throw new Error('not a public Telegram username');
  if (!USERNAME.test(feed[1])) throw new Error('not a public Telegram username');
  return { username: feed[1], feed: value.startsWith('s/') };
}

function get(url) {
  const wait = Math.max(0, lastRequestAt + MIN_INTERVAL_MS - Date.now());
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      lastRequestAt = Date.now();
      const req = https.request(url, {
        method: 'GET', agent: false, signal: AbortSignal.timeout(15000),
        headers: { 'User-Agent': 'MizanConsult-PublicTelegramPreview/1.0', 'Accept-Language': 'en' },
      }, res => {
        const status = res.statusCode || 0;
        if (status !== 200) { res.destroy(); reject(Object.assign(new Error('HTTP ' + status), { status })); return; }
        let size = 0; const parts = [];
        res.on('data', chunk => {
          size += chunk.length;
          if (size > MAX_BYTES) { res.destroy(Error('page too large')); return; }
          parts.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      });
      req.on('error', reject);
      req.end();
    }, wait);
  });
}

function decode(text) {
  return String(text)
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<[^>]+>/gu, '')
    .replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&quot;/gu, '"')
    .replace(/&#0?39;|&#x27;|&apos;/giu, "'").replace(/&nbsp;/gu, ' ')
    .replace(/&amp;/gu, '&').trim();
}

const attr = (html, property) =>
  html.match(new RegExp(`<meta[^>]+property="${property}"[^>]+content="([^"]*)"`, 'iu'))?.[1] ?? '';

/** Parse the public profile preview (channel, group, bot or user). */
export function parseProfilePage(html, username) {
  const title = decode(html.match(/<div class="tgme_page_title"[^>]*>([\s\S]*?)<\/div>/u)?.[1] ?? '') || attr(html, 'og:title');
  const extra = decode(html.match(/<div class="tgme_page_extra"[^>]*>([\s\S]*?)<\/div>/u)?.[1] ?? '');
  const description = decode(html.match(/<div class="tgme_page_description[^"]*"[^>]*>([\s\S]*?)<\/div>/u)?.[1] ?? '') || attr(html, 'og:description');
  const photo = html.match(/<img class="tgme_page_photo_image" src="([^"]+)"/u)?.[1] ?? attr(html, 'og:image') ?? '';
  const context = decode(html.match(/<a class="tgme_page_context_link"[^>]*>([\s\S]*?)<\/a>/u)?.[1] ?? '');
  const additional = decode(html.match(/<div class="tgme_page_additional"[^>]*>([\s\S]*?)<\/div>/u)?.[1] ?? '');
  if (!title) return null;
  const count = extra.match(/([\d\s,.]+)\s*(subscribers?|members?|monthly users?|online)/iu);
  const generic = /^Telegram:\s*Contact/iu.test(title) && !extra;
  return {
    kind: generic ? 'unknown' : /subscribers?/iu.test(extra) ? 'channel' : /members?/iu.test(extra) ? 'group' : /bot/iu.test(username) ? 'bot' : 'user',
    username, title, description,
    photo: /^https:\/\//u.test(photo) ? photo : '',
    counter: count ? { value: Number(count[1].replace(/[\s,.]/gu, '')), label: count[2].toLowerCase() } : null,
    visibleExtra: extra || null,
    ...(context && { context }),
    ...(additional && { additional }),
    url: 'https://t.me/' + username,
  };
}

/** Parse one public channel feed page (t.me/s/<channel>) into visible posts. */
export function parseChannelFeed(html, limit = 20) {
  const posts = [];
  const blocks = html.split(/<div class="tgme_widget_message[ "]/u).slice(1);
  for (const block of blocks) {
    if (posts.length >= limit) break;
    const post = block.match(/data-post="([A-Za-z0-9_]+)\/(\d+)"/u);
    if (!post) continue;
    const text = decode(block.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/u)?.[1] ?? '');
    const time = block.match(/<time datetime="([^"]+)"/u)?.[1] ?? '';
    const views = decode(block.match(/class="tgme_widget_message_views"[^>]*>([\s\S]*?)<\/span>/u)?.[1] ?? '');
    const author = decode(block.match(/class="tgme_widget_message_owner_name"[^>]*>([\s\S]*?)<\/a>/u)?.[1] ?? '');
    const signed = /tgme_widget_message_from_author/u.test(block);
    const media = ['photo', 'video', 'document', 'audio', 'voice', 'poll', 'location', 'sticker', 'roundvideo'].filter(kind =>
      new RegExp(`tgme_widget_message_${kind}`, 'iu').test(block));
    const photoUrl = block.match(/tgme_widget_message_photo_wrap[^>]*background-image:url\('([^']+)'\)/u)?.[1] ?? '';
    const videoUrl = block.match(/<video[^>]+src="([^"]+)"/u)?.[1] ?? '';
    const videoThumb = block.match(/tgme_widget_message_video_thumb[^>]*background-image:url\('([^']+)'\)/u)?.[1] ?? '';
    const preview = block.match(/<a class="tgme_widget_message_link_preview" href="([^"]+)"/u);
    const linkPreview = preview ? {
      url: preview[1],
      site: decode(block.match(/link_preview_site_name[^"]*"[^>]*>([\s\S]*?)<\/div>/u)?.[1] ?? ''),
      title: decode(block.match(/link_preview_title[^"]*"[^>]*>([\s\S]*?)<\/div>/u)?.[1] ?? ''),
      description: decode(block.match(/link_preview_description[^"]*"[^>]*>([\s\S]*?)<\/div>/u)?.[1] ?? ''),
      image: block.match(/link_preview_image[^"]*"[^>]*background-image:url\('([^']+)'\)/u)?.[1] ?? '',
    } : null;
    const replyTo = block.match(/class="tgme_widget_message_reply[^"]*"[^>]*href="([^"]+)"/u)?.[1] ?? '';
    posts.push({
      id: Number(post[2]), url: `https://t.me/${post[1]}/${post[2]}`, datetime: time, views,
      ...(author && { author }), ...(signed && { signed: true }),
      media: [...new Set(media)],
      ...(photoUrl && { photo: photoUrl }), ...(videoUrl && { video: videoUrl }), ...(videoThumb && { videoThumb }),
      ...(replyTo && { replyTo }), ...(linkPreview && { linkPreview }),
      text: text.slice(0, 4000),
    });
  }
  posts.reverse();
  const before = html.match(/data-before="(\d+)"/u)?.[1];
  return { posts, olderBefore: before ? Number(before) : null };
}

/** Walk the public feed page by page, oldest first, capped by limit. */
export async function collectFeed(username, limit, fetchPage = get) {
  const seen = new Map();
  let url = 'https://t.me/s/' + username;
  let olderBefore = null;
  for (let page = 0; page < 25 && seen.size < limit; page++) {
    const html = await fetchPage(url);
    const feed = parseChannelFeed(html, limit - seen.size);
    for (const post of feed.posts) seen.set(post.id, post);
    olderBefore = feed.olderBefore;
    if (!olderBefore || !feed.posts.length) break;
    url = 'https://t.me/s/' + username + '?before=' + olderBefore;
  }
  const posts = [...seen.values()].sort((a, b) => a.id - b.id);
  return { posts: posts.slice(-limit), olderBefore };
}

async function collect(target, postLimit, all) {
  const { username } = target;
  const profile = parseProfilePage(await get('https://t.me/' + username), username);
  let feed = { posts: [], olderBefore: null };
  try { feed = all ? await collectFeed(username, postLimit) : parseChannelFeed(await get('https://t.me/s/' + username), postLimit); }
  catch { /* not a public channel */ }
  if (!profile && !feed.posts.length) return null;
  return {
    query: '@' + username,
    fetchedAt: new Date().toISOString(),
    source: 'Public Telegram preview (anonymous, no account)',
    profile,
    posts: feed.posts,
    olderBefore: feed.olderBefore,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const target = args.find(arg => !arg.startsWith('--'));
  const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  if (!target) { console.error('usage: telegram-public.mjs <@name|name|t.me/name> [--posts N] [--all] [--json] [--out FILE]'); process.exit(2); }
  const parsed = parseTarget(target);
  const all = args.includes('--all');
  const requested = Number(option('--posts')) || (all ? 100 : 20);
  const limit = Math.max(1, Math.min(all ? 500 : 50, requested));
  const data = await collect(parsed, limit, all);
  if (!data) { console.log('Nothing public was found for @' + parsed.username); process.exit(1); }
  if (option('--out')) fs.writeFileSync(option('--out'), JSON.stringify(data, null, 2) + '\n');
  if (args.includes('--json')) { console.log(JSON.stringify(data, null, 2)); return; }
  const p = data.profile;
  console.log('@' + parsed.username + (p ? '  [' + p.kind + ']' : '  [feed only]'));
  if (p) {
    console.log('  title:       ' + p.title);
    if (p.counter) console.log('  visible:     ' + p.counter.value + ' ' + p.counter.label);
    if (p.context) console.log('  context:     ' + p.context);
    if (p.description) console.log('  description: ' + p.description.slice(0, 300));
    if (p.photo) console.log('  photo:       ' + p.photo.slice(0, 120) + '...');
  }
  if (data.posts.length) {
    console.log('  posts: ' + data.posts.length + ' (' + data.posts[0].datetime + ' → ' + data.posts[data.posts.length - 1].datetime + ')');
    for (const post of data.posts.slice(-5)) {
      const extras = [post.media.length ? 'media=' + post.media.join(',') : '', post.linkPreview ? 'link' : '', post.photo ? 'photo' : '', post.video ? 'video' : ''].filter(Boolean).join(' ');
      console.log('   - ' + post.datetime + '  views=' + (post.views || '-') + (extras ? '  ' + extras : '') + '  ' + post.text.replace(/\s+/gu, ' ').slice(0, 120));
    }
    if (data.olderBefore) console.log('  older available: use --all to walk back');
  }
  if (option('--out')) console.log('Full JSON written to ' + option('--out'));
}

if (import.meta.url === 'file://' + process.argv[1]) {
  main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exit(2); });
}
