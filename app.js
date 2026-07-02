/* 棚スキャンPWA本体。
 * 撮影 → JPEG圧縮 → IndexedDBキューに保存 → GAS受け口へPOST。
 * 圏外・失敗時はキューに残り、オンライン復帰時に自動再送する。
 * （キューはIndexedDBにBlobで持つ＝localStorageの容量制限を受けない）
 */
'use strict';

const $ = (id) => document.getElementById(id);
const LS = {
  endpoint: 'sedori.endpoint',
  token: 'sedori.token',
  store: 'sedori.store',
  sentDate: 'sedori.sentDate',
  sentCount: 'sedori.sentCount',
};
const MAX_EDGE = 3072;        // 背表紙の文字が読める解像度（実写真比較で2048→3072に引き上げ・+14%認識）
const JPEG_QUALITY = 0.85;

// ---- IndexedDBキュー ----
const DB_NAME = 'sedori0base';
const QUEUE_STORE = 'queue';

function openDB() {
  return new Promise((res, rej) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(QUEUE_STORE, { keyPath: 'id', autoIncrement: true });
    };
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

function tx(db, mode, fn) {
  return new Promise((res, rej) => {
    const t = db.transaction(QUEUE_STORE, mode);
    const out = fn(t.objectStore(QUEUE_STORE));
    t.oncomplete = () => res(out.result !== undefined ? out.result : out);
    t.onerror = () => rej(t.error);
  });
}

async function queueAdd(item) {
  const db = await openDB();
  return tx(db, 'readwrite', (s) => s.add(item));
}
async function queueAll() {
  const db = await openDB();
  return tx(db, 'readonly', (s) => s.getAll());
}
async function queueDelete(id) {
  const db = await openDB();
  return tx(db, 'readwrite', (s) => s.delete(id));
}

// ---- 設定 ----
function settings() {
  return {
    endpoint: localStorage.getItem(LS.endpoint) || '',
    token: localStorage.getItem(LS.token) || '',
  };
}

$('settingsBtn').onclick = () => {
  $('endpointInput').value = settings().endpoint;
  $('tokenInput').value = settings().token;
  $('settingsDialog').showModal();
};
$('saveSettings').onclick = () => {
  localStorage.setItem(LS.endpoint, $('endpointInput').value.trim());
  localStorage.setItem(LS.token, $('tokenInput').value.trim());
  $('settingsDialog').close();
  setStatus('設定を保存しました。「送信テスト」で疎通確認をおすすめします');
};
$('closeSettings').onclick = () => $('settingsDialog').close();

// 初回セットアップ時の疎通確認（写真なしのping。CORSで詰まる環境をここで検出する）
$('testSend').onclick = async () => {
  localStorage.setItem(LS.endpoint, $('endpointInput').value.trim());
  localStorage.setItem(LS.token, $('tokenInput').value.trim());
  $('testResult').textContent = '確認中…';
  const r = await postToGas({ ping: true }, true);
  if (r.ok && !r.opaque) {
    $('testResult').textContent = '✅ 疎通OK（応答も読めています）';
  } else if (r.ok && r.opaque) {
    $('testResult').textContent = '⚠️ 到達はしますが応答が読めません（CORS）。この状態では写真送信が完了扱いになりません。GASのデプロイ設定「アクセス: 全員」を確認し、正しくても直らない場合は環境の制約なので開発側に相談を（中継サーバー対応が必要）';
  } else {
    $('testResult').textContent = '❌ 失敗: ' + (r.error || 'URL・電波を確認してください');
  }
};

$('storeInput').value = localStorage.getItem(LS.store) || '';
$('storeInput').onchange = () => localStorage.setItem(LS.store, $('storeInput').value.trim());

// ---- 撮影 ----
$('shootBtn').onclick = (e) => {
  if (!settings().endpoint || !settings().token) {
    e.preventDefault();
    $('settingsBtn').click();
    setStatus('先に⚙️設定（受け口URLとトークン）を入れてください');
    return;
  }
  if (!$('storeInput').value.trim()) {
    e.preventDefault();
    setStatus('店舗名を入れてください');
    $('storeInput').focus();
  }
};

$('cameraInput').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  setStatus('圧縮中…');
  try {
    const blob = await compress(file);
    await queueAdd({
      store: $('storeInput').value.trim(),
      filename: String(Date.now()),
      mime: 'image/jpeg',
      blob,
      ts: Date.now(),
    });
    await renderQueue();
    flushQueue();
  } catch (err) {
    setStatus('保存エラー: ' + err.message);
  }
};

