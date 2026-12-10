(function() {
  const FIREBASE_SDK_VERSION = "10.12.5";
  const FIREBASE_CONFIG_STORAGE_KEY = "scriptmaker_firebase_config_v1";
  const FIREBASE_SHARE_COLLECTION = "scriptShares";
  const FIREBASE_EDITOR_PROJECT_COLLECTION = "editorProjects";
  const FIREBASE_EDITOR_SYNC_SPACE_COLLECTION = "editorSyncSpaces";
  const FIREBASE_EDITOR_RECOVERY_COLLECTION = "editorRecoveryCodes";
  const FIREBASE_EDITOR_SYNC_STATE_ID = "main";
  // Firestoreの1ドキュメントの上限は「文字数」ではなく1MiB（バイト数）。
  // 日本語は1文字3バイトなので、文字数で区切ると上限を超えて保存できなくなる。
  // そのためバイト数で区切る（ルールの data.size() <= 700000 も満たす）。
  const FIREBASE_CHUNK_MAX_BYTES = 600000;
  // 1回の一括書き込み（バッチ）は全体で約10MiBまで。超えそうなときは1件ずつ書く。
  const FIREBASE_BATCH_MAX_CHUNKS = 12;

  let modulesPromise = null;
  const appCache = new Map();

  function firebaseConfigFromGlobal() {
    return window.SCRIPTMAKER_FIREBASE_CONFIG || {};
  }

  function parseFirebaseConfigText(value) {
    const raw = String(value || "").trim();
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (_) {
      const match = raw.match(/firebaseConfig\s*=\s*({[\s\S]*?})\s*;?\s*$/);
      const objectSource = match ? match[1] : raw;
      try {
        return Function('"use strict"; return (' + objectSource + ');')();
      } catch (error) {
        throw new Error("Firebase configを読み取れません。Firebaseの設定オブジェクトを貼り付けてください。");
      }
    }
  }

  function cleanConfig(config) {
    const source = config || {};
    return {
      apiKey: source.apiKey || "",
      authDomain: source.authDomain || "",
      projectId: source.projectId || "",
      storageBucket: source.storageBucket || "",
      messagingSenderId: source.messagingSenderId || "",
      appId: source.appId || "",
      measurementId: source.measurementId || ""
    };
  }

  function isConfigured(config) {
    return !!(config && config.apiKey && config.projectId && config.appId);
  }

  function savedConfig() {
    try {
      return cleanConfig(JSON.parse(localStorage.getItem(FIREBASE_CONFIG_STORAGE_KEY) || "null"));
    } catch (_) {
      return {};
    }
  }

  function configuredConfig(inputValue) {
    const parsed = parseFirebaseConfigText(inputValue || "");
    const stored = savedConfig();
    const globalConfig = cleanConfig(firebaseConfigFromGlobal());
    const source = parsed || (isConfigured(stored) ? stored : globalConfig);
    const config = cleanConfig(source);
    if (!isConfigured(config)) {
      throw new Error("Firebase configが未設定です。共有画面にFirebase configを入力するか、js/firebase-config.jsに設定してください。");
    }
    return config;
  }

  function saveConfig(config) {
    const cleaned = cleanConfig(config);
    if (isConfigured(cleaned)) {
      localStorage.setItem(FIREBASE_CONFIG_STORAGE_KEY, JSON.stringify(cleaned));
    }
    return cleaned;
  }

  function configTextForInput() {
    const config = savedConfig();
    const fallback = isConfigured(config) ? config : cleanConfig(firebaseConfigFromGlobal());
    return isConfigured(fallback) ? JSON.stringify(fallback, null, 2) : "";
  }

  async function modules() {
    if (!modulesPromise) {
      modulesPromise = Promise.all([
        import("https://www.gstatic.com/firebasejs/" + FIREBASE_SDK_VERSION + "/firebase-app.js"),
        import("https://www.gstatic.com/firebasejs/" + FIREBASE_SDK_VERSION + "/firebase-firestore.js")
      ]).then(([app, firestore]) => ({ app, firestore }));
    }
    return modulesPromise;
  }

  async function appContextForConfig(config) {
    const cleaned = cleanConfig(config);
    const key = cleaned.projectId + ":" + cleaned.appId;
    if (appCache.has(key)) return appCache.get(key);
    const { app, firestore } = await modules();
    const appName = "scriptmaker-share-" + key.replace(/[^a-zA-Z0-9_-]/g, "_");
    let firebaseApp;
    try {
      firebaseApp = app.initializeApp(cleaned, appName);
    } catch (_) {
      firebaseApp = app.getApp(appName);
    }
    const db = firestore.getFirestore(firebaseApp);
    const context = { app: firebaseApp, db };
    appCache.set(key, context);
    return context;
  }

  async function dbForConfig(config) {
    return (await appContextForConfig(config)).db;
  }

  // 共有データの作成者を記録するための匿名ログイン。
  // Firebaseコンソールで匿名ログインが無効な場合は空文字を返し、従来どおりの保存を続ける。
  async function anonymousUidForConfig(config) {
    const context = await appContextForConfig(config);
    if (context.uidPromise) return context.uidPromise;
    context.uidPromise = (async () => {
      try {
        const auth = await import("https://www.gstatic.com/firebasejs/" + FIREBASE_SDK_VERSION + "/firebase-auth.js");
        const instance = auth.getAuth(context.app);
        if (instance.currentUser) return instance.currentUser.uid;
        await new Promise(resolve => {
          const stop = auth.onAuthStateChanged(instance, () => { stop(); resolve(); });
        });
        if (instance.currentUser) return instance.currentUser.uid;
        const credential = await auth.signInAnonymously(instance);
        return credential?.user?.uid || "";
      } catch (error) {
        console.warn("Anonymous sign-in unavailable; sharing without owner check.", error);
        return "";
      }
    })();
    return context.uidPromise;
  }

  function isPermissionError(error) {
    return /permission|insufficient/i.test(String(error?.code || "") + " " + String(error?.message || ""));
  }

  function utf8Bytes(code) {
    if (code < 0x80) return 1;
    if (code < 0x800) return 2;
    if (code >= 0xD800 && code <= 0xDBFF) return 4; // サロゲートペアの前半（後半と合わせて4バイト）
    if (code >= 0xDC00 && code <= 0xDFFF) return 0; // サロゲートペアの後半（前半で数え済み）
    return 3;
  }

  function chunksForPayload(payload, maxBytes = FIREBASE_CHUNK_MAX_BYTES) {
    const json = JSON.stringify(payload);
    const chunks = [];
    let start = 0;
    let bytes = 0;
    for (let i = 0; i < json.length; i++) {
      const size = utf8Bytes(json.charCodeAt(i));
      // 区切るのはサロゲートペアの後半(size 0)の前にはならない（size 0 では上限を超えないため）
      if (bytes + size > maxBytes && i > start) {
        chunks.push(json.slice(start, i));
        start = i;
        bytes = 0;
      }
      bytes += size;
    }
    chunks.push(json.slice(start));
    return chunks;
  }

  async function saveChunkedPayload(collectionName, documentId, payload, config, extraMeta) {
    if (!collectionName || !documentId || !payload) throw new Error("保存するデータがありません。");
    const db = await dbForConfig(config);
    const { doc, collection, setDoc, writeBatch, serverTimestamp } = (await modules()).firestore;
    const rootRef = doc(db, collectionName, documentId);
    const chunks = chunksForPayload(payload);
    const meta = {
      id: documentId,
      title: payload.title || "",
      chunkCount: chunks.length,
      schemaVersion: payload.schemaVersion || 1,
      revision: Number(payload.revision) || 0,
      updatedByDeviceId: payload.updatedByDeviceId || "",
      createdAt: payload.createdAt || serverTimestamp(),
      updatedAt: payload.updatedAt || serverTimestamp(),
      ...(extraMeta || {})
    };
    if (chunks.length === 1) {
      meta.data = chunks[0];
    }

    if (chunks.length <= FIREBASE_BATCH_MAX_CHUNKS) {
      const batch = writeBatch(db);
      batch.set(rootRef, meta);
      chunks.forEach((data, index) => {
        const chunkId = String(index).padStart(4, "0");
        batch.set(doc(collection(rootRef, "chunks"), chunkId), { index, data });
      });
      await batch.commit();
      return documentId;
    }

    await setDoc(rootRef, meta);
    await Promise.all(chunks.map((data, index) => {
      const chunkId = String(index).padStart(4, "0");
      return setDoc(doc(collection(rootRef, "chunks"), chunkId), { index, data });
    }));
    return documentId;
  }

  async function loadChunkedRoot(collectionName, documentId, config) {
    if (!documentId) return null;
    const db = await dbForConfig(config || configuredConfig(""));
    const { doc, getDoc } = (await modules()).firestore;
    const rootRef = doc(db, collectionName, documentId);
    const rootSnap = await getDoc(rootRef);
    if (!rootSnap.exists()) return null;
    return { rootRef, root: rootSnap.data() };
  }

  async function loadChunkedPayload(collectionName, documentId, config) {
    const found = await loadChunkedRoot(collectionName, documentId, config);
    return found ? payloadFromChunkedRoot(found) : null;
  }

  async function payloadFromChunkedRoot({ rootRef, root }) {
    const { collection, getDocs, query, orderBy } = (await modules()).firestore;
    if (root.payload) return root.payload;
    if (root.data && typeof root.data === "string") return JSON.parse(root.data);
    const chunkQuery = query(collection(rootRef, "chunks"), orderBy("index", "asc"));
    const chunkSnap = await getDocs(chunkQuery);
    if (chunkSnap.empty) return null;
    const docs = Number.isFinite(root.chunkCount) ? chunkSnap.docs.slice(0, root.chunkCount) : chunkSnap.docs;
    const json = docs.map(item => item.data().data || "").join("");
    return JSON.parse(json);
  }

  async function saveShare(payload, config) {
    if (!payload || !payload.shareId) throw new Error("共有データがありません。");
    const ownerUid = await anonymousUidForConfig(config);
    if (!ownerUid) return saveChunkedPayload(FIREBASE_SHARE_COLLECTION, payload.shareId, payload, config);
    try {
      return await saveChunkedPayload(FIREBASE_SHARE_COLLECTION, payload.shareId, payload, config, { ownerUid });
    } catch (error) {
      // 古いルールのままだと ownerUid 項目が拒否されるので、その場合は記録なしで保存し直す
      if (!isPermissionError(error)) throw error;
      try {
        return await saveChunkedPayload(FIREBASE_SHARE_COLLECTION, payload.shareId, payload, config);
      } catch (_) {
        const denied = new Error("この共有URLは別の端末（またはブラウザ）で作成されたため、ここからは更新できません。「公開URLを作り直す」で新しいURLを作成してください。");
        denied.code = "share-owner-mismatch";
        throw denied;
      }
    }
  }

  async function loadShare(shareId, config) {
    return loadChunkedPayload(FIREBASE_SHARE_COLLECTION, shareId, config);
  }

  async function saveEditorProject(payload, config) {
    if (!payload || !payload.id) throw new Error("クラウドプロジェクトがありません。");
    return saveChunkedPayload(FIREBASE_EDITOR_PROJECT_COLLECTION, payload.id, payload, config);
  }

  async function loadEditorProject(projectId, config) {
    return loadChunkedPayload(FIREBASE_EDITOR_PROJECT_COLLECTION, projectId, config);
  }

  function editorSyncStateCollection(syncSpaceId) {
    if (!syncSpaceId) throw new Error("Missing sync space id.");
    return FIREBASE_EDITOR_SYNC_SPACE_COLLECTION + "/" + syncSpaceId + "/states";
  }

  async function saveEditorBackupState(syncSpaceId, payload, config) {
    if (!payload) throw new Error("Missing Editor backup payload.");
    const next = { ...payload, id: FIREBASE_EDITOR_SYNC_STATE_ID };
    try {
      return await saveChunkedPayload(editorSyncStateCollection(syncSpaceId), FIREBASE_EDITOR_SYNC_STATE_ID, next, config);
    } catch (error) {
      console.warn("editorSyncSpaces backup save failed; falling back to editorProjects.", error);
      return saveChunkedPayload(FIREBASE_EDITOR_PROJECT_COLLECTION, syncSpaceId, { ...next, id: syncSpaceId }, config);
    }
  }

  function rootUpdatedTime(root) {
    const value = root?.updatedAt;
    if (value && typeof value.toDate === "function") return value.toDate().getTime();
    if (value && Number.isFinite(value.seconds)) return value.seconds * 1000;
    const parsed = Date.parse(value || "");
    return Number.isFinite(parsed) ? parsed : 0;
  }

  // 保存は states/main が失敗したとき editorProjects へ逃がすため、読み込みは両方を見て新しい方を使う。
  // 以前は states/main があると常にそちらを使ったので、逃がした保存（新しい内容）が他の端末に届かなかった。
  async function loadEditorBackupState(syncSpaceId, config) {
    const [primary, fallback] = await Promise.all([
      loadChunkedRoot(editorSyncStateCollection(syncSpaceId), FIREBASE_EDITOR_SYNC_STATE_ID, config).catch(error => {
        console.warn("editorSyncSpaces backup load failed; using editorProjects.", error);
        return null;
      }),
      loadChunkedRoot(FIREBASE_EDITOR_PROJECT_COLLECTION, syncSpaceId, config).catch(() => null)
    ]);
    const chosen = primary && fallback
      ? (rootUpdatedTime(fallback.root) > rootUpdatedTime(primary.root) ? fallback : primary)
      : (primary || fallback);
    return chosen ? payloadFromChunkedRoot(chosen) : null;
  }

  // 壁紙画像は端末ごとの IndexedDB にあるので、同期スペースの states/wallpaper_<画像ID> に別保存して他の端末へ届ける
  function editorSyncImageDocId(imageId) {
    const id = String(imageId || "");
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw new Error("Invalid image id.");
    return "wallpaper_" + id;
  }

  async function saveEditorSyncImage(syncSpaceId, imageId, payload, config) {
    if (!payload || !payload.dataUrl) throw new Error("Missing image data.");
    const docId = editorSyncImageDocId(imageId);
    return saveChunkedPayload(editorSyncStateCollection(syncSpaceId), docId, { ...payload, id: docId, title: "wallpaper", schemaVersion: 1 }, config);
  }

  async function loadEditorSyncImage(syncSpaceId, imageId, config) {
    return loadChunkedPayload(editorSyncStateCollection(syncSpaceId), editorSyncImageDocId(imageId), config);
  }

  async function saveEditorRecoveryCode(codeHash, syncSpaceId, meta, config) {
    if (!codeHash || !syncSpaceId) throw new Error("Missing recovery code data.");
    const db = await dbForConfig(config);
    const { doc, setDoc, serverTimestamp } = (await modules()).firestore;
    await setDoc(doc(db, FIREBASE_EDITOR_RECOVERY_COLLECTION, codeHash), {
      recoveryCodeHash: codeHash,
      syncSpaceId,
      active: true,
      createdAt: meta?.createdAt || serverTimestamp(),
      updatedAt: serverTimestamp()
    }, { merge: true });
    return syncSpaceId;
  }

  async function disableEditorRecoveryCode(codeHash, config) {
    if (!codeHash) return false;
    const db = await dbForConfig(config);
    const { doc, setDoc, serverTimestamp } = (await modules()).firestore;
    await setDoc(doc(db, FIREBASE_EDITOR_RECOVERY_COLLECTION, codeHash), {
      recoveryCodeHash: codeHash,
      active: false,
      disabledAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }, { merge: true });
    return true;
  }

  async function resolveEditorRecoveryCode(codeHash, config) {
    if (!codeHash) return null;
    const db = await dbForConfig(config || configuredConfig(""));
    const { doc, getDoc } = (await modules()).firestore;
    const snap = await getDoc(doc(db, FIREBASE_EDITOR_RECOVERY_COLLECTION, codeHash));
    if (!snap.exists()) return null;
    const data = snap.data() || {};
    if (data.active === false) return { inactive: true };
    return data.syncSpaceId ? data : null;
  }

  async function saveEditorSyncSpaceMeta(syncSpaceId, meta, config) {
    if (!syncSpaceId) throw new Error("Missing sync space id.");
    const db = await dbForConfig(config);
    const { doc, setDoc, serverTimestamp } = (await modules()).firestore;
    await setDoc(doc(db, FIREBASE_EDITOR_SYNC_SPACE_COLLECTION, syncSpaceId), {
      id: syncSpaceId,
      schemaVersion: meta?.schemaVersion || 1,
      recoveryCodeHash: meta?.recoveryCodeHash || "",
      revision: Number(meta?.revision) || 0,
      updatedByDeviceId: meta?.updatedByDeviceId || "",
      updatedAt: meta?.updatedAt || serverTimestamp(),
      createdAt: meta?.createdAt || serverTimestamp()
    }, { merge: true });
    return syncSpaceId;
  }

  async function saveEditorDevice(syncSpaceId, deviceId, device, config) {
    if (!syncSpaceId || !deviceId) return false;
    const db = await dbForConfig(config);
    const { doc, setDoc, serverTimestamp } = (await modules()).firestore;
    await setDoc(doc(db, FIREBASE_EDITOR_SYNC_SPACE_COLLECTION, syncSpaceId, "devices", deviceId), {
      id: deviceId,
      name: device?.name || "Device",
      deviceTokenHash: device?.deviceTokenHash || "",
      isActive: device?.isActive !== false,
      registeredAt: device?.registeredAt || serverTimestamp(),
      lastSyncAt: device?.lastSyncAt || serverTimestamp()
    }, { merge: true });
    return true;
  }

  async function listEditorDevices(syncSpaceId, config) {
    if (!syncSpaceId) return [];
    const db = await dbForConfig(config || configuredConfig(""));
    const { collection, getDocs } = (await modules()).firestore;
    const snap = await getDocs(collection(db, FIREBASE_EDITOR_SYNC_SPACE_COLLECTION, syncSpaceId, "devices"));
    return snap.docs.map(item => item.data());
  }

  async function listenEditorBackupStateMeta(syncSpaceId, callback, config) {
    if (!syncSpaceId || typeof callback !== "function") return function() {};
    const db = await dbForConfig(config || configuredConfig(""));
    const { doc, onSnapshot } = (await modules()).firestore;
    return onSnapshot(
      doc(db, editorSyncStateCollection(syncSpaceId), FIREBASE_EDITOR_SYNC_STATE_ID),
      snap => callback(snap.exists() ? snap.data() : null),
      error => callback(null, error)
    );
  }

  window.ScriptMakerFirebaseShare = {
    FIREBASE_CONFIG_STORAGE_KEY,
    parseFirebaseConfigText,
    cleanConfig,
    configuredConfig,
    configTextForInput,
    saveConfig,
    saveShare,
    loadShare,
    saveEditorProject,
    loadEditorProject,
    saveEditorBackupState,
    loadEditorBackupState,
    saveEditorSyncImage,
    loadEditorSyncImage,
    saveEditorRecoveryCode,
    disableEditorRecoveryCode,
    resolveEditorRecoveryCode,
    saveEditorSyncSpaceMeta,
    saveEditorDevice,
    listEditorDevices,
    listenEditorBackupStateMeta,
    chunksForPayload,
    isConfigured
  };
})();
