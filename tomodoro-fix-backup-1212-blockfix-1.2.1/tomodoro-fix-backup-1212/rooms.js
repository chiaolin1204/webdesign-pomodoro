// ==========================================
// 多人連線：讀書室（邀請碼加入）＋即時查看朋友的專注狀態
// ==========================================
import { getApp } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.0.0/firebase-auth.js";
import {
    getFirestore, doc, collection, getDoc, setDoc, updateDoc, deleteDoc,
    onSnapshot, writeBatch, serverTimestamp, deleteField
} from "https://www.gstatic.com/firebasejs/11.0.0/firebase-firestore.js";

// auth.js 已經初始化 Firebase，這裡直接沿用
const app = getApp();
const auth = getAuth(app);
const db = getFirestore(app);

const $ = (id) => document.getElementById(id);
const OFFLINE_AFTER = 5 * 60 * 1000;      // 超過 5 分鐘沒有回報就顯示離線
const HEARTBEAT_EVERY = 2 * 60 * 1000;    // 每 2 分鐘回報一次「我還在」
const SHARE_TASK_KEY = "tomodoro_share_task";
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 拿掉容易看錯的 0/O、1/I/L

let currentUser = null;
let myRooms = {};            // { roomId: { name } }
let currentRoomId = null;
let currentRoom = null;      // { name, inviteCode, ownerUid }
let members = [];
let unsubscribeMembers = null;
let tickTimer = null;
let heartbeatTimer = null;
let pushTimer = null;
let pendingInviteCode = new URLSearchParams(location.search).get("room");
let serverOffset = 0;        // 伺服器時間 - 這台裝置的時間（用來校正每台裝置時鐘不一樣的問題）
let cleanedRooms = new Set();

// 每個分頁有自己的編號（存在 sessionStorage，每個分頁各自一份）
// 同一個帳號開好幾個分頁或好幾台裝置時，各自寫自己的那一格，不會互相覆蓋
const DEVICE_KEY = "tomodoro_tab_id";
const DEVICE_ID = (() => {
    let id = sessionStorage.getItem(DEVICE_KEY);
    if (!id) {
        id = "t" + Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => n.toString(36)).join("").slice(0, 12);
        sessionStorage.setItem(DEVICE_KEY, id);
    }
    return id;
})();

// ---------- 小工具 ----------
function goToPage(pageId) {
    const navItem = [...document.querySelectorAll(".nav-item")]
        .find((item) => (item.getAttribute("onclick") || "").includes(`'${pageId}'`));
    if (navItem) navItem.click();
    else window.switchPage(pageId);
}

function getLocalDateKey(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatClock(ms) {
    const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
    return `${String(Math.floor(totalSeconds / 60)).padStart(2, "0")}:${String(totalSeconds % 60).padStart(2, "0")}`;
}

function formatHoursMinutes(ms) {
    const totalMinutes = Math.floor(Math.max(0, ms) / 60000);
    return `${Math.floor(totalMinutes / 60)}:${String(totalMinutes % 60).padStart(2, "0")}`;
}

function toMillis(value) {
    if (!value) return 0;
    if (typeof value === "number") return value;
    if (value.toMillis) return value.toMillis();
    return new Date(value).getTime();
}

function makeInviteCode() {
    let code = "";
    const random = crypto.getRandomValues(new Uint32Array(6));
    random.forEach((n) => { code += CODE_CHARS[n % CODE_CHARS.length]; });
    return code;
}

function showMessage(text, isError = false) {
    const el = $("rooms-message");
    el.textContent = text;
    el.classList.toggle("is-error", isError);
}

function toast(text) {
    const el = $("room-toast");
    el.textContent = text;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { el.textContent = ""; }, 2500);
}

function friendlyError(error) {
    const code = error && error.code ? error.code : "";
    if (code === "permission-denied") return "沒有權限，請確認 Firestore 規則已更新。";
    if (code === "unavailable") return "連線不穩定，請稍後再試。";
    return "發生錯誤，請稍後再試。";
}

// ---------- 我的公開狀態 ----------
function isSharingTask() {
    return localStorage.getItem(SHARE_TASK_KEY) === "true";
}

function myProfile() {
    const profile = window.tomodoroProfile || {};
    return {
        nickname: profile.nickname || (currentUser && currentUser.displayName) || "Tomodoro 使用者",
        photo: profile.photo || (currentUser && currentUser.photoURL) || "",
        // 角色穿搭（讓朋友在專注計時頁看到你的角色）
        avatar: window.getAvatarConfig ? window.getAvatarConfig() : null
    };
}

// 這台裝置的狀態
// 不存「幾點結束」，改存「還剩多久」＋伺服器時間（lastSeen），
// 朋友那邊用伺服器時間換算，就不會受到各自電腦時鐘不準的影響
// 記住這個分頁「最後一次操作」的時間（開始、暫停、切換專注／休息、重置）
// 定時回報不算操作，所以這個時間只有在狀態真的改變時才會更新
let lastStatusKey = "";
let statusChangedAt = Date.now();

function myDeviceEntry(statusOverride) {
    const timer = window.getTimerState ? window.getTimerState() : { status: "idle", todayFocusMs: 0 };
    const now = Date.now();
    const status = statusOverride || timer.status;
    let remainingMs = null;
    if ((status === "focusing" || status === "break") && timer.phaseEndsAt) remainingMs = Math.max(0, timer.phaseEndsAt - now);
    else if (status === "paused") remainingMs = timer.remainingMs || null;

    const statusKey = `${status}|${timer.phaseEndsAt || ""}|${status === "paused" ? timer.remainingMs : ""}`;
    if (statusKey !== lastStatusKey && status !== "offline") {
        lastStatusKey = statusKey;
        statusChangedAt = now;
    }
    return {
        changedAgoMs: now - statusChangedAt,
        status,
        remainingMs,
        taskName: isSharingTask() ? (timer.taskName || "") : "",
        todayFocusMs: timer.todayFocusMs || 0,
        todayKey: getLocalDateKey(),
        statusUpdatedAt: now,
        lastSeen: serverTimestamp()
    };
}

