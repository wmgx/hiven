import assert from 'node:assert/strict'
import { cleanTrackedUrl } from '../src/kits/textTransforms/urlCleaning.ts'

// 1. Global tracking parameters & utm_* wildcard + preserving path escapes & fragment
{
  const res = cleanTrackedUrl('https://example.com/a%2Fb?utm_source=twitter&id=42&fbclid=xyz#sec-1')
  assert.equal(res.ok, true)
  assert.equal(res.changed, true)
  assert.equal(res.url, 'https://example.com/a%2Fb?id=42#sec-1')
  assert.deepEqual(res.removed, ['utm_source', 'fbclid'])
}

// 2. Percent-encoded parameter names & bare flags + no trailing '?' when all removed
{
  const res = cleanTrackedUrl('https://example.com/page?%75tm_source=mail&fbclid#top')
  assert.equal(res.ok, true)
  assert.equal(res.changed, true)
  assert.equal(res.url, 'https://example.com/page#top')
  assert.deepEqual(res.removed, ['utm_source', 'fbclid'])
}

// 3. Site-scoped rules: `si` removed on YouTube/Spotify, preserved on generic sites
{
  const yt = cleanTrackedUrl('https://youtu.be/abc123?si=sharetok&t=95')
  assert.equal(yt.url, 'https://youtu.be/abc123?t=95')
  assert.deepEqual(yt.removed, ['si'])

  const sp = cleanTrackedUrl('https://open.spotify.com/track/1?si=tok')
  assert.equal(sp.url, 'https://open.spotify.com/track/1')
  assert.deepEqual(sp.removed, ['si'])

  const other = cleanTrackedUrl('https://docs.example.org/search?si=42&q=hello')
  assert.equal(other.changed, false)
  assert.equal(other.url, 'https://docs.example.org/search?si=42&q=hello')
}

// 4. Site-scoped rules: `t` removed on X/Twitter, kept on YouTube
{
  const x = cleanTrackedUrl('https://x.com/user/status/123?s=20&t=abc&lang=en')
  assert.equal(x.url, 'https://x.com/user/status/123?lang=en')
  assert.deepEqual(x.removed, ['s', 't'])
}

// 5. Bilibili & Xiaohongshu Chinese ecosystem tracking cleanup
{
  const bili = cleanTrackedUrl('https://www.bilibili.com/video/BV1xx?spm_id_from=333.1007&p=2&vd_source=abc')
  assert.equal(bili.url, 'https://www.bilibili.com/video/BV1xx?p=2')
  assert.deepEqual(bili.removed, ['spm_id_from', 'vd_source'])
}

// 6. Delta custom rules (added + disabled)
{
  const res = cleanTrackedUrl('https://example.com/?utm_source=x&custom_track=1&keep=2', {
    added: { '': ['custom_track'] },
    disabled: { '': ['utm_source'] },
  })
  assert.equal(res.url, 'https://example.com/?utm_source=x&keep=2')
  assert.deepEqual(res.removed, ['custom_track'])
}

// 7. Invalid / non-http inputs fail cleanly
{
  assert.equal(cleanTrackedUrl('not a url').ok, false)
  assert.equal(cleanTrackedUrl('file:///tmp/a?utm_source=1').ok, false)
  assert.equal(cleanTrackedUrl('https://example.com/a b?utm_source=1').ok, false)
}

console.log('url cleaning checks passed')
