// ==========================================
// 個人資料：Firebase 登入 + 雲端自動同步
// ==========================================
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js";
import {
    getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js";
import {
    getFirestore, doc, getDoc, setDoc, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

const firebaseConfig = {
    apiKey: "AIzaSyCbSIQtJGESkStwXZoY5T_3dNnHjxUxevQ",
    authDomain: "tomodoro-dcb90.firebaseapp.com",
    projectId: "tomodoro-dcb90",
    storageBucket: "tomodoro-dcb90.firebasestorage.app",
    messagingSenderId: "332193148908",
    appId: "1:332193148908:web:674b0208772c8162965ac9"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// 要備份的 localStorage 項目（所有 pomodoro_ 開頭的資料）
const STORAGE_PREFIX = "pomodoro_";

const $ = (id) => document.getElementById(id);
const loggedOutBox = $("profile-logged-out");
const loggedInBox = $("profile-logged-in");
const errorText = $("profile-error");
const syncStatus = $("profile-sync-status");
const retryBtn = $("sync-retry-btn");

let currentUser = null;
let saveTimer = null;
let syncReady = false;   // 登入時的比對完成後才開始自動上傳
let profileData = {};   // Firestore 上的 users/{uid}

const NICKNAME_KEY = "tomodoro_nickname";
const editStatus = $("profile-edit-status");

// 給其他程式（例如角色對話）用：取得使用者想被叫的名字
window.getUserNickname = () => localStorage.getItem(NICKNAME_KEY) || "你";

function showProfile() {
    if (!currentUser) return;
    const nickname = profileData.nickname || currentUser.displayName || "Tomodoro 使用者";
    $("profile-name").textContent = nickname;
    const photo = profileData.avatarData || currentUser.photoURL || "";
    $("profile-photo").src = photo || "images/logo.svg";
    $("avatar-reset-btn").hidden = !profileData.avatarData;
    localStorage.setItem(NICKNAME_KEY, nickname);
    // 多人連線（rooms.js）會用這份公開資料顯示在讀書室裡
    const changed = !window.tomodoroProfile
        || window.tomodoroProfile.nickname !== nickname
        || window.tomodoroProfile.photo !== photo;
    window.tomodoroProfile = { uid: currentUser.uid, nickname, photo };
    if (changed) window.dispatchEvent(new CustomEvent("tomodoro:user", { detail: window.tomodoroProfile }));
}

function formatDate(value) {
    if (!value) return "-";
    const date = value.toDate ? value.toDate() : new Date(value);
    return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

function formatTime(value) {
    const date = value.toDate ? value.toDate() : new Date(value);
    return date.toLocaleString("zh-TW", { hour12: false });
}

function readLocalProgress() {
    const progress = {};
    for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith(STORAGE_PREFIX)) {
            progress[key] = localStorage.getItem(key);
        }
    }
    return progress;
}

function refreshCoins() {
    $("profile-coins").textContent = localStorage.getItem("pomodoro_coins") || "120";
}

function friendlyError(error) {
    const code = error && error.code ? error.code : "";
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") return "登入視窗被關閉了，再試一次吧。";
    if (code === "auth/popup-blocked") return "瀏覽器擋住了登入視窗，請允許此網站的彈出式視窗。";
    if (code === "auth/unauthorized-domain") return "這個網址還沒加入 Firebase 的授權網域。";
    if (code === "permission-denied") return "沒有權限讀寫資料，請確認 Firestore 規則。";
    return "發生錯誤，請稍後再試。";
}

// ---------- 登入 / 登出 ----------
// ---------- App 內建瀏覽器偵測（IG、FB、LINE…） ----------
// Google 不允許在這些 App 的內建瀏覽器裡登入，要請使用者改用 Chrome／Safari 開啟
const UA = navigator.userAgent || "";
const IN_APP_BROWSER = (() => {
    if (/Instagram/i.test(UA)) return "Instagram";
    if (/FBAN|FBAV|FB_IAB|FBIOS/i.test(UA)) return "Facebook";
    if (/\bLine\//i.test(UA)) return "LINE";
    if (/Threads/i.test(UA)) return "Threads";
    if (/MicroMessenger/i.test(UA)) return "WeChat";
    return null;
})();
const IS_ANDROID = /Android/i.test(UA);
const IS_IOS = /iPhone|iPad|iPod/i.test(UA);

// LINE 支援在網址加上 openExternalBrowser=1，直接用外部瀏覽器開啟
if (IN_APP_BROWSER === "LINE" && !new URLSearchParams(location.search).has("openExternalBrowser")) {
    const url = new URL(location.href);
    url.searchParams.set("openExternalBrowser", "1");
    location.replace(url.toString());
}

function showInAppBrowserNotice() {
    if (!IN_APP_BROWSER || document.getElementById("inapp-notice")) return;
    const pageUrl = location.href.replace(/[?&]openExternalBrowser=1/, "");
    const notice = document.createElement("div");
    notice.id = "inapp-notice";
    notice.className = "inapp-notice";
    notice.setAttribute("role", "alert");

    const text = document.createElement("p");
    text.className = "inapp-notice-text";
    text.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> 你正在 <strong>${IN_APP_BROWSER}</strong> 的內建瀏覽器中，無法使用 Google 登入。`;
    const howTo = document.createElement("p");
    howTo.className = "inapp-notice-how";
    howTo.textContent = IS_IOS
        ? "請點右上角「⋯」或分享按鈕，選擇「在 Safari 中開啟」／「在外部瀏覽器中開啟」。"
        : IS_ANDROID
            ? "請點下方按鈕用 Chrome 開啟，或點右上角「⋮」選擇「在外部瀏覽器中開啟」。"
            : "請點「複製網址」，貼到 Chrome、Edge 或 Safari 開啟。";

    const actions = document.createElement("div");
    actions.className = "inapp-notice-actions";
    if (IS_ANDROID) {
        const open = document.createElement("a");
        open.className = "btn btn-primary";
        const target = new URL(pageUrl);
        open.href = `intent://${target.host}${target.pathname}${target.search}#Intent;scheme=https;package=com.android.chrome;end`;
        open.textContent = "用 Chrome 開啟";
        actions.appendChild(open);
    }
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn btn-secondary";
    copy.textContent = "複製網址";
    copy.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(pageUrl);
            copy.textContent = "已複製，貼到 Chrome／Safari 開啟";
        } catch {
            prompt("複製這個網址，貼到 Chrome 或 Safari 開啟：", pageUrl);
        }
    });
    actions.appendChild(copy);

    notice.append(text, howTo, actions);
    document.body.prepend(notice);
}