function myMemberFields(statusOverride) {
    return {
        ...myProfile(),
        lastSeen: serverTimestamp(),
        devices: { [DEVICE_ID]: myDeviceEntry(statusOverride) }
    };
}

// 把我的最新狀態寫到每一個我加入的讀書室（只寫自己這台裝置的那一格）
async function pushMyStatus(statusOverride) {
    clearTimeout(pushTimer);
    pushTimer = null;
    if (!currentUser) return;
    const fields = myMemberFields(typeof statusOverride === "string" ? statusOverride : undefined);
    await Promise.all(Object.keys(myRooms).map((roomId) =>
        setDoc(doc(db, "rooms", roomId, "members", currentUser.uid), fields, { merge: true })
            .catch((error) => console.warn("更新讀書室狀態失敗", roomId, error))
    ));
}

function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushMyStatus, 400);
}

window.addEventListener("tomodoro:timer", () => schedulePush());
window.addEventListener("tomodoro:user", () => schedulePush());
window.addEventListener("tomodoro:avatar", () => schedulePush());
window.addEventListener("pagehide", () => {
    if (currentUser && Object.keys(myRooms).length) pushMyStatus("offline");
});
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    renderMembers();   // 切回來時馬上重畫，不要讓畫面停在背景時最後一次的數字
    if (currentUser) pushMyStatus();
    // 註：切到背景時不送「離線」，手機關螢幕讀書時才不會被誤判
});

// ---------- 登入狀態 ----------
onAuthStateChanged(auth, async (user) => {
    currentUser = user;
    closeRoom();
    clearInterval(heartbeatTimer);
    $("rooms-login-hint").hidden = !!user;
    $("rooms-lobby").hidden = !user;
    $("room-view").hidden = true;

    if (!user) {
        myRooms = {};
        stopCompanion();
        if (pendingInviteCode) goToPage("page-rooms");
        return;
    }

    try {
        const snap = await getDoc(doc(db, "users", user.uid));
        myRooms = (snap.exists() && snap.data().rooms) || {};
    } catch (error) {
        console.error(error);
        myRooms = {};
    }
    renderRoomList();
    startCompanion();
    pushMyStatus();
    heartbeatTimer = setInterval(() => pushMyStatus(), HEARTBEAT_EVERY);

    // 從邀請連結進來：自動帶入邀請碼
    if (pendingInviteCode) {
        $("room-code-input").value = pendingInviteCode.toUpperCase();
        pendingInviteCode = null;
        history.replaceState(null, "", location.pathname);
        goToPage("page-rooms");
        showMessage("已帶入朋友的邀請碼，按「加入」就能進入讀書室。");
    }
});

$("rooms-go-login-btn").addEventListener("click", () => goToPage("page-profile"));

// ---------- 讀書室列表 ----------
function renderRoomList() {
    const list = $("rooms-list");
    list.innerHTML = "";
    const entries = Object.entries(myRooms).sort((a, b) => (b[1].joinedAt || 0) - (a[1].joinedAt || 0));
    if (entries.length === 0) {
        const empty = document.createElement("p");
        empty.className = "rooms-empty";
        empty.textContent = "還沒有加入任何讀書室，建立一個或輸入朋友的邀請碼吧！";
        list.appendChild(empty);
        return;
    }
    entries.forEach(([roomId, info]) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "room-list-item";
        const icon = document.createElement("span");
        icon.className = "room-list-icon";
        icon.innerHTML = '<i class="fa-solid fa-book-open"></i>';
        const name = document.createElement("span");
        name.className = "room-list-name";
        name.textContent = info.name || "讀書室";
        const arrow = document.createElement("i");
        arrow.className = "fa-solid fa-chevron-right room-list-arrow";
        button.append(icon, name, arrow);
        button.addEventListener("click", () => openRoom(roomId));
        list.appendChild(button);
    });
}

async function rememberRoom(roomId, name) {
    myRooms[roomId] = { name, joinedAt: Date.now() };
    await setDoc(doc(db, "users", currentUser.uid), { rooms: { [roomId]: myRooms[roomId] } }, { merge: true });
    renderRoomList();
    setCompanionRoom(roomId);
}

// 建立讀書室
$("room-create-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentUser) return;
    const name = $("room-name-input").value.trim();
    if (!name) return;
    showMessage("建立中…");

    for (let attempt = 0; attempt < 3; attempt++) {
        const roomRef = doc(collection(db, "rooms"));
        const code = makeInviteCode();
        try {
            const batch = writeBatch(db);
            batch.set(roomRef, { name, ownerUid: currentUser.uid, inviteCode: code, createdAt: serverTimestamp() });
            batch.set(doc(db, "inviteCodes", code), { roomId: roomRef.id, ownerUid: currentUser.uid });
            batch.set(doc(db, "rooms", roomRef.id, "members", currentUser.uid), {
                ...myMemberFields(), inviteCode: code, joinedAt: serverTimestamp()
            });
            await batch.commit();
            await rememberRoom(roomRef.id, name);
            $("room-name-input").value = "";
            showMessage("");
            openRoom(roomRef.id);
            return;
        } catch (error) {
            // 邀請碼剛好重複時會被規則擋下，換一組再試
            if (attempt === 2) {
                console.error(error);
                showMessage(friendlyError(error), true);
            }
        }
    }
});

// 用邀請碼加入
$("room-code-input").addEventListener("input", (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
});

$("room-join-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!currentUser) return;
    const code = $("room-code-input").value.trim().toUpperCase();
    if (code.length !== 6) {
        showMessage("邀請碼是 6 個英文或數字。", true);
        return;
    }
    showMessage("加入中…");
    try {
        const codeSnap = await getDoc(doc(db, "inviteCodes", code));
        if (!codeSnap.exists()) {
            showMessage("找不到這個邀請碼，請再確認一次。", true);
            return;
        }
        const roomId = codeSnap.data().roomId;
        if (!myRooms[roomId]) {
            await setDoc(doc(db, "rooms", roomId, "members", currentUser.uid), {
                ...myMemberFields(), inviteCode: code, joinedAt: serverTimestamp()
            });
            const roomSnap = await getDoc(doc(db, "rooms", roomId));
            await rememberRoom(roomId, roomSnap.exists() ? roomSnap.data().name : "讀書室");
        }
        $("room-code-input").value = "";
        showMessage("");
        openRoom(roomId);
    } catch (error) {
        console.error(error);
        showMessage(friendlyError(error), true);
    }
});

