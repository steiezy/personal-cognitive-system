const TAB_KEY = "shiji:draft-tab";
const STORE = "drafts";
const DRAFT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
let tabId;

function claimTab(id) {
  return new Promise((resolve, reject) => {
    navigator.locks.request(TAB_KEY + ":" + id, {ifAvailable:true}, lock => {
      resolve(Boolean(lock));
      // Duplicated tabs can inherit sessionStorage. Hold the claim until this document unloads.
      if (lock) return new Promise(() => {});
    }).catch(reject);
  });
}

async function reserveTab(makeId) {
  let id = sessionStorage.getItem(TAB_KEY) || makeId();
  if (!await claimTab(id)) {
    id = makeId();
    if (!await claimTab(id)) throw new Error("Could not reserve draft tab");
  }
  sessionStorage.setItem(TAB_KEY, id);
  return id;
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("shiji-drafts", 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore(STORE, {keyPath:["scope","tab","routeCategory"]});
      store.createIndex("byTab", ["scope","tab"]);
      store.createIndex("byExpiry", ["scope","expiresAt"]);
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error("Draft database is blocked"));
  });
}

export async function openDraftStore(scope, makeId) {
  const tab = await (tabId ??= reserveTab(makeId));
  const db = await openDatabase();
  db.onversionchange = () => db.close();

  function run(mode, operation) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const result = operation(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(result.result);
      tx.onabort = () => reject(tx.error);
    });
  }

  return {
    getAll: () => run("readonly", store => store.index("byTab").getAll([scope,tab])),
    put: draft => run("readwrite", store => store.put({...draft,scope,tab,expiresAt:Date.now()+DRAFT_LIFETIME_MS})),
    remove: routeCategory => run("readwrite", store => store.delete([scope,tab,routeCategory])),
    removeExpired: () => run("readwrite", store => {
      const range = IDBKeyRange.bound([scope,0], [scope,Date.now()]);
      const request = store.index("byExpiry").openKeyCursor(range);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
      return request;
    })
  };
}