if (IN_APP_BROWSER) showInAppBrowserNotice();

$("google-login-btn").addEventListener("click", async () => {
    errorText.textContent = "";
    if (IN_APP_BROWSER) {
        errorText.textContent = `${IN_APP_BROWSER} 內建瀏覽器無法使用 Google 登入，請用 Chrome 或 Safari 開啟這個網站。`;
        showInAppBrowserNotice();
        
        return;
    }
    try {
        await signInWithPopup(auth, new GoogleAuthProvider());
    } catch (error) {
        console.error(error);
        errorText.textContent = friendlyError(error);
    }
});

$("logout-btn").addEventListener("click", () => signOut(auth));

onAuthStateChanged(auth, async (user) => {
    currentUser = user;
    loggedOutBox.hidden = !!user;
    loggedInBox.hidden = !user;
    if (unsubscribeUserDoc) unsubscribeUserDoc();
    unsubscribeUserDoc = null;
    if (!user) {
        syncReady = false;
        clearTimeout(saveTimer);
        saveTimer = null;
        localStorage.removeItem(NICKNAME_KEY);
        window.tomodoroProfile = null;
        return;
    }

    profileData = {};
    $("profile-email").textContent = user.email || "";
    editStatus.textContent = "";
    showProfile();
    refreshCoins();

    try {
        const ref = doc(db, "users", user.uid);
        const snap = await getDoc(ref);
        if (!snap.exists()) {
            // 第一次登入：建立使用者資料
            await setDoc(ref, {
                name: user.displayName || "",
                email: user.email || "",
                photoURL: user.photoURL || "",
                createdAt: serverTimestamp(),
                lastLoginAt: serverTimestamp()
            });
            $("profile-joined").textContent = formatDate(new Date());
            await syncOnLogin({});
            startLiveSync();
        } else {
            const data = snap.data();
            profileData = data;
            showProfile();
            await setDoc(ref, { lastLoginAt: serverTimestamp() }, { merge: true });
            $("profile-joined").textContent = formatDate(data.createdAt);
            await syncOnLogin(data);
            startLiveSync();
        }
    } catch (error) {
        showSyncError(error);
    }
});