// ---------- 讀書室內 ----------
async function openRoom(roomId) {
    closeRoom();
    currentRoomId = roomId;
    setCompanionRoom(roomId);   // 最後打開的讀書室，就是專注計時頁顯示的夥伴
    $("rooms-lobby").hidden = true;
    $("room-view").hidden = false;
    $("room-name").textContent = (myRooms[roomId] && myRooms[roomId].name) || "讀書室";
    $("room-code").textContent = "";
    $("room-member-count").textContent = "";
    $("room-members").innerHTML = "";
    $("share-task-toggle").checked = isSharingTask();

    try {
        const roomSnap = await getDoc(doc(db, "rooms", roomId));
        if (!roomSnap.exists()) throw new Error("room-missing");
        currentRoom = roomSnap.data();
        $("room-name").textContent = currentRoom.name;
        $("room-code").textContent = currentRoom.inviteCode;
    } catch (error) {
        console.error(error);
        backToLobby("這個讀書室已經不存在，或你已經不是成員了。");
        return;
    }

    // 監聽成員：任何人狀態一改變，這裡就會收到最新資料
    unsubscribeMembers = onSnapshot(
        collection(db, "rooms", roomId, "members"),
        (snap) => {
            members = snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
            updateServerOffset();
            cleanOldDevices(roomId);
            renderMembers();
        },
        (error) => {
            console.error(error);
            backToLobby("無法讀取這個讀書室。");
        }
    );
    tickTimer = setInterval(renderMembers, 1000);
}

function closeRoom() {
    if (unsubscribeMembers) unsubscribeMembers();
    unsubscribeMembers = null;
    clearInterval(tickTimer);
    tickTimer = null;
    currentRoomId = null;
    currentRoom = null;
    members = [];
}

function backToLobby(message = "") {
    closeRoom();
    $("room-view").hidden = true;
    $("rooms-lobby").hidden = !currentUser;
    renderRoomList();
    showMessage(message, !!message);
}

$("room-back-btn").addEventListener("click", () => backToLobby());

// 只複製 6 碼邀請碼（已經開著番茄鐘的朋友，直接貼到「加入讀書室」就好，不用開新分頁）
async function copyInviteCode() {
    if (!currentRoom) return;
    try {
        await navigator.clipboard.writeText(currentRoom.inviteCode);
        toast(`已複製邀請碼 ${currentRoom.inviteCode}`);
    } catch {
        prompt("複製這組邀請碼傳給朋友：", currentRoom.inviteCode);
    }
}
$("room-copy-code-btn").addEventListener("click", copyInviteCode);
$("room-code").addEventListener("click", copyInviteCode);
$("room-code").title = "點一下複製邀請碼";

$("room-copy-btn").addEventListener("click", async () => {
    if (!currentRoom) return;
    const link = `${location.origin}${location.pathname}?room=${currentRoom.inviteCode}`;
    try {
        await navigator.clipboard.writeText(link);
        toast("已複製邀請連結");
    } catch {
        prompt("複製這個連結傳給朋友：", link);
    }
});

$("share-task-toggle").addEventListener("change", (e) => {
    localStorage.setItem(SHARE_TASK_KEY, String(e.target.checked));
    pushMyStatus();
    toast(e.target.checked ? "朋友會看到你的任務名稱" : "已隱藏任務名稱");
});

$("room-leave-btn").addEventListener("click", async () => {
    if (!currentUser || !currentRoomId) return;
    if (!confirm("確定要離開這個讀書室嗎？之後可以再用邀請碼加入。")) return;
    const roomId = currentRoomId;
    try {
        await deleteDoc(doc(db, "rooms", roomId, "members", currentUser.uid));
        await updateDoc(doc(db, "users", currentUser.uid), { [`rooms.${roomId}`]: deleteField() });
        delete myRooms[roomId];
        if (companionRoomId === roomId) startCompanion();
        backToLobby();
        showMessage("已離開讀書室。");
    } catch (error) {
        console.error(error);
        toast(friendlyError(error));
    }
});

// ---------- 時間校正 ----------
// 從「我自己剛寫入的資料」算出：伺服器時間 - 我的時間
function updateServerOffset() {
    const me = currentUser && members.find((m) => m.uid === currentUser.uid);
    const entry = me && me.devices && me.devices[DEVICE_ID];
    const server = entry && toMillis(entry.lastSeen);
    if (server && entry.statusUpdatedAt) serverOffset = server - entry.statusUpdatedAt;
}

// 刪掉自己已經關掉的分頁紀錄（離線超過 10 分鐘，或超過 2 天沒消息）
function cleanOldDevices(roomId) {
    if (cleanedRooms.has(roomId) || !currentUser) return;
    const me = members.find((m) => m.uid === currentUser.uid);
    if (!me || !me.devices) return;
    cleanedRooms.add(roomId);
    const old = Object.entries(me.devices)
        .filter(([id, d]) => {
            if (id === DEVICE_ID) return false;
            const age = Date.now() + serverOffset - (toMillis(d.lastSeen) || 0);
            return (d.status === "offline" && age > 10 * 60 * 1000) || age > 2 * 24 * 60 * 60 * 1000;
        })
        .map(([id]) => id);
    if (old.length === 0) return;
    const updates = {};
    old.forEach((id) => { updates[`devices.${id}`] = deleteField(); });
    updateDoc(doc(db, "rooms", roomId, "members", currentUser.uid), updates).catch(() => {});
}

