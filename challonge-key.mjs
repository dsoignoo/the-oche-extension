// Extension-origin IndexedDB is not available to scripts running on Autodarts.
export function createChallongeKeyStore(indexedDBFactory = globalThis.indexedDB) {
  let opening;
  function open() {
    if (!opening) {
      opening = new Promise((resolve, reject) => {
        const request = indexedDBFactory.open("oche-challonge", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("credentials");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      opening.catch(() => { opening = undefined; });
    }
    return opening;
  }

  async function access(mode, operation) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("credentials", mode);
      transaction.onabort = () => reject(transaction.error ?? new Error("Challonge key storage was interrupted."));
      const request = operation(transaction.objectStore("credentials"));
      transaction.oncomplete = () => resolve(request.result);
    });
  }

  return {
    read: () => access("readonly", (store) => store.get("organizer")),
    save: (key) => access("readwrite", (store) => store.put(key, "organizer")),
    clear: () => access("readwrite", (store) => store.delete("organizer")),
  };
}