// 切到個人資料頁時更新金幣數字
document.querySelectorAll(".nav-item").forEach((item) => {
    item.addEventListener("click", refreshCoins);
});

// ---------- 雲端自動同步 ----------
// 規則：進度有變動 → 2 秒後自動上傳；切走分頁或關閉網頁 → 馬上上傳；
//      登入時比較「本機」和「雲端」哪邊比較新，用新的那份。
const LOCAL_TIME_KEY = "tomodoro_local_updated";  // 本機進度最後變動時間
const LOCAL_OWNER_KEY = "tomodoro_local_owner";   // 本機進度屬於哪個帳號
const SAVE_DELAY = 3000;            // 進度變動後 3 秒上傳
const MIN_UPLOAD_GAP = 60 * 1000;   // 但最多 1 分鐘上傳一次（專注時每秒都在變，避免用光免費額度）
let lastUploadAt = 0;
let unsubscribeUserDoc = null;

// 分頁編號（和 rooms.js、timersync.js 共用）
const TAB_ID = (() => {
    let id = sessionStorage.getItem("tomodoro_tab_id");
    if (!id) {
        id = "t" + Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => n.toString(36)).join("").slice(0, 12);
        sessionStorage.setItem("tomodoro_tab_id", id);
    }
    return id;
})();

const originalSetItem = Storage.prototype.setItem;
const originalRemoveItem = Storage.prototype.removeItem;

// 網頁剛打開時 tomoto.js 會先寫入一些預設值，那不算使用者的進度，等載入完 1 秒後才開始記錄
let trackChanges = false;
window.addEventListener("load", () => setTimeout(() => { trackChanges = true; }, 1000));

function markLocalChanged() {
    if (!trackChanges) return;
    originalSetItem.call(localStorage, LOCAL_TIME_KEY, String(Date.now()));
    scheduleSave();
}

// 監聽 tomoto.js 對 localStorage 的所有寫入，不用改 tomoto.js
Storage.prototype.setItem = function (key, value) {
    const changed = this === localStorage && key.startsWith(STORAGE_PREFIX) && this.getItem(key) !== String(value);
    originalSetItem.call(this, key, value);
    if (changed) markLocalChanged();
};
Storage.prototype.removeItem = function (key) {
    const changed = this === localStorage && key.startsWith(STORAGE_PREFIX) && this.getItem(key) !== null;
    originalRemoveItem.call(this, key);
    if (changed) markLocalChanged();
};

function scheduleSave() {
    if (!currentUser || !syncReady || saveTimer) return;   // 已經排好上傳了，等它就好
    const delay = Math.max(SAVE_DELAY, lastUploadAt + MIN_UPLOAD_GAP - Date.now());
    if (delay > SAVE_DELAY) syncStatus.textContent = "進度已存在這台裝置，稍後自動同步到雲端";
    saveTimer = setTimeout(uploadProgress, delay);
}

async function uploadProgress() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!currentUser) return;
    lastUploadAt = Date.now();
    const localTime = Number(localStorage.getItem(LOCAL_TIME_KEY)) || Date.now();
    try {
        await setDoc(doc(db, "users", currentUser.uid), {
            progress: readLocalProgress(),
            progressClientTime: localTime,
            progressTab: TAB_ID,
            progressUpdatedAt: serverTimestamp()
        }, { merge: true });
        originalSetItem.call(localStorage, LOCAL_OWNER_KEY, currentUser.uid);
        syncStatus.textContent = `已自動儲存到雲端：${formatTime(new Date())}`;
        retryBtn.hidden = true;
    } catch (error) {
        showSyncError(error);
    }
}

