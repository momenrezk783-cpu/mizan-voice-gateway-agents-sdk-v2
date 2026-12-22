// Focused verification for the Telegram public-preview parser.
// Fixtures mirror the anonymous t.me HTML structure; they are synthetic and
// contain no real user data. No network is used.
//
// Run: node --test tests/telegram-public-osint.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTarget, parseProfilePage, parseChannelFeed, collectFeed } from '../tools/osint/telegram-public.mjs';

const CHANNEL_PAGE = `<html><head>
<meta property="og:title" content="Example News" />
<meta property="og:description" content="Public updates." />
</head><body>
<div class="tgme_page">
  <div class="tgme_page_photo"><img class="tgme_page_photo_image" src="https://cdn.example.test/photo.jpg" /></div>
  <div class="tgme_page_title"><span dir="auto">Example News ✔</span></div>
  <div class="tgme_page_extra">12 345 subscribers</div>
  <div class="tgme_page_description">Public updates &amp; news.</div>
</div></body></html>`;

const GENERIC_PAGE = `<html><head><title>Telegram: Contact @someone</title></head><body>
<div class="tgme_page">
  <div class="tgme_page_title"><span dir="auto">Telegram: Contact @someone</span></div>
  <div class="tgme_page_description">If you have Telegram, you can contact @someone right away.</div>
</div></body></html>`;

const FEED_PAGE = `<html><body>
<div class="tgme_widget_message text_not_supported_wrap js-widget_message" data-post="examplenews/44">
  <div class="tgme_widget_message_author"><a class="tgme_widget_message_owner_name" href="https://t.me/examplenews">Example News</a></div>
  <a class="tgme_widget_message_photo_wrap 1 2" href="https://t.me/examplenews/44" style="width:800px;background-image:url('https://cdn.example.test/p1.jpg')"></a>
  <a class="tgme_widget_message_link_preview" href="https://example.test/story">
    <div class="link_preview_site_name accent_color" dir="auto">Example</div>
    <div class="link_preview_title" dir="auto">A story</div>
    <div class="link_preview_description" dir="auto">What happened</div>
    <div class="link_preview_image" style="background-image:url('https://cdn.example.test/lp.jpg')"></div>
  </a>
  <div class="tgme_widget_message_text js-message_text" dir="auto">Read this</div>
  <div class="tgme_widget_message_footer"><a class="tgme_widget_message_date" href="https://t.me/examplenews/44"><time datetime="2026-12-20T08:00:00+00:00"></time></a>
  <span class="tgme_widget_message_views">2K</span></div>
</div>
<div class="tgme_widget_message text_not_supported_wrap js-widget_message" data-post="examplenews/43">
  <div class="tgme_widget_message_photo_wrap"></div>
  <div class="tgme_widget_message_video_player js-message_video_player"><video src="https://cdn.example.test/v.mp4"></video></div>
  <div class="tgme_widget_message_text js-message_text" dir="auto">Photo caption</div>
  <div class="tgme_widget_message_footer"><a class="tgme_widget_message_date" href="https://t.me/examplenews/43"><time datetime="2026-12-19T09:30:00+00:00"></time></a>
  <span class="tgme_widget_message_views">987</span></div>
</div>
<div class="tgme_widget_message text_not_supported_wrap js-widget_message" data-post="examplenews/42">
  <div class="tgme_widget_message_text js-message_text" dir="auto">First line<br />Second &amp; last</div>
  <div class="tgme_widget_message_footer"><a class="tgme_widget_message_date" href="https://t.me/examplenews/42"><time datetime="2026-12-18T10:00:00+00:00"></time></a>
  <span class="tgme_widget_message_views">1.2K</span></div>
</div>
<a class="tgme_widget_message_centered js-messages_more_wrap" data-before="42"></a>
</body></html>`;

test('targets accept @name, name and t.me URLs; reject anything else', () => {
  assert.deepEqual(parseTarget('@telegram'), { username: 'telegram', feed: false });
  assert.deepEqual(parseTarget('telegram'), { username: 'telegram', feed: false });
  assert.deepEqual(parseTarget('https://t.me/telegram'), { username: 'telegram', feed: false });
  assert.deepEqual(parseTarget('t.me/s/telegram'), { username: 'telegram', feed: true });
  for (const bad of ['', '@a', 'https://example.com/x', 'not a name', '01234567']) {
    assert.throws(() => parseTarget(bad), /username|required/u);
  }
});

test('a channel preview yields only the visible identity fields', () => {
  const profile = parseProfilePage(CHANNEL_PAGE, 'examplenews');
  assert.equal(profile.kind, 'channel');
  assert.equal(profile.title, 'Example News ✔');
  assert.equal(profile.counter.value, 12345);
  assert.equal(profile.counter.label, 'subscribers');
  assert.equal(profile.description, 'Public updates & news.');
  assert.equal(profile.photo, 'https://cdn.example.test/photo.jpg');
});

test('a page with no public profile is marked unknown, not invented', () => {
  const profile = parseProfilePage(GENERIC_PAGE, 'someone');
  assert.equal(profile.kind, 'unknown');
  assert.equal(profile.counter, null);
});

test('the public feed yields visible posts in order with every visible field', () => {
  const feed = parseChannelFeed(FEED_PAGE, 10);
  assert.equal(feed.posts.length, 3);
  assert.equal(feed.posts[0].id, 42);
  assert.equal(feed.posts[0].text, 'First line\nSecond & last');
  assert.equal(feed.posts[0].views, '1.2K');
  assert.deepEqual(feed.posts[1].media, ['photo', 'video']);
  assert.equal(feed.posts[1].video, 'https://cdn.example.test/v.mp4');
  assert.equal(feed.posts[1].url, 'https://t.me/examplenews/43');
  const rich = feed.posts[2];
  assert.equal(rich.author, 'Example News');
  assert.equal(rich.photo, 'https://cdn.example.test/p1.jpg');
  assert.equal(rich.linkPreview.url, 'https://example.test/story');
  assert.equal(rich.linkPreview.site, 'Example');
  assert.equal(rich.linkPreview.title, 'A story');
  assert.equal(rich.linkPreview.description, 'What happened');
  assert.equal(rich.linkPreview.image, 'https://cdn.example.test/lp.jpg');
  assert.equal(feed.olderBefore, 42);
});

test('collectFeed walks older pages and dedupes by post id', async () => {
  const page = (ids, before) => '<html><body>' + ids.map(id =>
    `<div class="tgme_widget_message js-widget_message" data-post="examplenews/${id}"><div class="tgme_widget_message_text">post ${id}</div></div>`).join('')
    + (before ? `<a class="tgme_widget_message_centered js-messages_more_wrap" data-before="${before}"></a>` : '') + '</body></html>';
  const pages = {
    'https://t.me/s/examplenews': page([44, 43, 42], 42),
    'https://t.me/s/examplenews?before=42': page([41, 40], null),
  };
  const fetched = [];
  const feed = await collectFeed('examplenews', 5, async url => { fetched.push(url); return pages[url]; });
  assert.deepEqual(feed.posts.map(post => post.id), [40, 41, 42, 43, 44]);
  assert.equal(fetched.length, 2);
  assert.equal(feed.olderBefore, null);
  const limited = await collectFeed('examplenews', 2, async url => pages[url]);
  assert.deepEqual(limited.posts.map(post => post.id), [43, 44]);
});

test('the post limit is respected', () => {
  assert.equal(parseChannelFeed(FEED_PAGE, 1).posts.length, 1);
});
