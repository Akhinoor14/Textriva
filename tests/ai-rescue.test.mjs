// AI rescue: pages whose OCR is empty / garbage / rejected by the safety guard are read by the AI from the page IMAGE,
// with the neighbouring pages as context. Network is replaced by a fake fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { bootApp, addPages, tick } from './_app.mjs';

const KEY = 'AIza' + 'x'.repeat(35);
const MODELS = { models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] };
const reply = txt => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: txt }] }, finishReason: 'STOP' }] } });
const cutOff = txt => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: txt }] }, finishReason: 'MAX_TOKENS' }] } });
function mock(w, gen) {
  const calls = [];
  w.fetch = async (url, init) => {
    calls.push({ url, init });
    const r = /\/models\?/.test(url) ? { status: 200, body: MODELS } : gen(url, init, calls.filter(c => /generateContent/.test(c.url)).length);
    return { ok: r.status === 200, status: r.status, headers: { get: () => null }, json: async () => r.body };
  };
  return calls;
}
const isGen = c => /generateContent/.test(c.url);
function fakeImage(w) {
  w.createImageBitmap = async () => ({ width: 100, height: 100 });
  w.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
  w.HTMLCanvasElement.prototype.toBlob = function (cb) { cb(new w.Blob(['jpegbytes'], { type: 'image/jpeg' })); };
}
const GOOD = 'নিউটনের দ্বিতীয় সূত্র F = ma। এখানে m হলো বস্তুর ভর এবং a হলো তার ত্বরণ।';
const READ = 'গতির প্রথম সূত্র অনুযায়ী বাহ্যিক বল না থাকলে বস্তু স্থির বা সমবেগে চলে। ' + 'x'.repeat(40);

test('aiBadOcr: empty / tiny / noisy → bad; normal text and text-only pages → fine', async () => {
  const w = await bootApp(); const a = w.__app;
  addPages(w, ['', 'ab', GOOD, 'আ�বc���দ ঙ চ ছ জ ঝ ঞ ট ঠ ড ঢ', GOOD]);
  const P = a.state.pages;
  assert.deepEqual([0, 1, 2, 3, 4].map(i => a.aiBadOcr(P[i]).bad), [true, true, false, true, false]);
  P[0].txtOnly = true; assert.equal(a.aiBadOcr(P[0]).bad, false);
});

test('empty page: sent to the AI as an IMAGE with "read from image" prompt, page info and the previous page tail', async () => {
  const w = await bootApp(); const a = w.__app; fakeImage(w);
  const calls = mock(w, () => reply(READ));
  addPages(w, [GOOD, '', GOOD]); a.aiAddKey(KEY, 'k1', true);
  const r = await a.aiFixPage(a.state.pages[1], { useImage: false, math: 'unicode' }, 'x');
  assert.equal(r.ocr, true); assert.equal(r.withImage, true); assert.equal(r.after, READ);
  const b = JSON.parse(calls.filter(isGen)[0].init.body);
  const parts = b.contents[0].parts;
  assert.ok(parts.some(p => p.inlineData && p.inlineData.mimeType === 'image/jpeg'), 'image attached');
  assert.match(b.systemInstruction.parts[0].text, /READ THIS PAGE FROM THE IMAGE/);
  const txt = parts.at(-1).text;
  assert.match(txt, /Page 2 of 3/); assert.match(txt, /<previous_page_tail>\nনিউটনের/); assert.match(txt, /<next_page_head>\nনিউটনের/);
});

test('guard fallback: a "fix" that changes far too much is not dropped — the page is re-read from the image', async () => {
  const w = await bootApp(); const a = w.__app; fakeImage(w);
  const calls = mock(w, (u, i, n) => reply(n === 1 ? 'ছোট' : READ));
  addPages(w, [GOOD + ' ' + GOOD]); a.aiAddKey(KEY, 'k1', true);
  const r = await a.aiFixPage(a.state.pages[0], { useImage: true, math: 'unicode', verify: false }, 'x');
  assert.equal(calls.filter(isGen).length, 2); assert.equal(r.ocr, true); assert.equal(r.after, READ);
});

test('no image can be made → the old guard error is kept (nothing silently lost)', async () => {
  const w = await bootApp(); const a = w.__app;
  mock(w, () => reply('ছোট'));
  addPages(w, [GOOD + ' ' + GOOD]); a.aiAddKey(KEY, 'k1', true);
  await assert.rejects(() => a.aiFixPage(a.state.pages[0], { useImage: false, math: 'unicode', verify: false }, 'x'), e => e.code === 'guard');
});

test('sweep: a skipped (empty) page behind the reader and a garbage page are queued and fixed automatically', async () => {
  const w = await bootApp(); const a = w.__app; fakeImage(w);
  const calls = mock(w, () => reply(READ));
  addPages(w, [GOOD, '', GOOD, '�'.repeat(24), '']);
  a.aiAddKey(KEY, 'k1', true); a.state.current = 4;
  a.aiSweep();
  await tick(1500);
  const P = a.state.pages;
  assert.equal(P[1].text, READ); assert.equal(P[3].text, READ);
  assert.equal(P[0].text, GOOD); assert.equal(P[2].text, GOOD);
  assert.equal(P[4].text, '');
  assert.ok(calls.filter(isGen).length >= 2);
});