function applyCloudProgress(progress, cloudTime) {
    Object.keys(readLocalProgress()).forEach((key) => originalRemoveItem.call(localStorage, key));
    Object.entries(progress).forEach(([key, value]) => {
        if (key.startsWith(STORAGE_PREFIX)) originalSetItem.call(localStorage, key, value);
    });
    originalSetItem.call(localStorage, LOCAL_TIME_KEY, String(cloudTime || Date.now()));
    originalSetItem.call(localStorage, LOCAL_OWNER_KEY, currentUser.uid);
    location.reload();
}

function cloudTimeOf(data) {
    if (data.progressClientTime) return data.progressClientTime;
    if (data.progressUpdatedAt && data.progressUpdatedAt.toMillis) return data.progressUpdatedAt.toMillis();
    return 0;
}

async function syncOnLogin(data) {
    syncReady = false;
    const hasCloud = !!data.progress;
    const cloudTime = cloudTimeOf(data);
    const localTime = Number(localStorage.getItem(LOCAL_TIME_KEY)) || 0;
    const owner = localStorage.getItem(LOCAL_OWNER_KEY);
    const otherAccount = owner && owner !== currentUser.uid;

    // 這台裝置有「還沒登入時」玩的進度，雲端也有進度 → 讓使用者自己選，避免蓋掉
    if (hasCloud && !owner && localTime > 0) {
        const useCloud = confirm(
            "這台裝置有登入前的進度，雲端也有你的進度。\n\n" +
            "按「確定」：使用雲端的進度\n按「取消」：使用這台裝置的進度（會覆蓋雲端）"
        );
        if (useCloud) {
            syncStatus.textContent = "正在載入雲端進度…";
            applyCloudProgress(data.progress, cloudTime);
            return;
        }
        syncReady = true;
        await uploadProgress();
        return;
    }

    // 雲端比較新，或本機是別的帳號的進度 → 載入雲端
    if (hasCloud && (otherAccount || cloudTime > localTime)) {
        syncStatus.textContent = "正在載入雲端進度…";
        applyCloudProgress(data.progress, cloudTime);
        return;
    }

    syncReady = true;
    if (!hasCloud || localTime > cloudTime) {
        await uploadProgress();            // 本機比較新 → 上傳
    } else {
        originalSetItem.call(localStorage, LOCAL_OWNER_KEY, currentUser.uid);
        syncStatus.textContent = `已同步：${formatTime(new Date(cloudTime))}`;
    }
}

// 其他裝置上傳了比較新的進度 → 直接套用到這個分頁（不用重新整理）
function startLiveSync() {
    if (unsubscribeUserDoc || !currentUser) return;
    unsubscribeUserDoc = onSnapshot(doc(db, "users", currentUser.uid), (snap) => {
        if (snap.metadata.hasPendingWrites || !snap.exists()) return;
        const data = snap.data();

        // 暱稱或大頭貼在別的裝置改了
        if (data.nickname !== profileData.nickname || data.avatarData !== profileData.avatarData) {
            profileData = { ...profileData, nickname: data.nickname, avatarData: data.avatarData };
            showProfile();
        }

        if (!data.progress || data.progressTab === TAB_ID || !syncReady) return;
        const cloudTime = cloudTimeOf(data);
        const localTime = Number(localStorage.getItem(LOCAL_TIME_KEY)) || 0;
        if (cloudTime <= localTime) return;   // 這台的比較新（或一樣），不用套用

        Object.keys(readLocalProgress()).forEach((key) => originalRemoveItem.call(localStorage, key));
        Object.entries(data.progress).forEach(([key, value]) => {
            if (key.startsWith(STORAGE_PREFIX)) originalSetItem.call(localStorage, key, value);
        });
        originalSetItem.call(localStorage, LOCAL_TIME_KEY, String(cloudTime));
        if (window.reloadProgressFromStorage) window.reloadProgressFromStorage();
        refreshCoins();
        syncStatus.textContent = `已同步其他裝置的進度：${formatTime(new Date())}`;
    }, (error) => console.warn("無法即時同步進度", error));
}