// ---------- 判斷每個人現在的狀態 ----------
// 規則（所有時間都換算成伺服器時間來比）：
// - 主動關掉網站：會送出 offline，馬上顯示離線
// - 專注中／休息中：以這一段的結束時間為準（手機關螢幕時程式會暫停、不會回報），
//   結束時間過了 5 分鐘還沒有新消息才算離線
// - 閒置／暫停：超過 5 分鐘沒有回報就算離線
// - 同一個人開好幾台裝置：取「最活躍」的那台（專注中 > 休息中 > 暫停中 > 閒置 > 離線）
const STATUS_TEXT = {
    focusing: "專注中",
    break: "休息中",
    paused: "暫停中",
    idle: "閒置",
    offline: "離線"
};
const STATUS_ORDER = { focusing: 0, break: 1, paused: 2, idle: 3, offline: 4 };

function getDevices(member) {
    if (member.devices) return Object.entries(member.devices).map(([id, d]) => ({ ...d, id }));
    // 舊版資料（還沒有分裝置）
    const remainingMs = member.phaseEndsAt ? member.phaseEndsAt - (member.statusUpdatedAt || 0) : member.remainingMs;
    return [{ ...member, remainingMs }];
}

function getDeviceInfo(device, serverNow) {
    const writtenAt = toMillis(device.lastSeen) || ((device.statusUpdatedAt || 0) + serverOffset);
    let status = device.status || "idle";
    const endsAt = (status === "focusing" || status === "break") && device.remainingMs != null
        ? writtenAt + device.remainingMs
        : null;

    const deadline = Math.max(writtenAt + OFFLINE_AFTER, endsAt ? endsAt + OFFLINE_AFTER : 0);
    if (status === "offline" || serverNow > deadline) status = "offline";

    let clock = "";
    if (status === "focusing" || status === "break") clock = formatClock((endsAt || serverNow) - serverNow);
    else if (status === "paused" && device.remainingMs) clock = formatClock(device.remainingMs);

    let today = device.todayKey === getLocalDateKey() ? (device.todayFocusMs || 0) : 0;
    if (status === "focusing" && endsAt) today += Math.max(0, Math.min(serverNow, endsAt) - writtenAt);

    // 最後操作時間（換算成伺服器時間）；舊版資料沒有這個欄位，就用回報時間代替
    const changedAt = writtenAt - (device.changedAgoMs || 0);
    return { status, clock, today, taskName: device.taskName || "", changedAt, id: device.id || "" };
}

function getLiveInfo(member, serverNow) {
    const infos = getDevices(member).map((d) => getDeviceInfo(d, serverNow));
    if (infos.length === 0) return { status: "offline", clock: "", today: 0, taskName: "" };
    // 同一個帳號有好幾個分頁時：
    // 1. 正在計時的（專注／休息／暫停）優先於閒置，閒置優先於離線
    // 2. 同一級裡，選「最後操作」的那個分頁（最後按開始／暫停／重置的）
    //    → 新瀏覽器按下開始，就會蓋過已經關掉、但來不及送出離線的舊瀏覽器
    // 3. 再用分頁編號固定順序，避免畫面跳動
    const level = (status) => (status === "offline" ? 2 : status === "idle" ? 1 : 0);
    infos.sort((a, b) =>
        (level(a.status) - level(b.status))
        || (b.changedAt - a.changedAt)
        || a.id.localeCompare(b.id));
    const best = infos[0];
    return { ...best, today: Math.max(...infos.map((i) => i.today)) };
}

// ---------- 成員卡片 ----------
function renderMembers() {
    const container = $("room-members");
    if (!currentRoomId) return;
    const serverNow = Date.now() + serverOffset;
    const list = members
        .map((m) => ({ ...m, live: getLiveInfo(m, serverNow) }))
        .sort((a, b) => (STATUS_ORDER[a.live.status] - STATUS_ORDER[b.live.status]) || (b.live.today - a.live.today));

    const onlineCount = list.filter((m) => m.live.status !== "offline").length;
    const focusingCount = list.filter((m) => m.live.status === "focusing").length;
    $("room-member-count").textContent = `${list.length} 位成員 · ${onlineCount} 人在線 · ${focusingCount} 人專注中`;

    container.innerHTML = "";
    list.forEach((member) => {
        const card = document.createElement("div");
        card.className = `member-card status-${member.live.status}`;
        if (currentUser && member.uid === currentUser.uid) card.classList.add("is-me");

        const avatar = document.createElement("div");
        avatar.className = "member-avatar";
        if (member.photo) {
            const img = document.createElement("img");
            img.src = member.photo;
            img.alt = "";
            img.referrerPolicy = "no-referrer";
            avatar.appendChild(img);
        } else {
            avatar.textContent = (member.nickname || "?").slice(0, 1);
        }
        const dot = document.createElement("span");
        dot.className = "member-dot";
        avatar.appendChild(dot);

        const name = document.createElement("div");
        name.className = "member-name";
        name.textContent = member.nickname || "朋友";
        if (card.classList.contains("is-me")) {
            const me = document.createElement("span");
            me.className = "member-me";
            me.textContent = "（你）";
            name.appendChild(me);
        }

        const badge = document.createElement("span");
        badge.className = "member-status";
        badge.textContent = STATUS_TEXT[member.live.status] || "閒置";

        const clock = document.createElement("div");
        clock.className = "member-clock";
        clock.textContent = member.live.clock || "--:--";

        const task = document.createElement("div");
        task.className = "member-task";
        task.textContent = member.live.taskName ? `📖 ${member.live.taskName}` : "";

        const today = document.createElement("div");
        today.className = "member-today";
        today.textContent = `今日 ${formatHoursMinutes(member.live.today)}`;

        card.append(avatar, name, badge, clock, task, today);

        // 選擇要在專注計時頁互動的夥伴
        if (!card.classList.contains("is-me")) {
            const chosen = isChosenPartner(currentRoomId, member.uid);
            const pickBtn = document.createElement("button");
            pickBtn.type = "button";
            pickBtn.className = "member-partner-btn" + (chosen ? " is-chosen" : "");
            pickBtn.textContent = chosen ? "✓ 互動夥伴" : "選為互動夥伴";
            pickBtn.title = chosen
                ? "再按一次取消，改成隨機挑一位正在專注的朋友"
                : "他專注時，他的角色會出現在你的專注計時頁，和你的角色互動";
            pickBtn.addEventListener("click", () => {
                setChosenPartner(currentRoomId, chosen ? null : member.uid);
            });
            card.appendChild(pickBtn);
        }
        container.appendChild(card);
    });
}


