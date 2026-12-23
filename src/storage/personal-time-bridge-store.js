// Extension-origin IndexedDB stores the structured-cloneable directory handle.
// It is deliberately separate from ChromeStore backups and runtime messages.
const NAME = 'clockoli-personal-time-bridge-v1';
const STORE = 'connection';
const KEY = 'bridge';
let databasePromise;

function database() {
  if (!databasePromise) databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); databasePromise = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error || new Error('Bridge storage unavailable'));
  }).catch(error => { databasePromise = null; throw error; });
  return databasePromise;
}

async function operation(mode, apply) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = apply(tx.objectStore(STORE));
    let value;
    request.onsuccess = () => { value = request.result; };
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error || new Error('Bridge storage transaction aborted'));
    tx.onerror = () => reject(tx.error || new Error('Bridge storage transaction failed'));
  });
}

export async function getPersonalTimeBridgeHandle() {
  return await operation('readonly', store => store.get(KEY)) || null;
}

export async function setPersonalTimeBridgeHandle(handle) {
  if (handle?.kind !== 'directory' || handle.name !== 'bridge') throw new TypeError('Invalid bridge directory');
  await operation('readwrite', store => store.put(handle, KEY));
}

export async function deletePersonalTimeBridgeHandle() {
  await operation('readwrite', store => store.delete(KEY));
}

export function supportsPersonalTimeBridge() {
  return globalThis.isSecureContext && typeof globalThis.showDirectoryPicker === 'function' && Boolean(globalThis.indexedDB);
}
