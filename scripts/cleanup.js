const admin = require('firebase-admin');

const DATABASE_URL =
  process.env.FIREBASE_DATABASE_URL || 'https://messi-cfd69-default-rtdb.firebaseio.com';
const MAX_SIZE_MB = Number(process.env.MAX_SIZE_MB || 500);
const MAX_SIZE_BYTES = MAX_SIZE_MB * 1024 * 1024;
const BATCH_SIZE = 500;

function getMessageSizeInBytes(msg) {
  if (!msg || typeof msg !== 'object') return 0;
  return Buffer.byteLength(JSON.stringify(msg), 'utf8');
}

async function getRoomIdsShallow(credential) {
  const { access_token: token } = await credential.getAccessToken();
  const res = await fetch(`${DATABASE_URL}/rooms.json?shallow=true`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Shallow fetch failed: ${res.status} ${res.statusText}`);
  }
  const data = await res.json();
  return data && typeof data === 'object' ? Object.keys(data) : [];
}

async function run() {
  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!rawServiceAccount) {
    throw new Error('Missing FIREBASE_SERVICE_ACCOUNT environment variable');
  }

  const serviceAccount = JSON.parse(rawServiceAccount);
  const app = admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: DATABASE_URL,
  });

  const db = admin.database();

  try {
    const roomIds = await getRoomIdsShallow(app.options.credential);
    if (roomIds.length === 0) {
      console.log('Нет комнат для очистки.');
      return;
    }

    const allMessages = [];
    let totalBytes = 0;

    for (const roomId of roomIds) {
      const snap = await db.ref(`rooms/${roomId}/messages`).once('value');
      if (!snap.exists()) continue;

      snap.forEach((msgSnap) => {
        const msg = msgSnap.val();
        const size = getMessageSizeInBytes(msg);
        totalBytes += size;
        allMessages.push({
          roomId,
          key: msgSnap.key,
          ts: msg && typeof msg.ts === 'number' ? msg.ts : 0,
          size,
        });
      });
    }

    const totalMB = (totalBytes / 1024 / 1024).toFixed(2);
    console.log(`Всего: ${roomIds.length} комнат, ${allMessages.length} сообщений, ${totalMB} МБ (лимит ${MAX_SIZE_MB} МБ)`);

    if (totalBytes <= MAX_SIZE_BYTES) {
      console.log('Лимит не превышен, удаление не требуется.');
      return;
    }

    allMessages.sort((a, b) => a.ts - b.ts);

    const bytesToRemove = totalBytes - MAX_SIZE_BYTES;
    let removedBytes = 0;
    let removedCount = 0;
    let batch = {};
    let batchCount = 0;

    for (const item of allMessages) {
      if (removedBytes >= bytesToRemove) break;

      batch[`rooms/${item.roomId}/messages/${item.key}`] = null;
      batchCount += 1;
      removedBytes += item.size;
      removedCount += 1;

      if (batchCount >= BATCH_SIZE) {
        await db.ref().update(batch);
        batch = {};
        batchCount = 0;
      }
    }

    if (batchCount > 0) {
      await db.ref().update(batch);
    }

    console.log(
      `Удалено ${removedCount} старых сообщений (${(removedBytes / 1024 / 1024).toFixed(2)} МБ).`
    );
  } finally {
    await app.delete();
  }
}

run().catch((err) => {
  console.error('Ошибка автоочистки:', err);
  process.exit(1);
});