// ==========================================
// 互動夥伴：在「專注計時」頁，把一位正在專注的朋友角色放在你的角色旁邊
// - 只顯示「一位」，而且只顯示正在專注（或專注中的休息、暫停）的朋友
// - 在「多人連線」的讀書室裡可以選要和誰互動；沒選就隨機挑一位正在專注的
// - 兩個角色會依照雙方狀態聊天，互相鼓勵、督促對方專注
// ==========================================
const COMPANION_KEY = "tomodoro_companion_room";
const PARTNER_KEY = "tomodoro_partner";          // 使用者選的互動夥伴 {roomId, uid}
const CHEER_COOLDOWN = 30 * 1000;                // 對同一個朋友，30 秒只能加油一次
const LINE_GAP = 3400;                           // 一來一往對話，每句間隔
const PARTNER_ACTIVE = ["focusing", "break", "paused"];
const MODE_KEY = "tomodoro_partner_mode";        // "duo"＝連線（預設）、"solo"＝單人

let companionRoomId = null;
let companionMembers = [];
let unsubscribeCompanion = null;
let companionTick = null;
let companionFirstSnapshot = true;
let seenCheers = {};             // uid → 已處理過的加油 id
let lastCheerSentAt = {};        // uid → 我上次幫他加油的時間

let partnerUid = null;           // 目前畫面上的夥伴
let randomPartnerUid = null;     // 沒有指定時，隨機挑到的夥伴
let partnerAvatarKey = "";
let partnerLastStatus = null;
let myLastStatus = null;
let nextAmbientAt = 0;
let lastDialogueAt = 0;
let dialogueTimers = [];

const partnerStage = $("partner-stage");
const characterStage = $("character-stage");
const partnerBox = $("partner-box");
const partnerAvatar = $("partner-avatar");
const partnerNameEl = $("partner-name");
const partnerStatusEl = $("partner-status");
const partnerSwitchBtn = $("partner-switch-btn");
const partnerToast = $("partner-toast");
const partnerBubble = $("partner-speech-bubble");
const partnerSpeechName = $("partner-speech-name");
const partnerSpeechText = $("partner-speech-text");

// ---------- 選擇夥伴 ----------
function getChosenPartner() {
    try { return JSON.parse(localStorage.getItem(PARTNER_KEY)) || null; } catch (error) { return null; }
}

function setChosenPartner(roomId, uid) {
    if (uid) localStorage.setItem(MODE_KEY, "duo");   // 選了夥伴就切回連線模式
    if (uid) localStorage.setItem(PARTNER_KEY, JSON.stringify({ roomId, uid }));
    else localStorage.removeItem(PARTNER_KEY);
    if (roomId) setCompanionRoom(roomId);
    renderPartner();
    if (currentRoomId) renderMembers();
}

function isChosenPartner(roomId, uid) {
    const chosen = getChosenPartner();
    return !!chosen && chosen.roomId === roomId && chosen.uid === uid;
}

// ---------- 單人／連線模式 ----------
const modeBox = $("partner-mode");
const modeHint = $("partner-mode-hint");

function getPartnerMode() {
    return localStorage.getItem(MODE_KEY) === "solo" ? "solo" : "duo";
}