test('one-click AI OCR + fix processes missing pages and a later click retries only the skipped page', async () => {
  const w = await bootApp(); const a = w.__app; fakeImage(w);
  w.localStorage.setItem(a.LS_AI_OPTS, JSON.stringify({ certify: false, verify: false, useImage: false }));
  let generated = 0;
  const calls = mock(w, () => {
    generated++;
    return reply(generated === 1 ? 'x' : generated === 4 ? GOOD : READ);
  });
  addPages(w, [GOOD, GOOD, '', '�'.repeat(24)]);
  const [alreadyFixed, skipped, empty, garbage] = a.state.pages;
  alreadyFixed.aiFixedHash = a.hashStr(GOOD);
  skipped.blob = null;
  a.aiAddKey(KEY, 'k1', true);

  w.document.getElementById('aiFixBtn').click();
  await tick(1200);
  assert.equal(a.state.aiRun, null);
  assert.equal(skipped.text, GOOD, 'the safety guard leaves the failed page unchanged');
  assert.equal(empty.text, READ);
  assert.equal(garbage.text, READ);
  assert.equal(empty.status, 'done');
  assert.equal(garbage.status, 'done');
  assert.equal(calls.filter(isGen).length, 3, 'already-fixed pages are skipped');

  w.document.getElementById('aiFixBtn').click();
  await tick(300);
  assert.equal(a.state.aiRun, null);
  assert.equal(skipped.aiFixedHash, a.hashStr(GOOD), 'the remaining page is retried and marked complete');
  assert.equal(calls.filter(isGen).length, 4, 'the second click retries only the skipped page');
  w.close();
});

test('cut-off item at the page end: the next page head is sent (longer), the prompt allows finishing it, borrowed numbers are not "new numbers"', async () => {
  const w = await bootApp(); const a = w.__app;
  const P1 = 'প্রশ্ন ০৭। একটি বস্তুর ভর 5 kg। বল প্রয়োগ করলে ত্বরণ কত হবে?\n(a) 2 m/s²';
  const P2 = '(b) 4 m/s²\n(c) 9 m/s²\n(d) 12 m/s²\nপ্রশ্ন ০৮। ' + 'ক'.repeat(2000);
  const FIXED = 'প্রশ্ন ০৭। একটি বস্তুর ভর 5 kg। বল প্রয়োগ করলে ত্বরণ কত হবে?\n(a) 2 m/s²\n(b) 4 m/s²\n(c) 9 m/s²\n(d) 12 m/s²';
  const calls = mock(w, () => reply(FIXED));
  addPages(w, [P1, P2]); a.aiAddKey(KEY, 'k1', true);
  const r = await a.aiFixPage(a.state.pages[0], { useImage: false, math: 'unicode' }, 'x');
  assert.equal(r.after, FIXED);
  assert.deepEqual(Array.from(r.flags.added), []);           // 4, 9, 12 came from the next page head → not flagged
  assert.equal(r.reviewed, false); assert.equal(calls.filter(isGen).length, 1);
  const b = JSON.parse(calls.filter(isGen)[0].init.body);
  assert.match(b.systemInstruction.parts[0].text, /COMPLETING A CUT-OFF ITEM/);
  const head = b.contents[0].parts.at(-1).text.match(/<next_page_head>\n([\s\S]*?)\n<\/next_page_head>/)[1];
  assert.match(head, /\(b\) 4 m\/s²/); assert.ok(head.length > 1000 && head.length <= 1405);
});

test('AI text splitting stays bounded, preserves separators, and retries every subpart after a cut-off', async () => {
  const w = await bootApp(); const a = w.__app;
  const source = 'x'.repeat(2450) + ' ' + 'x'.repeat(3549) + ' ' + 'x'.repeat(989) + ' ' + 'x'.repeat(500);
  const pieces = a.aiSplit(source, 7000);
  assert.ok(pieces.every(p => p.text.length <= 7000));
  assert.equal(pieces.map(p => p.text + p.separatorAfter).join(''), source);
  addPages(w, [source]); a.aiAddKey(KEY, 'k1', true);
  const calls = mock(w, (url, init, n) => {
    if (n === 1) return cutOff('partial');
    const request = JSON.parse(init.body);
    const text = request.contents[0].parts.at(-1).text.match(/<ocr_text>\n([\s\S]*?)\n<\/ocr_text>/)[1];
    return reply(text);
  });
  const result = await a.aiFixPage(a.state.pages[0], { useImage: false, math: 'unicode' }, 'x');
  assert.equal(result.after, source, 'recursive subparts and their separators are all reassembled');
  assert.equal(calls.filter(isGen).length, 5);
  w.close();
});

test('truncated image OCR falls back to local OCR, then fixes the recovered text in bounded chunks', async () => {
  const w = await bootApp(); const a = w.__app; fakeImage(w);
  const source = ('বাংলা OCR লেখা এবং পৃষ্ঠার তথ্য। ').repeat(350).trim();
  addPages(w, ['']);
  a.ocrIO.recognize = async () => ({ text: source, confidence: 90 });
  a.aiAddKey(KEY, 'k1', true);
  const calls = mock(w, (url, init, n) => {
    if (n === 1) return cutOff('partial image response');
    const request = JSON.parse(init.body);
    const text = request.contents[0].parts.at(-1).text.match(/<ocr_text>\n([\s\S]*?)\n<\/ocr_text>/)[1];
    return reply(text);
  });
  const result = await a.aiFixPage(a.state.pages[0], { useImage: true, math: 'unicode' }, 'x');
  assert.equal(result.ocr, true);
  assert.equal(result.after, source);
  assert.equal(calls.filter(isGen).length, 3, 'one failed vision request and two text chunks');
  w.close();
});
