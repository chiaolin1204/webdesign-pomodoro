// ==========================================
// 同帳號同步計時：所有分頁／裝置共用同一個番茄鐘
// 資料存在 users/{uid}/state/timer，任何一個分頁操作後寫入，其他分頁監聽後套用
// ==========================================
import { getApp } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js";
import {
    getFirestore, doc, getDoc, setDoc, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

const app = getApp();
const auth = getAuth(app);
const db = getFirestore(app);

// 分頁編號（和 rooms.js 共用同一個）
const TAB_KEY = "tomodoro_tab_id";
const TAB_ID = (() => {
    let id = sessionStorage.getItem(TAB_KEY);
    if (!id) {
        id = "t" + Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => n.toString(36)).join("").slice(0, 12);
        sessionStorage.setItem(TAB_KEY, id);
    }
    return id;
})();

const STALE_RUNNING_MS = 60 * 1000;          // 專注／休息已經結束超過 1 分鐘的舊資料不套用
const STALE_PAUSED_MS = 12 * 60 * 60 * 1000;  // 暫停超過 12 小時的舊資料不套用

let currentUser = null;
let unsubscribe = null;
let serverOffset = 0;   // 伺服器時間 - 這台裝置的時間
let ready = false;      // 讀到雲端的計時之前，先不要把本機的狀態寫上去
let pendingLocal = null; // 還沒讀到雲端前就按了按鈕，先記著

function toMillis(value) {
    if (!value) return 0;
    if (typeof value === "number") return value;
    return value.toMillis ? value.toMillis() : new Date(value).getTime();
}

function timerRef() {
    return doc(db, "users", currentUser.uid, "state", "timer");
}

// 量一次「伺服器時間 - 本機時間」
async function measureServerOffset() {
    try {
        const ref = doc(db, "users", currentUser.uid, "state", "clock");
        const before = Date.now();
        await setDoc(ref, { at: serverTimestamp() });
        const after = Date.now();
        const snap = await getDoc(ref);
        const server = snap.exists() ? toMillis(snap.data().at) : 0;
        if (server) serverOffset = server - (before + after) / 2;
    } catch (error) {
        console.warn("無法校正時間，先用本機時間", error);
    }
}

// 本機操作 → 寫到雲端
async function pushTimer(state) {
    if (!currentUser) return;
    if (!ready) {
        pendingLocal = state;
        return;
    }
    const now = Date.now();
    let remainingMs = null;
    if ((state.status === "focusing" || state.status === "break") && state.phaseEndsAt) {
        remainingMs = Math.max(0, state.phaseEndsAt - now);
    } else if (state.status === "paused") {
        remainingMs = state.remainingMs || 0;
    }
    try {
        await setDoc(timerRef(), {
            status: state.status,
            remainingMs,
            isWorkMode: state.isWorkMode,
            remainingTomatoes: state.remainingTomatoes,
            workTimeSetting: state.workTimeSetting,
            breakTimeSetting: state.breakTimeSetting,
            tomatoCountSetting: state.tomatoCountSetting,
            activeTaskId: state.activeTaskId || null,
            segmentId: state.segmentId || null,
            tab: TAB_ID,
            clientAt: now,
            writtenAt: serverTimestamp()
        });
    } catch (error) {
        console.warn("同步計時失敗", error);
    }
}

window.addEventListener("tomodoro:timer-local", (event) => pushTimer(event.detail));

// 雲端 → 套用到這個分頁
function applyFromCloud(data, isFirstLoad, isMyTab) {
    const writtenAt = toMillis(data.writtenAt);
    if (!writtenAt || !window.applyRemoteTimerState) return;
    const serverNow = Date.now() + serverOffset;
    const state = { ...data };

    if (data.status === "focusing" || data.status === "break") {
        const endsAtServer = writtenAt + (data.remainingMs || 0);
        if (isFirstLoad && serverNow - endsAtServer > STALE_RUNNING_MS) return; // 很久以前的計時，不用接
        state.phaseEndsAt = endsAtServer - serverOffset; // 換算回本機時間
        state.segmentStartedAt = writtenAt - serverOffset; // 這一段專注從什麼時候開始
    } else if (data.status === "paused") {
        if (isFirstLoad && serverNow - writtenAt > STALE_PAUSED_MS) return;
    } else if (isFirstLoad) {
        return; // 雲端是閒置，本機一打開本來就是閒置，不用動
    }
    window.applyRemoteTimerState(state, { becomeOwner: isMyTab });
}

onAuthStateChanged(auth, async (user) => {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    ready = false;
    currentUser = user;
    if (!user) return;

    await measureServerOffset();
    let isFirstLoad = true;
    unsubscribe = onSnapshot(timerRef(), (snap) => {
        if (snap.metadata.hasPendingWrites) return;      // 自己剛寫的，還沒到伺服器
        const data = snap.exists() ? snap.data() : null;
        const first = isFirstLoad;
        isFirstLoad = false;
        ready = true;

        if (first && pendingLocal) {
            // 網頁剛打開就按了按鈕 → 以這次操作為準
            const state = pendingLocal;
            pendingLocal = null;
            pushTimer(state);
            return;
        }
        if (!data) return;
        if (data.tab === TAB_ID) {
            // 自己寫的不用再套用；但如果是重新整理後第一次讀到，就接回原本的計時
            if (first) applyFromCloud(data, true, true);
            return;
        }
        applyFromCloud(data, first, false);
    }, (error) => {
        console.warn("無法監聽同步計時", error);
        ready = true;
    });
});