async function compress(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  return new Promise((res) => canvas.toBlob(res, 'image/jpeg', JPEG_QUALITY));
}

function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result.split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}

// ---- 送信 ----

/** GASへPOST。返り値 {ok, opaque?, error?}
 *  写真の本送信は「応答を読めて ok:true」のときだけ成功（キュー削除）。
 *  no-cors での到達確認は allowOpaque=true のping（送信テスト）専用。
 *  保存失敗が見えないまま成功扱いにすると写真を失うため、本送信では使わない。 */
async function postToGas(payload, allowOpaque = false) {
  const s = settings();
  const body = JSON.stringify({ token: s.token, ...payload });
  // Content-Type: text/plain にしてCORSプリフライトを回避（GASの定石）
  const opts = { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body };
  try {
    const res = await fetch(s.endpoint, opts);
    const json = await res.json();
    return json.ok ? { ok: true } : { ok: false, error: json.error || '不明' };
  } catch (err) {
    if (allowOpaque) {
      try {
        await fetch(s.endpoint, { ...opts, mode: 'no-cors' });
        return { ok: true, opaque: true };
      } catch {
        return { ok: false };
      }
    }
    return { ok: false, error: '応答を確認できません（圏外またはCORS）' };
  }
}

let flushing = false;
async function flushQueue() {
  if (flushing) return;
  flushing = true;
  try {
    let items = await queueAll();
    while (items.length > 0) {
      setStatus(`送信中… 残り${items.length}枚`);
      const item = items[0];
      const data = await blobToBase64(item.blob);
      const r = await postToGas({
        store: item.store, filename: item.filename, mime: item.mime, data,
      });
      if (!r.ok) {
        setStatus(`送信失敗（${r.error || '圏外?'}）。残り${items.length}枚は電波復帰時に自動再送します`);
        return;
      }
      await queueDelete(item.id);
      bumpSent();
      await renderQueue();
      items = await queueAll();
    }
    setStatus('✅ すべて送信済み');
  } finally {
    flushing = false;
  }
}

// ---- 表示 ----
function setStatus(msg) { $('status').textContent = msg; }

async function renderQueue() {
  const items = await queueAll();
  $('queueCount').textContent = items.length;
  const ul = $('queueList');
  ul.replaceChildren();
  for (const i of items) {
    const li = document.createElement('li');
    // textContentで組み立て（店舗名は自由入力のためinnerHTMLは使わない）
    li.textContent = `${i.store} — ${new Date(i.ts).toLocaleTimeString('ja-JP')}`;
    ul.appendChild(li);
  }
}

function bumpSent() {
  const today = new Date().toDateString();
  if (localStorage.getItem(LS.sentDate) !== today) {
    localStorage.setItem(LS.sentDate, today);
    localStorage.setItem(LS.sentCount, '0');
  }
  const n = parseInt(localStorage.getItem(LS.sentCount) || '0', 10) + 1;
  localStorage.setItem(LS.sentCount, String(n));
  $('sentCount').textContent = n;
}

// ---- 起動時 ----
(async () => {
  await renderQueue();
  if (localStorage.getItem(LS.sentDate) === new Date().toDateString()) {
    $('sentCount').textContent = localStorage.getItem(LS.sentCount) || '0';
  }
  window.addEventListener('online', flushQueue);
  if ((await queueAll()).length > 0) flushQueue();
})();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js');
}