// 切換分頁、縮小視窗或關閉網頁時，馬上把還沒存的進度送出
function flushPendingSave() {
    if (saveTimer) uploadProgress();
}
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPendingSave();
});
window.addEventListener("pagehide", flushPendingSave);

// 同步失敗時才出現「重新同步」

function showSyncError(error) {
    console.error(error);
    syncStatus.textContent = `同步失敗：${friendlyError(error)}`;
    retryBtn.hidden = false;
}

retryBtn.addEventListener("click", async () => {
    if (!currentUser) return;
    retryBtn.hidden = true;
    syncStatus.textContent = "重新同步中…";
    if (syncReady) {
        await uploadProgress();
        return;
    }
    // 登入時的比對沒完成 → 重新比對一次
    try {
        const snap = await getDoc(doc(db, "users", currentUser.uid));
        await syncOnLogin(snap.exists() ? snap.data() : {});
    } catch (error) {
        showSyncError(error);
    }
});

// ---------- 修改暱稱 ----------
const nameView = $("name-view");
const nameForm = $("name-form");
const nameInput = $("name-input");

function toggleNameEdit(editing) {
    nameView.hidden = editing;
    nameForm.hidden = !editing;
    if (editing) {
        nameInput.value = $("profile-name").textContent;
        nameInput.focus();
        nameInput.select();
    }
}

$("name-edit-btn").addEventListener("click", () => toggleNameEdit(true));
$("name-cancel-btn").addEventListener("click", () => toggleNameEdit(false));
nameInput.addEventListener("keydown", (e) => { if (e.key === "Escape") toggleNameEdit(false); });

nameForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentUser) return;
    const nickname = nameInput.value.trim();
    if (!nickname) {
        editStatus.textContent = "暱稱不能是空的喔。";
        return;
    }
    try {
        await setDoc(doc(db, "users", currentUser.uid), { nickname }, { merge: true });
        profileData.nickname = nickname;
        showProfile();
        toggleNameEdit(false);
        editStatus.textContent = `之後角色會叫你「${nickname}」`;
    } catch (error) {
        console.error(error);
        editStatus.textContent = friendlyError(error);
    }
});

// ---------- 更換大頭貼 ----------
// 把照片裁成正方形、縮成 256×256 的 JPEG，直接存進 Firestore（不需要付費的 Storage）
const AVATAR_SIZE = 256;

function loadImage(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("image-load-failed")); };
        img.src = url;
    });
}

async function makeAvatar(file) {
    const img = await loadImage(file);
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const sx = (img.naturalWidth - side) / 2;
    const sy = (img.naturalHeight - side) / 2;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = AVATAR_SIZE;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, AVATAR_SIZE, AVATAR_SIZE);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE);
    return canvas.toDataURL("image/jpeg", 0.85);
}

$("avatar-input").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file || !currentUser) return;
    if (!file.type.startsWith("image/")) {
        editStatus.textContent = "請選擇圖片檔。";
        return;
    }
    editStatus.textContent = "大頭貼上傳中…";
    try {
        const avatarData = await makeAvatar(file);
        await setDoc(doc(db, "users", currentUser.uid), { avatarData }, { merge: true });
        profileData.avatarData = avatarData;
        showProfile();
        editStatus.textContent = "大頭貼已更新";
    } catch (error) {
        console.error(error);
        editStatus.textContent = error.message === "image-load-failed"
            ? "這張圖片讀不出來，換一張試試（例如 JPG 或 PNG）。"
            : friendlyError(error);
    }
});

$("avatar-reset-btn").addEventListener("click", async () => {
    if (!currentUser) return;
    try {
        await setDoc(doc(db, "users", currentUser.uid), { avatarData: "" }, { merge: true });
        profileData.avatarData = "";
        showProfile();
        editStatus.textContent = "已恢復 Google 頭像";
    } catch (error) {
        console.error(error);
        editStatus.textContent = friendlyError(error);
    }
});
