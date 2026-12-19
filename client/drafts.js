const TAB_KEY = "shiji:draft-tab";
const STAGE_KEY = "shiji:draft-refs";
const STORE = "drafts";
const HOME = "随手聊";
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

  const routeKey = routeCategory => JSON.stringify(routeCategory);
  const pending = new Map();
  const references = new Map();

  // 刷新会中断排队中的 IndexedDB 写入。当前标签页只暂存引用意图，图文仍由 IndexedDB 保存。
  function syncPending() {
    try {
      if (pending.size) sessionStorage.setItem(STAGE_KEY, JSON.stringify([...pending.values()]));
      else sessionStorage.removeItem(STAGE_KEY);
    } catch {
      // 标签页存储不可用时，仍然尝试 IndexedDB。
    }
  }

  function readPending() {
    let items;
    try { items = JSON.parse(sessionStorage.getItem(STAGE_KEY) || "[]"); }
    catch { return; }
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (item?.scope !== scope || item.tab !== tab || !(item.expiresAt > Date.now())) continue;
      const route = item.routeCategory;
      if (typeof route !== "string" && !(Array.isArray(route) && route.length === 1 && typeof route[0] === "string")) continue;
      if (!item.id || typeof item.id !== "string" ||
          !(item.removed || item.parentId === null || typeof item.parentId === "string")) continue;
      pending.set(routeKey(route), item);
    }
  }

  const put = row => run("readwrite", store => store.put(row));
  const remove = route => run("readwrite", store => store.delete([scope,tab,route]));

  async function saveReference(row, removed = false) {
    const {routeCategory, id, parentId = null} = row;
    const key = routeKey(routeCategory);
    const previous = references.get(key) ?? null;
    if (removed || !parentId) references.delete(key);
    else references.set(key, parentId);
    const write = () => removed ? remove(routeCategory) : put(row);
    if (previous === parentId && !pending.has(key) && !removed) return write();
    const change = {scope, tab, routeCategory, id, parentId, removed, expiresAt: Date.now()+DRAFT_LIFETIME_MS};
    pending.set(key, change);
    syncPending();
    const result = await write();
    // 连续切换 A → B → A 时，仅最后一次写入有权清理暂存。
    if (pending.get(key) === change) {
      pending.delete(key);
      syncPending();
    }
    return result;
  }

  return {
    async getAll() {
      const rows = await run("readonly", store => store.index("byTab").getAll([scope,tab]));
      const drafts = new Map(rows.map(row => [routeKey(row.routeCategory), row]));
      readPending();
      for (const [key, change] of pending) {
        const {routeCategory, id, parentId, expiresAt} = change;
        const saved = drafts.get(key);
        if (saved && saved.id !== id) {
          pending.delete(key);
          continue;
        }
        if (change.removed || (!saved && !parentId)) {
          drafts.delete(key);
          if (saved) {
            try { await remove(routeCategory); } catch { continue; }
          }
        } else {
          const row = saved ?? {
            scope, tab, routeCategory, id, category: Array.isArray(routeCategory) ? HOME : routeCategory,
            text: "", files: [], attempted: false
          };
          Object.assign(row, {parentId, expiresAt});
          drafts.set(key, row);
          try { await put(row); } catch { continue; }
        }
        pending.delete(key);
      }
      syncPending();
      for (const [key, draft] of drafts) {
        if (draft.parentId) references.set(key, draft.parentId);
      }
      return [...drafts.values()];
    },
    put: draft => saveReference({...draft,scope,tab,expiresAt:Date.now()+DRAFT_LIFETIME_MS}),
    remove: (routeCategory, id) => saveReference({routeCategory, id}, true),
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