function renderModeToggle(hasPartner) {
    if (!modeBox) return;
    const show = !!currentUser && Object.keys(myRooms).length > 0;
    modeBox.hidden = !show;
    if (!show) return;
    const mode = getPartnerMode();
    modeBox.querySelectorAll(".partner-mode-btn").forEach((btn) => {
        const active = btn.dataset.mode === mode;
        btn.classList.toggle("is-active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    modeHint.textContent = mode === "duo" && !hasPartner ? "等朋友開始專注…" : "";
}

if (modeBox) {
    modeBox.addEventListener("click", (event) => {
        const btn = event.target.closest(".partner-mode-btn");
        if (!btn) return;
        localStorage.setItem(MODE_KEY, btn.dataset.mode);
        renderPartner();
    });
}

// ---------- 監聽讀書室 ----------
function startCompanion() {
    const ids = Object.keys(myRooms);
    if (!currentUser || ids.length === 0) {
        subscribeCompanion(null);
        return;
    }
    const chosen = getChosenPartner();
    const saved = localStorage.getItem(COMPANION_KEY);
    const latest = ids.sort((a, b) => (myRooms[b].joinedAt || 0) - (myRooms[a].joinedAt || 0))[0];
    const roomId = (chosen && myRooms[chosen.roomId] && chosen.roomId) || (saved && myRooms[saved] && saved) || latest;
    subscribeCompanion(roomId);
}

function stopCompanion() {
    subscribeCompanion(null);
}

function setCompanionRoom(roomId) {
    if (!roomId || roomId === companionRoomId) return;
    localStorage.setItem(COMPANION_KEY, roomId);
    subscribeCompanion(roomId);
}

function subscribeCompanion(roomId) {
    if (unsubscribeCompanion) unsubscribeCompanion();
    unsubscribeCompanion = null;
    clearInterval(companionTick);
    companionTick = null;
    companionRoomId = roomId;
    companionMembers = [];
    companionFirstSnapshot = true;
    randomPartnerUid = null;
    setPartner(null);
    if (!roomId) return;

    unsubscribeCompanion = onSnapshot(
        collection(db, "rooms", roomId, "members"),
        (snap) => {
            companionMembers = snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
            updateServerOffsetFrom(companionMembers);
            handleCheers();
            renderPartner();
            companionFirstSnapshot = false;
        },
        (error) => {
            console.warn("無法讀取讀書夥伴", error);
            subscribeCompanion(null);
        }
    );
    companionTick = setInterval(renderPartner, 1000);
}

function updateServerOffsetFrom(list) {
    const me = currentUser && list.find((m) => m.uid === currentUser.uid);
    const entry = me && me.devices && me.devices[DEVICE_ID];
    const server = entry && toMillis(entry.lastSeen);
    if (server && entry.statusUpdatedAt) serverOffset = server - entry.statusUpdatedAt;
}

function myTimerStatus() {
    return window.getTimerState ? window.getTimerState().status : "idle";
}

function liveOthers() {
    const serverNow = Date.now() + serverOffset;
    return companionMembers
        .filter((m) => currentUser && m.uid !== currentUser.uid)
        .map((m) => ({ ...m, live: getLiveInfo(m, serverNow) }));
}

// 決定要和誰互動：指定的夥伴（有在專注）> 原本隨機到的 > 隨機挑一位正在專注的
function pickPartner(others) {
    const active = others.filter((m) => PARTNER_ACTIVE.includes(m.live.status));
    const chosen = getChosenPartner();
    if (chosen && chosen.roomId === companionRoomId) {
        const found = active.find((m) => m.uid === chosen.uid);
        if (found) return found;
    }
    const kept = active.find((m) => m.uid === randomPartnerUid);
    if (kept) return kept;
    const focusing = active.filter((m) => m.live.status === "focusing");
    const pool = focusing.length ? focusing : active;
    const picked = pool.length ? pool[Math.floor(Math.random() * pool.length)] : null;
    randomPartnerUid = picked ? picked.uid : null;
    return picked;
}

// ---------- 說話 ----------
function myName() {
    return myProfile().nickname;
}

function fill(text, partner) {
    return text.replaceAll("{me}", myName()).replaceAll("{p}", (partner && partner.nickname) || "夥伴");
}

function meSay(text) {
    if (window.TomodoroSpeech && window.TomodoroSpeech.show) window.TomodoroSpeech.show(text);
}

let partnerTalkTimer = null;
let partnerHideTimer = null;
function partnerSay(text) {
    if (!partnerBubble || !partnerUid) return;
    clearTimeout(partnerHideTimer);
    clearInterval(partnerTalkTimer);
    const member = companionMembers.find((m) => m.uid === partnerUid);
    partnerSpeechName.textContent = `${(member && member.nickname) || "夥伴"}：`;
    partnerSpeechText.textContent = text;
    partnerBubble.classList.remove("is-visible", "is-fading-out");
    void partnerBubble.offsetWidth;
    partnerBubble.classList.add("is-visible");
    document.body.classList.add("partner-speaking");

    // 嘴巴一開一合＋小跳一下
    const length = text.replace(/\s/g, "").length;
    const talkMs = Math.min(4200, Math.max(900, length * 130));
    let open = false;
    const startedAt = Date.now();
    partnerTalkTimer = setInterval(() => {
        open = !open && Date.now() - startedAt < talkMs;
        if (window.setBuddyMouth) window.setBuddyMouth(partnerAvatar, open);
        if (Date.now() - startedAt >= talkMs) {
            clearInterval(partnerTalkTimer);
            if (window.setBuddyMouth) window.setBuddyMouth(partnerAvatar, false);
        }
    }, 145);
    flashPartner("is-talking", 700);

    partnerHideTimer = setTimeout(() => {
        partnerBubble.classList.remove("is-visible");
        partnerBubble.classList.add("is-fading-out");
        document.body.classList.remove("partner-speaking");
        partnerHideTimer = setTimeout(() => partnerBubble.classList.remove("is-fading-out"), 1200);
    }, Math.max(3800, length * 190));
}

function hidePartnerBubble() {
    clearTimeout(partnerHideTimer);
    clearInterval(partnerTalkTimer);
    if (partnerBubble) partnerBubble.classList.remove("is-visible", "is-fading-out");
    document.body.classList.remove("partner-speaking");
}

// 一段對話：[["p" 或 "me", 句子], ...]，一句一句輪流講
function playDialogue(lines, partner) {
    dialogueTimers.forEach(clearTimeout);
    dialogueTimers = [];
    lastDialogueAt = Date.now();
    lines.forEach(([who, text], index) => {
        dialogueTimers.push(setTimeout(() => {
            if (!partnerUid) return;
            const line = fill(text, partner);
            if (who === "p") partnerSay(line);
            else meSay(line);
        }, index * LINE_GAP));
    });
}

function pick(list) {
    return list[Math.floor(Math.random() * list.length)];
}

// ---------- 對話台詞 ----------
// p = 夥伴，me = 你的角色。{me}、{p} 會換成雙方暱稱
const DIALOGUES = {
    hello: [
        [["p", "嗨 {me}！今天也一起專注吧！"], ["me", "好呀 {p}，請多指教～"]],
        [["p", "{me} 你來啦！我們一起種番茄 🍅"], ["me", "走吧！今天也要收成滿滿！"]]
    ],
    // 兩個人都在專注：很少講話，只小聲互相打氣
    bothFocus: [
        [["me", "{p}，還撐得住嗎？"], ["p", "可以！我們一起撐過這顆番茄！"]],
        [["p", "（小聲）{me}，加油喔…"], ["me", "（小聲）你也是！"]],
        [["me", "有你在旁邊，比較不想滑手機了"], ["p", "我也是！我們互相盯著～"]],
        [["p", "專心的你很帥氣喔 ✨"], ["me", "嘿嘿，你也是！繼續衝！"]]
    ],
    // 夥伴在專注、你還沒開始：夥伴督促你
    nudge: [
        [["p", "{me}～我已經開始囉，你也快按開始！"], ["me", "好啦好啦，馬上來！"]],
        [["p", "一個人專注好孤單…{me} 來陪我嘛"], ["me", "等我一下，我準備好就開始！"]],
        [["p", "現在開始的話，我們可以一起休息喔！"], ["me", "聽起來不錯，衝了！"]],
        [["p", "{me}，不要再拖了啦 😤"], ["me", "被抓到了…我現在就開始！"]]
    ],
    // 你在專注、夥伴在休息
    partnerBreak: [
        [["p", "我先休息一下，{me} 繼續加油！"], ["me", "收到！等等換我休息～"]],
        [["p", "喝口水回來了嗎？我還在休息～"], ["me", "我還在專注，等等再聊！"]]
    ],
    // 你在休息、夥伴在專注
    meBreak: [
        [["me", "我休息一下，{p} 要專心喔！"], ["p", "好～休息完要回來陪我喔！"]],
        [["p", "{me} 休息夠了嗎？我在等你喔～"], ["me", "再一下下，馬上回去！"]]
    ],
    // 兩個人都在休息
    bothBreak: [
        [["p", "剛剛那顆番茄好累喔～"], ["me", "對啊，喝口水伸個懶腰吧"]],
        [["me", "休息時間！{p} 要不要動一動？"], ["p", "好！休息完再一起衝！"]],
        [["p", "我們今天好認真耶 🍅"], ["me", "繼續保持！下一顆也一起！"]]
    ],
    // 夥伴暫停了
    partnerPaused: [
        [["me", "{p}，你暫停了嗎？快回來～"], ["p", "抱歉抱歉，馬上繼續！"]]
    ],
    partnerStart: [
        [["p", "我開始專注了！{me} 要一起嗎？"], ["me", "好，我也來！"]]
    ],
    welcome: [
        [["p", "{me} 也開始了！我們一起加油！"], ["me", "嗯！一起專注！"]]
    ],
    partnerDone: [
        [["me", "{p} 完成一顆番茄了，好厲害！🍅"], ["p", "嘿嘿，下一顆也一起！"]]
    ],
    meDone: [
        [["p", "{me} 辛苦了！完成一顆番茄 🍅"], ["me", "謝謝！你也加油！"]]
    ],
    cheerSent: [
        [["p", "謝謝 {me} 的加油！我會努力的！"]],
        [["p", "收到你的加油了 ✨ 一起撐下去！"]]
    ],
    cheerReceived: [
        [["p", "{me} 加油！我陪你！"], ["me", "謝謝 {p}！我們一起努力 ✨"]],
        [["p", "我在幫你加油喔，{me} 可以的！"], ["me", "有你在，我不會放棄的！"]]
    ]
};

// 依雙方狀態，決定平常多久聊一次（毫秒）、聊什麼
function ambientPlan(me, partner) {
    const minutes = (n) => n * 60 * 1000;
    if (partner === "paused") return ["partnerPaused", minutes(2)];
    if (me === "focusing" && partner === "focusing") return ["bothFocus", minutes(6)];
    if (me === "focusing" && partner === "break") return ["partnerBreak", minutes(4)];
    if (me === "break" && partner === "focusing") return ["meBreak", minutes(1.5)];
    if (me === "break" && partner === "break") return ["bothBreak", 45 * 1000];
    if (partner === "focusing") return ["nudge", 50 * 1000];   // 我還沒開始，被督促
    return ["bothBreak", minutes(1)];
}

function scheduleAmbient(me, partner, factor = 1) {
    const [, gap] = ambientPlan(me, partner);
    nextAmbientAt = Date.now() + gap * factor * (0.8 + Math.random() * 0.5);
}

// 雙方狀態改變時的事件對話
function partnerEvent(type, partner) {
    // 我在專注時，事件對話最多 20 秒一次，避免打擾
    if (myTimerStatus() === "focusing" && Date.now() - lastDialogueAt < 20 * 1000) return;
    playDialogue(pick(DIALOGUES[type]), partner);
}

function updateConversation(partner) {
    const me = myTimerStatus();
    const status = partner.live.status;
    const now = Date.now();

    if (partnerLastStatus && partnerLastStatus !== status) {
        if (status === "focusing" && partnerLastStatus !== "paused") {
            partnerEvent(me === "focusing" ? "welcome" : "partnerStart", partner);
            scheduleAmbient(me, status);
        } else if (partnerLastStatus === "focusing" && status === "break") {
            partnerEvent("partnerDone", partner);
            flashPartner("is-cheering", 1500);
            scheduleAmbient(me, status);
        }
    }
    if (myLastStatus && myLastStatus !== me) {
        if (me === "focusing" && myLastStatus !== "paused" && status === "focusing") {
            partnerEvent("welcome", partner);
            scheduleAmbient(me, status);
        } else if (myLastStatus === "focusing" && me === "break") {
            partnerEvent("meDone", partner);
            scheduleAmbient(me, status);
        }
    }
    partnerLastStatus = status;
    myLastStatus = me;

    if (now >= nextAmbientAt) {
        const [type] = ambientPlan(me, status);
        playDialogue(pick(DIALOGUES[type]), partner);
        scheduleAmbient(me, status);
    }
}

// ---------- 夥伴角色 ----------
function flashPartner(className, duration = 1500) {
    if (!partnerAvatar) return;
    partnerAvatar.classList.remove(className);
    void partnerAvatar.offsetWidth;
    partnerAvatar.classList.add(className);
    setTimeout(() => partnerAvatar.classList.remove(className), duration);
}

function partnerNotice(text) {
    if (!partnerToast) return;
    partnerToast.textContent = text;
    partnerToast.classList.add("is-visible");
    clearTimeout(partnerNotice.timer);
    partnerNotice.timer = setTimeout(() => partnerToast.classList.remove("is-visible"), 2600);
}

// 夥伴框跟主角色框一樣大
function syncPartnerSize() {
    const own = $("avatar-svg-container");
    if (!own || !characterStage) return;
    const rect = own.getBoundingClientRect();
    if (!rect.width) return;
    characterStage.style.setProperty("--partner-w", `${rect.width}px`);
    characterStage.style.setProperty("--partner-h", `${rect.height}px`);
}
if (window.ResizeObserver && $("avatar-svg-container")) {
    new ResizeObserver(syncPartnerSize).observe($("avatar-svg-container"));
}

function setPartner(member) {
    const uid = member ? member.uid : null;
    if (uid === partnerUid) return;
    partnerUid = uid;
    partnerAvatarKey = "";
    partnerLastStatus = null;
    myLastStatus = null;
    dialogueTimers.forEach(clearTimeout);
    dialogueTimers = [];
    hidePartnerBubble();
    if (!partnerStage) return;
    partnerStage.hidden = !uid;
    if (characterStage) characterStage.classList.toggle("has-partner", !!uid);
    if (!uid) {
        if (partnerAvatar) partnerAvatar.replaceChildren();
        return;
    }
    syncPartnerSize();
    // 新夥伴出現：先打招呼，之後再依狀態聊天
    nextAmbientAt = Date.now() + 60 * 1000;
    if (!companionFirstSnapshot || myTimerStatus() !== "focusing") {
        setTimeout(() => { if (partnerUid === uid) playDialogue(pick(DIALOGUES.hello), member); }, 800);
    }
}

function renderPartner() {
    if (!partnerStage) return;
    if (!currentUser || !companionRoomId) {
        setPartner(null);
        renderModeToggle(false);
        return;
    }
    // 單人模式：只有自己的角色
    if (getPartnerMode() === "solo") {
        setPartner(null);
        renderModeToggle(false);
        return;
    }
    const others = liveOthers();
    const partner = pickPartner(others);
    setPartner(partner);
    renderModeToggle(!!partner);
    if (!partner) return;

    const avatarKey = JSON.stringify(partner.avatar || {});
    if (partnerAvatarKey !== avatarKey && window.renderBuddyAvatar) {
        window.renderBuddyAvatar(partnerAvatar, partner.avatar || {});
        partnerAvatarKey = avatarKey;
    }
    const status = partner.live.status;
    partnerStage.className = `partner-stage status-${status}`;
    partnerAvatar.classList.toggle("is-resting", status === "break");
    const name = partner.nickname || "朋友";
    partnerNameEl.textContent = name;
    const statusText = STATUS_TEXT[status] || "閒置";
    partnerStatusEl.textContent = partner.live.clock ? `${statusText} ${partner.live.clock}` : statusText;
    partnerBox.title = `點一下幫 ${name} 加油`;
    partnerBox.setAttribute("aria-label", `${name}，${statusText}。點一下幫他加油`);

    const activeCount = others.filter((m) => PARTNER_ACTIVE.includes(m.live.status)).length;
    partnerSwitchBtn.hidden = activeCount < 2;

    updateConversation(partner);
}

// 換一位：輪到下一位正在專注的朋友（並記成指定夥伴）
if (partnerSwitchBtn) {
    partnerSwitchBtn.addEventListener("click", () => {
        const active = liveOthers().filter((m) => PARTNER_ACTIVE.includes(m.live.status))
            .sort((a, b) => (STATUS_ORDER[a.live.status] - STATUS_ORDER[b.live.status]) || a.uid.localeCompare(b.uid));
        if (active.length < 2) return;
        const index = active.findIndex((m) => m.uid === partnerUid);
        const next = active[(index + 1) % active.length];
        setChosenPartner(companionRoomId, next.uid);
        partnerNotice(`換成和 ${next.nickname || "朋友"} 一起專注`);
    });
}

// ---------- 加油 ----------
async function sendCheer(member) {
    if (!currentUser || !companionRoomId) return;
    const now = Date.now();
    const wait = CHEER_COOLDOWN - (now - (lastCheerSentAt[member.uid] || 0));
    if (wait > 0) {
        partnerNotice(`${Math.ceil(wait / 1000)} 秒後才能再幫 ${member.nickname || "朋友"} 加油`);
        flashPartner("is-loved", 1300);
        return;
    }
    lastCheerSentAt[member.uid] = now;
    flashPartner("is-loved", 1300);
    partnerNotice(`已幫 ${member.nickname || "朋友"} 加油！`);
    playDialogue(pick(DIALOGUES.cheerSent), member);
    try {
        await setDoc(doc(db, "rooms", companionRoomId, "members", currentUser.uid), {
            cheer: { to: member.uid, id: Math.random().toString(36).slice(2, 10), at: serverTimestamp() }
        }, { merge: true });
    } catch (error) {
        console.warn("加油送出失敗", error);
        partnerNotice("加油沒有送出去，稍後再試一次");
        lastCheerSentAt[member.uid] = 0;
    }
}

if (partnerBox) {
    partnerBox.addEventListener("click", () => {
        const member = companionMembers.find((m) => m.uid === partnerUid);
        if (member) sendCheer(member);
    });
}

// 朋友幫我加油了？
function handleCheers() {
    if (!currentUser) return;
    const serverNow = Date.now() + serverOffset;
    companionMembers.forEach((m) => {
        if (m.uid === currentUser.uid || !m.cheer || m.cheer.to !== currentUser.uid) return;
        if (seenCheers[m.uid] === m.cheer.id) return;
        seenCheers[m.uid] = m.cheer.id;
        const sentAt = toMillis(m.cheer.at);
        if (companionFirstSnapshot || (sentAt && serverNow - sentAt > 60 * 1000)) return; // 很久以前的加油不用再演一次
        if (window.triggerStarLaugh) window.triggerStarLaugh();
        if (m.uid === partnerUid) {
            // 旁邊的夥伴直接對你喊加油
            flashPartner("is-cheering", 1500);
            playDialogue(pick(DIALOGUES.cheerReceived), m);
        } else {
            meSay(`${m.nickname || "朋友"} 幫你加油了！一起努力吧 ✨`);
        }
    });
}

// 夥伴偶爾眨眼，看起來比較有生命感
setInterval(() => {
    if (!partnerUid || !partnerAvatar || document.hidden) return;
    if (partnerAvatar.classList.contains("is-resting") || Math.random() < 0.4) return;
    partnerAvatar.classList.add("is-blinking");
    setTimeout(() => partnerAvatar.classList.remove("is-blinking"), 150);
}, 2200);
