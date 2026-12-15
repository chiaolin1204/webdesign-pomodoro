// ==========================================
// 1. DOM 元素與全域變數抓取
// ==========================================
const timerDisplay = document.getElementById('timer-display');
const startBtn = document.getElementById('start-btn');
const resetBtn = document.getElementById('reset-btn');
const taskInput = document.getElementById('task-input');
const addTaskBtn = document.getElementById('add-task-btn');
const taskList = document.getElementById('task-list');
const coinValueEls = document.querySelectorAll('.coin-value');
const activeTaskNameEl = document.getElementById('active-task-name');

// 🔔 鈴聲按鈕 DOM 抓取
const soundBtn = document.getElementById('sound-toggle-btn');
const soundStatus = document.getElementById('sound-status');

// 計時器與番茄鐘循環狀態 (預設值)
let workTimeSetting = 25;   
let breakTimeSetting = 5;   
let tomatoCountSetting = 4; 

let totalSeconds = workTimeSetting * 60; 
let timerId = null;
let isRunning = false;
let targetTime = null;

let isWorkMode = true; 
let remainingTomatoes = tomatoCountSetting; 
let isSoundOn = true; 
let isTimerPaused = false; // 多人連線顯示「暫停中」用
// 同帳號多分頁／多裝置同步計時（timersync.js）：
// 主控分頁（最後操作的那個）負責累計專注時間、發金幣、切換專注／休息；其他分頁只顯示同樣的倒數
let isTimerOwner = true;
let applyingRemoteTimer = false;
const TAKEOVER_GRACE_MS = 8000; // 主控分頁不見時，倒數結束 8 秒後由其他分頁接手
// 專注「段落」：每次開始、繼續、換任務都是新的一段。主控分頁會把「這一段記錄到哪裡」存起來，
// 接手的分頁就從那裡繼續算，不會少算也不會重複算
let focusSegmentId = null;
let focusSegmentStartedAt = null;
const FOCUS_SEGMENT_KEY = 'pomodoro_focus_segment';


// Chrome Extension：只有主控分頁負責同步封鎖狀態
const TOMODORO_EXTENSION_ID = 'ibnajffajhcckkjenafclcinppmfhgjk';

function notifyFocusBlocker(shouldBlock) {
    if (!isTimerOwner || applyingRemoteTimer) return;

    if (!window.chrome?.runtime?.sendMessage) {
        console.info('[Tomodoro] 未偵測到 Chrome Focus Blocker，計時功能照常運作。');
        return;
    }

    const message = {
        type: shouldBlock ? 'START_FOCUS' : 'END_FOCUS',
        durationMs: shouldBlock && isWorkMode && targetTime
            ? Math.max(0, targetTime - Date.now())
            : 0
    };

    try {
        chrome.runtime.sendMessage(TOMODORO_EXTENSION_ID, message, (response) => {
            const error = chrome.runtime.lastError;
            if (error) {
                console.warn('[Tomodoro] 插件連線失敗：', error.message);
                return;
            }
            if (!response?.success) {
                console.warn('[Tomodoro] 插件未成功更新封鎖狀態：', response);
                return;
            }
            console.log('[Tomodoro] 網站封鎖狀態已更新：', shouldBlock ? '開啟' : '關閉');
        });
    } catch (error) {
        console.warn('[Tomodoro] 插件通訊錯誤，番茄鐘仍會繼續：', error);
    }
}

// 瀏覽器通知是額外提示；未授權或不支援時不影響計時器
function showTomodoroNotification(title, body) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
        new Notification(title, { body, icon: './images/logo.svg', tag: 'tomodoro-status' });
    } catch (error) {
        console.debug('[Tomodoro] 無法顯示系統通知：', error);
    }
}

// 資料持久化 (localStorage) - [真實資料來源]
let coins = parseInt(localStorage.getItem('pomodoro_coins')) || 120;
let tasks = JSON.parse(localStorage.getItem('pomodoro_tasks')) || [];
let unlockedItems = JSON.parse(localStorage.getItem('pomodoro_unlocked')) || [0]; 
let activeTaskId = localStorage.getItem('pomodoro_active_task') || null;
let currentActiveOutfit = localStorage.getItem('pomodoro_active_outfit') || 'dresstest';
let dailyFocusMilliseconds = JSON.parse(localStorage.getItem('pomodoro_daily_focus_ms')) || {};
let dailyTaskFocusMilliseconds = JSON.parse(localStorage.getItem('pomodoro_daily_task_focus_ms')) || {};
let focusTrackingStartedAt = null;
let focusTrackingTaskId = null;
let heatmapViewMonth = null; // 熱力圖目前顯示的月份 { year, month }，null 代表本月
let harvestPageIndex = 0;
let harvestPageCount = 0;
let harvestFollowLatestPage = false;

// 初始化渲染
migrateLegacyDailyTaskFocus();
updateCoinDisplay();
renderTasks();
updateTimerDisplay();
updateActiveTaskUI();
changeOutfit(currentActiveOutfit);


// ==========================================
// 2. 動態金幣計算管理
// ==========================================
function addCoins(amount) {
    coins += amount;
    localStorage.setItem('pomodoro_coins', coins);
    updateCoinDisplay();
}

function calculateCoinsForWork(minutes) {
    if (minutes <= 0) return 1;
    const blocks = Math.floor(minutes / 5);
    const remainder = minutes % 5;
    let earned = blocks * 4 + (remainder > 0 ? 1 : 0);
    return Math.max(earned, 1);
}

function deductCoins(amount) {
    if (coins >= amount) {
        coins -= amount;
        localStorage.setItem('pomodoro_coins', coins);
        updateCoinDisplay();
        return true;
    }
    alert('金幣不足，無法購買！');
    return false;
}

function updateCoinDisplay() {
    coinValueEls.forEach(el => {
        el.innerText = coins;
    });
}


// ==========================================
// 3. 全自動循環計時、暫停與任務累計時間核心
// ==========================================

// 多人連線用：把目前計時狀態告訴其他程式（rooms.js 會監聽 tomodoro:timer 事件）
function getTimerState() {
    const currentTask = tasks.find(task => task.id == activeTaskId);
    let status = 'idle';
    if (isRunning) status = isWorkMode ? 'focusing' : 'break';
    else if (isTimerPaused) status = 'paused';
    return {
        status,
        phaseEndsAt: isRunning ? targetTime : null,
        remainingMs: isRunning ? null : totalSeconds * 1000,
        taskName: currentTask ? currentTask.text : '',
        todayFocusMs: dailyFocusMilliseconds[getLocalDateKey(new Date())] || 0,
        isWorkMode,
        remainingTomatoes,
        workTimeSetting,
        breakTimeSetting,
        tomatoCountSetting,
        activeTaskId,
        segmentId: focusSegmentId
    };
}

// 接手時：從主控分頁最後記錄到的時間開始算
function resumeFocusTracking() {
    focusTrackingTaskId = activeTaskId;
    let segment = null;
    try { segment = JSON.parse(localStorage.getItem(FOCUS_SEGMENT_KEY)); } catch (error) { segment = null; }
    if (segment && segment.id === focusSegmentId && segment.until) {
        focusTrackingStartedAt = segment.until;
    } else {
        focusTrackingStartedAt = focusSegmentStartedAt || Date.now();
    }
}

window.getTimerState = getTimerState;

// isLocal = true：這個分頁自己做的操作，要同步給同帳號的其他分頁／裝置
function notifyTimerState(isLocal = true) {
    if (isLocal && !applyingRemoteTimer && isRunning && isWorkMode) {
        focusSegmentId = Math.random().toString(36).slice(2, 10);
        focusSegmentStartedAt = Date.now();
    }
    const detail = getTimerState();
    window.dispatchEvent(new CustomEvent('tomodoro:timer', { detail }));
    if (isLocal && !applyingRemoteTimer) {
        window.dispatchEvent(new CustomEvent('tomodoro:timer-local', { detail }));
    }
}

function playAlarm() {
    if (!isSoundOn) return;
    const alarmSound = document.getElementById('alarm-audio');
    if (alarmSound) {
        alarmSound.currentTime = 0;
        alarmSound.play().catch(error => {
            console.log("播放失敗原因：", error);
        });
    }
}
if (startBtn) {
    startBtn.addEventListener('click', () => {
        // 第一次由使用者點擊開始時才請求通知權限
        if ('Notification' in window && Notification.permission === 'default') {
            Notification.requestPermission().catch(() => {});
        }
        // 如果目前正在計時中，點擊代表要「暫停」
        if (isRunning) {
            if (isWorkMode) {
                recordFocusUntil(Math.min(Date.now(), targetTime));
            }
            clearInterval(timerId); // 清除計時器
            isRunning = false;
            isTimerOwner = true;
            startBtn.innerText = isWorkMode ? "繼續專注" : "繼續休息";
            isTimerPaused = true;
            notifyFocusBlocker(false);
            notifyTimerState();
            return;
        }

        // 如果目前是暫停或尚未開始，點擊代表要「開始/繼續」
        if (remainingTomatoes <= 0) {
            remainingTomatoes = tomatoCountSetting;
            isWorkMode = true;
            totalSeconds = workTimeSetting * 60;
        }

        isRunning = true;
        isTimerPaused = false;
        isTimerOwner = true;
        startBtn.innerText = "暫停"; // 計時中顯示「暫停」

        const now = Date.now();
        targetTime = now + totalSeconds * 1000;
        focusTrackingStartedAt = isWorkMode ? now : null;
        focusTrackingTaskId = isWorkMode ? activeTaskId : null;
        clearInterval(timerId);
        runLoopTimer();
        notifyFocusBlocker(isWorkMode);
        if (isWorkMode) showTomodoroNotification('Tomodoro 開始專注', '專注模式已啟動，祝你順利完成這一輪！');
        notifyTimerState();
    });
}




function runLoopTimer() {
    let followerRang = false;
    timerId = setInterval(() => {
        const now = Date.now();
        const remainingMs = targetTime - now;
        totalSeconds = Math.ceil(remainingMs / 1000);

        // 跟隨中的分頁：只顯示倒數，時間到了響鈴，等主控分頁切換下一段
        if (!isTimerOwner) {
            if (totalSeconds > 0) {
                updateTimerDisplay();
                return;
            }
            totalSeconds = 0;
            updateTimerDisplay();
            if (!followerRang) {
                followerRang = true;
                playAlarm();
            }
            if (now - targetTime < TAKEOVER_GRACE_MS) return;
            // 主控分頁一直沒有回應（可能被關掉了）→ 由這個分頁接手，並補上沒記到的專注時間
            isTimerOwner = true;
            if (isWorkMode) resumeFocusTracking();
            else focusTrackingStartedAt = null;
            notifyFocusBlocker(isRunning && isWorkMode);
        }

        if (isWorkMode) {
            recordFocusUntil(Math.min(now, targetTime));
        }

        if (totalSeconds > 0) {
            updateTimerDisplay();
        } else {
            clearInterval(timerId);
            if (!followerRang) playAlarm();

            if (isWorkMode) {
                focusTrackingStartedAt = null;
                focusTrackingTaskId = null;
                const earnedCoins = calculateCoinsForWork(workTimeSetting);
                addCoins(earnedCoins); 
                
                if (activeTaskId) {
                    tasks = tasks.map(task => {
                        if (task.id == activeTaskId) {
                            return { ...task, accumulatedMinutes: (task.accumulatedMinutes || 0) + workTimeSetting };
                        }
                        return task;
                    });
                    saveAndRenderTasks();
                }

                if (remainingTomatoes > 0) {
                    remainingTomatoes--;
                    updateTomatoDisplayUI();
                }

                // 休息時間設為 0：不休息，直接接下一顆番茄（或全部完成）
                if (breakTimeSetting <= 0) {
                    startNextFocusOrFinish();
                    return;
                }

                // 專注結束，解除網站封鎖
                notifyFocusBlocker(false);
                showTomodoroNotification('Tomodoro 專注結束', '辛苦了！現在進入休息時間。')

                isWorkMode = false;
                totalSeconds = breakTimeSetting * 60;
                startBtn.innerText = "休息中...";
                updateTimerDisplay();

                targetTime = Date.now() + totalSeconds * 1000;
                runLoopTimer();
                notifyTimerState();

            } else {
                startNextFocusOrFinish();
            }
        }
    }, 1000);
}

// 休息結束（或不休息）後：還有番茄就開始下一顆專注，沒有就全部完成
function startNextFocusOrFinish() {
    if (remainingTomatoes > 0) {
        // 開始下一輪專注
        isWorkMode = true;
        totalSeconds = workTimeSetting * 60;
        startBtn.innerText = "專注計時中...";
        updateTimerDisplay();

        const focusStartTime = Date.now();
        targetTime = focusStartTime + totalSeconds * 1000;
        notifyFocusBlocker(true);
        showTomodoroNotification('Tomodoro 開始下一輪專注', '休息結束，繼續加油！');
        focusTrackingStartedAt = focusStartTime;
        focusTrackingTaskId = activeTaskId;
        runLoopTimer();
        notifyTimerState();
    }  else {
        // 全部完成，解除網站封鎖
        notifyFocusBlocker(false);
        showTomodoroNotification('Tomodoro 今日目標完成', '所有番茄鐘都完成了，做得很好！');

        isRunning = false;
        startBtn.innerText = "開始";
        isWorkMode = true;
        remainingTomatoes = tomatoCountSetting;
        totalSeconds = workTimeSetting * 60;
        updateTimerDisplay();
        updateTomatoDisplayUI();
        notifyTimerState();
    }
}

if (resetBtn) {
    resetBtn.addEventListener('click', () => {
        isTimerOwner = true;
        notifyFocusBlocker(false);
        if (isRunning && isWorkMode) {
            recordFocusUntil(Math.min(Date.now(), targetTime));
        }
        clearInterval(timerId);
        isRunning = false;
        isTimerPaused = false;
        isTimerOwner = true;
        focusTrackingStartedAt = null;
        focusTrackingTaskId = null;
        isWorkMode = true;
        if (startBtn) startBtn.innerText = "開始";
        totalSeconds = workTimeSetting * 60;
        remainingTomatoes = tomatoCountSetting;
        updateTimerDisplay();
        updateTomatoDisplayUI();
        notifyTimerState();
    });
}

// ---------- 套用其他分頁／裝置的計時（timersync.js 呼叫） ----------
function setSettingInput(element, value) {
    if (!element) return;
    element.value = value;
    element.readOnly = true;
    element.removeAttribute('aria-invalid');
}

window.applyRemoteTimerState = function(state, options = {}) {
    applyingRemoteTimer = true;
    try {
        // 如果我原本是主控而且正在專注，先把到現在為止的時間記好
        if (isTimerOwner && isRunning && isWorkMode && focusTrackingStartedAt !== null) {
            recordFocusUntil(Math.min(Date.now(), targetTime));
        }
        clearInterval(timerId);
        isTimerOwner = false;
        focusTrackingStartedAt = null;
        focusTrackingTaskId = null;

        if (state.workTimeSetting) { workTimeSetting = state.workTimeSetting; setSettingInput(workValueEl, workTimeSetting); }
        if (typeof state.breakTimeSetting === 'number') { breakTimeSetting = state.breakTimeSetting; setSettingInput(breakValueEl, breakTimeSetting); }
        if (state.tomatoCountSetting) { tomatoCountSetting = state.tomatoCountSetting; setSettingInput(tomatoValueEl, tomatoCountSetting); }
        if (typeof state.remainingTomatoes === 'number') remainingTomatoes = state.remainingTomatoes;
        isWorkMode = state.isWorkMode !== false;

        if ('activeTaskId' in state) {
            const exists = tasks.some(task => task.id == state.activeTaskId);
            activeTaskId = exists ? state.activeTaskId : null;
            if (activeTaskId) localStorage.setItem('pomodoro_active_task', activeTaskId);
            else localStorage.removeItem('pomodoro_active_task');
            renderTasks();
        }

        focusSegmentId = state.segmentId || null;
        focusSegmentStartedAt = state.segmentStartedAt || Date.now();

        if (state.status === 'focusing' || state.status === 'break') {
            isRunning = true;
            isTimerPaused = false;
            targetTime = state.phaseEndsAt;
            totalSeconds = Math.max(0, Math.ceil((targetTime - Date.now()) / 1000));
            if (startBtn) startBtn.innerText = isWorkMode ? "暫停" : "休息中...";
            runLoopTimer();
        } else if (state.status === 'paused') {
            isRunning = false;
            isTimerPaused = true;
            totalSeconds = Math.max(0, Math.round((state.remainingMs || 0) / 1000));
            if (startBtn) startBtn.innerText = isWorkMode ? "繼續專注" : "繼續休息";
        } else {
            isRunning = false;
            isTimerPaused = false;
            isWorkMode = true;
            totalSeconds = workTimeSetting * 60;
            if (startBtn) startBtn.innerText = "開始";
        }
        // 重新整理後接回自己原本的計時：這個分頁直接當主控，繼續記錄專注時間
        if (options.becomeOwner) {
            isTimerOwner = true;
            if (isRunning && isWorkMode) resumeFocusTracking();
            // 重新整理／接手主控權時，依雲端狀態校正插件
            notifyFocusBlocker(isRunning && isWorkMode);
        }
        updateTimerDisplay();
        updateTomatoDisplayUI();
        updateActiveTaskUI();
        notifyTimerState(false);
    } finally {
        applyingRemoteTimer = false;
    }
};

// ---------- 重新讀取進度（同瀏覽器其他分頁或雲端更新時） ----------
window.reloadProgressFromStorage = function() {
    coins = parseInt(localStorage.getItem('pomodoro_coins')) || coins;
    tasks = JSON.parse(localStorage.getItem('pomodoro_tasks')) || [];
    dailyFocusMilliseconds = JSON.parse(localStorage.getItem('pomodoro_daily_focus_ms')) || {};
    dailyTaskFocusMilliseconds = JSON.parse(localStorage.getItem('pomodoro_daily_task_focus_ms')) || {};
    const storedActiveTask = localStorage.getItem('pomodoro_active_task');
    if (storedActiveTask !== null) activeTaskId = storedActiveTask;
    updateCoinDisplay();
    renderTasks();
    updateActiveTaskUI();
    updateSketchAchievementsUI();
};

// 同一個瀏覽器的其他分頁改了進度（金幣、任務、專注時間）→ 這個分頁也跟著更新
let storageReloadTimer = null;
window.addEventListener('storage', (event) => {
    if (!event.key || !event.key.startsWith('pomodoro_')) return;
    clearTimeout(storageReloadTimer);
    storageReloadTimer = setTimeout(window.reloadProgressFromStorage, 300);
});

function getLocalDateKey(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function migrateLegacyDailyTaskFocus() {
    const migrationKey = 'pomodoro_daily_task_focus_migrated_v1';
    if (localStorage.getItem(migrationKey) === 'true') return;

    const todayKey = getLocalDateKey(new Date());
    if (!dailyTaskFocusMilliseconds[todayKey]) dailyTaskFocusMilliseconds[todayKey] = {};
    tasks.forEach(task => {
        const taskKey = String(task.id);
        if (dailyTaskFocusMilliseconds[todayKey][taskKey] !== undefined) return;
        const accumulatedMinutes = Number(task.accumulatedMinutes) || 0;
        dailyTaskFocusMilliseconds[todayKey][taskKey] = Math.max(0, accumulatedMinutes) * 60000;
    });
    localStorage.setItem('pomodoro_daily_task_focus_ms', JSON.stringify(dailyTaskFocusMilliseconds));
    localStorage.setItem(migrationKey, 'true');
}

function recordFocusUntil(endTimestamp) {
    if (focusTrackingStartedAt === null || endTimestamp <= focusTrackingStartedAt) return;

    let intervalStart = focusTrackingStartedAt;
    while (intervalStart < endTimestamp) {
        const date = new Date(intervalStart);
        const nextDay = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
        const intervalEnd = Math.min(endTimestamp, nextDay);
        const dateKey = getLocalDateKey(date);

        dailyFocusMilliseconds[dateKey] = (dailyFocusMilliseconds[dateKey] || 0) + intervalEnd - intervalStart;
        if (focusTrackingTaskId !== null) {
            if (!dailyTaskFocusMilliseconds[dateKey]) dailyTaskFocusMilliseconds[dateKey] = {};
            const taskKey = String(focusTrackingTaskId);
            dailyTaskFocusMilliseconds[dateKey][taskKey] =
                (dailyTaskFocusMilliseconds[dateKey][taskKey] || 0) + intervalEnd - intervalStart;
        }
        intervalStart = intervalEnd;
    }

    focusTrackingStartedAt = endTimestamp;
    if (focusSegmentId) localStorage.setItem(FOCUS_SEGMENT_KEY, JSON.stringify({ id: focusSegmentId, until: endTimestamp }));
    localStorage.setItem('pomodoro_daily_focus_ms', JSON.stringify(dailyFocusMilliseconds));
    localStorage.setItem('pomodoro_daily_task_focus_ms', JSON.stringify(dailyTaskFocusMilliseconds));
    updateHeatmapUI();
    updateTodaysHarvestUI();
}

function updateTimerDisplay() {
    if (totalSeconds < 0) totalSeconds = 0;
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    
    const formattedMinutes = String(minutes).padStart(2, '0');
    const formattedSeconds = String(seconds).padStart(2, '0');
    
    if (timerDisplay) {
        timerDisplay.innerText = `${formattedMinutes}:${formattedSeconds}`;
    }
}

function updateTomatoDisplayUI() {
    const settingCards = document.querySelectorAll('.setting-card');
    if (settingCards.length >= 3) {
        const tomatoValueEl = settingCards[2].querySelector('.setting-value');
        if (tomatoValueEl) {
            tomatoValueEl.value = remainingTomatoes;
            tomatoValueEl.readOnly = true;
            tomatoValueEl.removeAttribute('aria-invalid');
        }
    }
}


// ==========================================
// 4. 待辦清單管理與任務專注連結
// ==========================================
if (addTaskBtn) {
    addTaskBtn.addEventListener('click', () => {
        const taskText = taskInput.value.trim();
        if (!taskText) {
            alert('請輸入任務內容！');
            return;
        }

        const newTask = {
            id: Date.now(),
            text: taskText,
            completed: false,
            accumulatedMinutes: 0 
        };

        tasks.push(newTask);
        saveAndRenderTasks();
        taskInput.value = '';
    });
}

function saveAndRenderTasks() {
    localStorage.setItem('pomodoro_tasks', JSON.stringify(tasks));
    renderTasks();
    updateTodaysHarvestUI();
}

function renderTasks() {
    if (!taskList) return;
    taskList.innerHTML = '';
    
    tasks.forEach(task => {
        const isActive = task.id == activeTaskId;
        const li = document.createElement('li');
        li.className = 'todo-card';
        li.style.border = isActive ? '2px solid var(--primary)' : 'none';
        
        li.innerHTML = `
            <label class="custom-checkbox">
                <input type="checkbox" ${task.completed ? 'checked' : ''} onclick="toggleTask(${task.id})">
                <span class="checkmark"></span>
            </label>
            <span class="task-text" style="${task.completed ? 'text-decoration: line-through; color: #A8A29E;' : ''}">${task.text}</span>
            <span class="task-time-badge" style="margin-left: auto;"><i class="fa-solid fa-hourglass-half"></i> ${task.accumulatedMinutes || 0} 分</span>
            <button class="task-focus-btn" onclick="selectActiveTask(${task.id}, '${task.text}')" style="margin-left: 15px;">
                <i class="fa-solid fa-bullseye"></i> ${isActive ? '專注中' : '選擇專注'}
            </button>
            <button onclick="deleteTask(${task.id})" style="margin-left: 15px; background: none; border: none; color: #B48989; cursor: pointer; font-size: 16px;"><i class="fa-solid fa-trash"></i></button>
        `;
        taskList.appendChild(li);
    });
}

window.toggleTask = function(id) {
    tasks = tasks.map(task => task.id === id ? { ...task, completed: !task.completed } : task);
    saveAndRenderTasks();
};

window.deleteTask = function(id) {
    tasks = tasks.filter(task => task.id !== id);
    if (activeTaskId == id) {
        activeTaskId = null;
        localStorage.removeItem('pomodoro_active_task');
        updateActiveTaskUI();
    }
    saveAndRenderTasks();
};

window.selectActiveTask = function(id) {
    activeTaskId = id;
    localStorage.setItem('pomodoro_active_task', activeTaskId);
    if (isRunning && isWorkMode && isTimerOwner) {
        // 專注中換任務：先把前一個任務的時間記好，之後的時間算新任務
        recordFocusUntil(Math.min(Date.now(), targetTime));
        focusTrackingTaskId = activeTaskId;
    }
    updateActiveTaskUI();
    renderTasks();
    notifyTimerState();
};

function updateActiveTaskUI() {
    notifyTimerState(false);
    if (!activeTaskNameEl) return;
    if (!activeTaskId) {
        activeTaskNameEl.innerText = "尚未選擇任務 (點擊待辦清單設定)";
        return;
    }
    const currentTask = tasks.find(t => t.id == activeTaskId);
    if (currentTask) {
        activeTaskNameEl.innerText = currentTask.text;
    } else {
        activeTaskNameEl.innerText = "尚未選擇任務";
    }
}


// ==========================================
// 5. 換裝商店與 SVG 聯動邏輯 (每次點擊扣 10 金幣)
// ==========================================
function changeOutfit(targetOutfitId) {
    currentActiveOutfit = targetOutfitId;
    localStorage.setItem('pomodoro_active_outfit', targetOutfitId);

    const shopOutfits = ['dresstest', 'dresstest2'];
    document.querySelectorAll('.shop-item').forEach((item, index) => {
        item.classList.toggle('selected', shopOutfits[index] === targetOutfitId);
    });

    const allOutfits = ['dresstest', 'dresstest2'];
    allOutfits.forEach(outfitId => {
        const outfitLayers = document.querySelectorAll(`[id="${outfitId}"]`);
        outfitLayers.forEach(layer => {
            if (outfitId === targetOutfitId) {
                layer.style.display = 'block';
            } else {
                layer.style.display = 'none';
            }
        });
    });
}

document.querySelectorAll('.shop-item').forEach((item, index) => {
    const outfitMap = { 0: 'dresstest', 1: 'dresstest2' };
    item.addEventListener('click', () => {
        if (!outfitMap[index]) return;
        const itemPrice = 10; // 每次扣 10 金幣
        const targetOutfit = outfitMap[index];

        if (deductCoins(itemPrice)) {
            changeOutfit(targetOutfit);
        }
    });
});

const filterBtns = document.querySelectorAll('.filter-btn');
filterBtns.forEach(btn => {
    btn.addEventListener('click', () => {
        filterBtns.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
    });
});


// ==========================================
// 6. 計時設定面板調整邏輯
// ==========================================
let workValueEl, breakValueEl, tomatoValueEl;

const settingCards = document.querySelectorAll('.setting-card');
if (settingCards.length >= 3) {
    workValueEl = settingCards[0].querySelector('.setting-value');
    const workBtns = settingCards[0].querySelectorAll('.circle-btn');
    if (workBtns.length >= 2) {
        workBtns[0].addEventListener('click', () => {
            if (workTimeSetting > 1) {
                workTimeSetting--;
                workValueEl.value = workTimeSetting;
                workValueEl.readOnly = true;
                workValueEl.removeAttribute('aria-invalid');
            }
        });
        workBtns[1].addEventListener('click', () => {
            workTimeSetting++;
            workValueEl.value = workTimeSetting;
            workValueEl.readOnly = true;
            workValueEl.removeAttribute('aria-invalid');
        });
    }

    breakValueEl = settingCards[1].querySelector('.setting-value');
    const breakBtns = settingCards[1].querySelectorAll('.circle-btn');
    if (breakBtns.length >= 2) {
        breakBtns[0].addEventListener('click', () => {
            if (breakTimeSetting > 0) {   // 休息可以設成 0（不休息）
                breakTimeSetting--;
                breakValueEl.value = breakTimeSetting;
                breakValueEl.readOnly = true;
                breakValueEl.removeAttribute('aria-invalid');
            }
        });
        breakBtns[1].addEventListener('click', () => {
            breakTimeSetting++;
            breakValueEl.value = breakTimeSetting;
            breakValueEl.readOnly = true;
            breakValueEl.removeAttribute('aria-invalid');
        });
    }

    tomatoValueEl = settingCards[2].querySelector('.setting-value');
    const tomatoBtns = settingCards[2].querySelectorAll('.circle-btn');
    if (tomatoBtns.length >= 2) {
        tomatoBtns[0].addEventListener('click', () => {
            if (tomatoCountSetting > 1) { 
                tomatoCountSetting--; 
                tomatoValueEl.value = tomatoCountSetting;
                tomatoValueEl.readOnly = true;
                tomatoValueEl.removeAttribute('aria-invalid');
                remainingTomatoes = tomatoCountSetting; 
            }
        });
        tomatoBtns[1].addEventListener('click', () => {
            tomatoCountSetting++; 
            tomatoValueEl.value = tomatoCountSetting;
            tomatoValueEl.readOnly = true;
            tomatoValueEl.removeAttribute('aria-invalid');
            remainingTomatoes = tomatoCountSetting; 
        });
    }
}

const applyBtn = document.querySelector('.btn-apply');
[
    { element: workValueEl, setValue: value => { workTimeSetting = value; }, max: 1440 },
    { element: breakValueEl, setValue: value => { breakTimeSetting = value; }, max: 1440 },
    { element: tomatoValueEl, setValue: value => {
        tomatoCountSetting = value;
        remainingTomatoes = value;
    }, max: 99 }
].forEach(({ element }) => {
    if (!element) return;

    element.addEventListener('input', () => {
        element.removeAttribute('aria-invalid');
    });
    const startEditing = () => {
        if (isRunning || !element.readOnly) return;
        element.readOnly = false;
        element.focus();
        element.select();
    };
    // 電腦：滑鼠點兩下
    element.addEventListener('dblclick', startEditing);
    // 手機：手指點兩下（手機的 dblclick 常被瀏覽器拿去放大畫面，所以自己判斷）
    let lastTapAt = 0;
    element.addEventListener('touchend', (event) => {
        if (!element.readOnly) return;
        const now = Date.now();
        if (now - lastTapAt < 400) {
            event.preventDefault();   // 不要放大畫面
            lastTapAt = 0;
            startEditing();
        } else {
            lastTapAt = now;
        }
    });
    // 輸入完按 Enter（手機鍵盤的「完成／前往」）就直接套用
    element.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && applyBtn) {
            event.preventDefault();
            element.blur();
            applyBtn.click();
        }
    });
});

if (applyBtn) {
    applyBtn.addEventListener('click', () => {
        if (isRunning) return;

        const settings = [
            { element: workValueEl, setValue: value => { workTimeSetting = value; }, max: 1440 },
            { element: breakValueEl, setValue: value => { breakTimeSetting = value; }, max: 1440, min: 0 },
            { element: tomatoValueEl, setValue: value => {
                tomatoCountSetting = value;
                remainingTomatoes = value;
            }, max: 99 }
        ];
        let invalidElement = null;
        settings.forEach(({ element, max, min = 1 }) => {
            const value = element.valueAsNumber;
            const isValid = Number.isInteger(value) && value >= min && value <= max;
            element.setAttribute('aria-invalid', String(!isValid));
            if (!isValid && !invalidElement) invalidElement = element;
        });
        if (invalidElement) {
            invalidElement.focus();
            return;
        }

        settings.forEach(({ element, setValue }) => {
            setValue(element.valueAsNumber);
            element.readOnly = true;
        });
        totalSeconds = workTimeSetting * 60;
        remainingTomatoes = tomatoCountSetting;
        isWorkMode = true;
        isTimerPaused = false;
        isTimerOwner = true;
        notifyFocusBlocker(false);
        if (startBtn) startBtn.innerText = "開始";
        updateTimerDisplay();
        updateTomatoDisplayUI();
        notifyTimerState();
    });
}


// ==========================================
// 7. 鈴聲開關按鈕控制邏輯
// ==========================================
if (soundBtn) {
    soundBtn.addEventListener('click', () => {
        isSoundOn = !isSoundOn; 
        const soundIcon = soundBtn.querySelector('i');
        
        if (isSoundOn) {
            if (soundStatus) soundStatus.textContent = '鈴聲: 開';
            soundIcon.className = 'fa-solid fa-bell';
            soundBtn.classList.remove('off');
        } else {
            if (soundStatus) soundStatus.textContent = '鈴聲: 關';
            soundIcon.className = 'fa-solid fa-bell-slash';
            soundBtn.classList.add('off');
            
            const alarmSound = document.getElementById('alarm-audio');
            if (alarmSound) {
                alarmSound.pause();
                alarmSound.currentTime = 0;
            }
        }
    });
}


// ==========================================
// 8. 頁面切換功能
// ==========================================
window.switchPage = function(pageId, event) {
    if (event) event.preventDefault();
    if (pageId !== 'page-shop' && isShopPreviewMode) {
        setShopPreviewMode(false);
    }
    
    document.querySelectorAll('.page-section').forEach(page => {
        page.classList.remove('active');
    });
    
    document.querySelectorAll('.nav-item').forEach(nav => {
        nav.classList.remove('active');
    });
    
    const targetPage = document.getElementById(pageId);
    if (targetPage) {
        targetPage.classList.add('active');
    }
    
    if (event && event.currentTarget) {
        event.currentTarget.classList.add('active');
    }
};


// ==========================================
// 9. 收成紀錄與番茄 SVG 產生器 (夥伴寫的熱力圖 UI)
// ==========================================
function getTomatoSVG(isFilled, extraClass = "") {
    if (isFilled) {
        return `
        <svg width="46" height="54" viewBox="0 0 46 54" fill="none" xmlns="http://www.w3.org/2000/svg" class="tomato-svg tomato-filled ${extraClass}">
            <ellipse cx="23" cy="33" rx="23" ry="21" fill="#F6A36F"/>
            <path d="M21.1016 5.72828C21.7073 3.90052 24.2927 3.90052 24.8985 5.72828L26.1533 9.51453C26.4245 10.3329 27.1896 10.8853 28.0518 10.8853H32.0269C33.974 10.8853 34.7731 13.3848 33.1873 14.5143L30.0399 16.7562C29.325 17.2655 29.0256 18.1813 29.3017 19.0144L30.5199 22.6902C31.1283 24.5259 29.0363 26.0703 27.4612 24.9484L24.1603 22.5972C23.4659 22.1025 22.5342 22.1025 21.8397 22.5972L18.5389 24.9484C16.9637 26.0703 14.8717 24.5259 15.4801 22.6902L16.6983 19.0144C16.9744 18.1813 16.6751 17.2655 15.9602 16.7562L12.8128 14.5143C11.2269 13.3848 12.0261 10.8853 13.9731 10.8853H17.9483C18.8104 10.8853 19.5755 10.3329 19.8467 9.51453L21.1016 5.72828Z" fill="#A9E28F"/>
        </svg>`;
    } else {
        return `
        <svg width="46" height="54" viewBox="0 0 46 54" fill="none" xmlns="http://www.w3.org/2000/svg" class="tomato-svg tomato-empty ${extraClass}">
            <path d="M46 33C46 44.598 35.7025 54 23 54C10.2975 54 0 44.598 0 33C0 21.402 10.2975 12 23 12C35.7025 12 46 21.402 46 33Z" fill="white"/>
            <path d="M46 33C46 44.598 35.7025 54 23 54C10.2975 54 0 44.598 0 33C0 21.402 10.2975 12 23 12C35.7025 12 46 21.402 46 33Z" stroke-width="2" stroke="#F7C2B1"/>
            <path d="M17.9483 10.8853L13.9731 10.8853C12.0261 10.8853 11.2269 13.3848 12.8128 14.5143L15.9602 16.7562C16.6751 17.2655 16.9744 18.1813 16.6983 19.0144L15.4801 22.6902C14.8717 24.5259 16.9637 26.0703 18.5389 24.9484L21.8397 22.5972C22.5342 22.1025 23.4659 22.1025 24.1603 22.5972L27.4612 24.9484C29.0363 26.0703 31.1283 24.5259 30.5199 22.6902L29.3017 19.0144C29.0256 18.1813 29.325 17.2655 30.0399 16.7562L33.1873 14.5143C34.7731 13.3848 33.974 10.8853 32.0269 10.8853L28.0518 10.8853C27.1896 10.8853 26.4245 10.3329 26.1533 9.51453L24.8985 5.72828C24.2927 3.90052 21.7073 3.90052 21.1016 5.72828Z" stroke-width="2" stroke="#F7C2B1"/>
        </svg>`;
    }
}

function updateWeeklyCheckInUI() {
    const streakContainer = document.getElementById('streak-tomatoes-container');
    if (!streakContainer) return;

    streakContainer.innerHTML = '';
    const days = ['一', '二', '三', '四', '五', '六', '日'];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const monday = new Date(today);
    monday.setDate(today.getDate() - ((today.getDay() + 6) % 7));

    days.forEach((day, index) => {
        const date = new Date(monday);
        date.setDate(monday.getDate() + index);
        const dateKey = getLocalDateKey(date);
        const isDone = (dailyFocusMilliseconds[dateKey] || 0) > 0;
        const item = document.createElement('div');
        item.className = 'streak-day-item';
        item.innerHTML = `
            ${getTomatoSVG(isDone, 'week-tomato-icon')}
            <span class="streak-day-label">${day}</span>
        `;
        streakContainer.appendChild(item);
    });
}

// 月曆式熱力圖：依真實日期排列，一頁一個月，用箭頭切換月份
function getFocusLevel(focusMilliseconds) {
    if (focusMilliseconds > 5 * 60 * 60 * 1000) return 4;
    if (focusMilliseconds >= 3 * 60 * 60 * 1000) return 3;
    if (focusMilliseconds > 60 * 60 * 1000) return 2;
    if (focusMilliseconds > 10 * 60 * 1000) return 1;
    return 0;
}

function formatHeatmapDuration(focusMilliseconds) {
    const focusMinutes = Math.floor(focusMilliseconds / 60000);
    return `${Math.floor(focusMinutes / 60)}:${String(focusMinutes % 60).padStart(2, '0')}`;
}

function getMonthIndex(year, month) {
    return year * 12 + month;
}

function getEarliestFocusMonth() {
    const firstDateKey = Object.keys(dailyFocusMilliseconds)
        .filter(dateKey => dailyFocusMilliseconds[dateKey] > 0)
        .sort()[0];
    if (!firstDateKey) return null;
    const [year, month] = firstDateKey.split('-').map(Number);
    return { year, month: month - 1 };
}

function updateHeatmapUI() {
    updateWeeklyCheckInUI();
    const heatmapGrid = document.getElementById('heatmap-grid');
    if (!heatmapGrid) return;

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayKey = getLocalDateKey(today);
    updateTodayFocusDisplay(dailyFocusMilliseconds[todayKey] || 0);

    // 可以瀏覽的範圍：最早有紀錄的月份 ～ 本月
    const currentMonth = { year: today.getFullYear(), month: today.getMonth() };
    const earliestMonth = getEarliestFocusMonth() || currentMonth;
    const minIndex = Math.min(getMonthIndex(earliestMonth.year, earliestMonth.month), getMonthIndex(currentMonth.year, currentMonth.month));
    const maxIndex = getMonthIndex(currentMonth.year, currentMonth.month);
    let viewIndex = heatmapViewMonth ? getMonthIndex(heatmapViewMonth.year, heatmapViewMonth.month) : maxIndex;
    viewIndex = Math.min(Math.max(viewIndex, minIndex), maxIndex);
    const viewYear = Math.floor(viewIndex / 12);
    const viewMonth = viewIndex % 12;

    // 這個月第一天是星期幾（星期一為第一欄）
    const firstDay = new Date(viewYear, viewMonth, 1);
    const leadingBlanks = (firstDay.getDay() + 6) % 7;
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const totalCells = Math.ceil((leadingBlanks + daysInMonth) / 7) * 7;

    heatmapGrid.innerHTML = '';
    let monthTotal = 0;
    let activeDays = 0;

    for (let index = 0; index < totalCells; index++) {
        const day = index - leadingBlanks + 1;
        const cell = document.createElement('div');

        if (day < 1 || day > daysInMonth) {
            cell.className = 'heatmap-cell-mini heatmap-cell-untracked';
            heatmapGrid.appendChild(cell);
            continue;
        }

        const date = new Date(viewYear, viewMonth, day);
        const dateKey = getLocalDateKey(date);
        const focusMilliseconds = dailyFocusMilliseconds[dateKey] || 0;
        const duration = formatHeatmapDuration(focusMilliseconds);
        monthTotal += focusMilliseconds;
        if (focusMilliseconds > 0) activeDays++;

        cell.className = `heatmap-cell-mini level-${getFocusLevel(focusMilliseconds)}`;
        if (dateKey === todayKey) cell.classList.add('is-today');
        if (date > today) cell.classList.add('is-future');
        cell.title = `${viewYear}/${viewMonth + 1}/${day}：專注 ${duration}`;

        const dateLabel = document.createElement('span');
        dateLabel.className = 'heatmap-date';
        dateLabel.innerText = String(day);
        cell.appendChild(dateLabel);

        if (focusMilliseconds > 0) {
            const durationLabel = document.createElement('span');
            durationLabel.className = 'heatmap-duration';
            durationLabel.innerText = duration;
            cell.appendChild(durationLabel);
        }

        heatmapGrid.appendChild(cell);
    }

    const pageNumber = document.getElementById('heatmap-page-number');
    const previousButton = document.getElementById('heatmap-prev');
    const nextButton = document.getElementById('heatmap-next');
    const summary = document.getElementById('heatmap-month-summary');
    if (pageNumber) pageNumber.innerText = `${viewYear} 年 ${viewMonth + 1} 月`;
    if (previousButton) previousButton.disabled = viewIndex <= minIndex;
    if (nextButton) nextButton.disabled = viewIndex >= maxIndex;
    if (summary) {
        const totalMinutes = Math.floor(monthTotal / 60000);
        summary.innerText = activeDays > 0
            ? `本月累計 ${Math.floor(totalMinutes / 60)} 小時 ${totalMinutes % 60} 分鐘 · 專注 ${activeDays} 天`
            : '這個月還沒有專注紀錄';
    }
}

function changeHeatmapMonth(step) {
    const today = new Date();
    const base = heatmapViewMonth || { year: today.getFullYear(), month: today.getMonth() };
    const target = new Date(base.year, base.month + step, 1);
    const isCurrentMonth = target.getFullYear() === today.getFullYear() && target.getMonth() === today.getMonth();
    heatmapViewMonth = isCurrentMonth ? null : { year: target.getFullYear(), month: target.getMonth() };
    updateHeatmapUI();
}

function formatFocusDuration(milliseconds) {
    const totalMinutes = Math.floor(milliseconds / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return `${hours}:${String(minutes).padStart(2, '0')}`;
}

function updateTodayFocusDisplay(milliseconds) {
    const totalMinutes = Math.floor(milliseconds / 60000);
    const hoursEl = document.getElementById('today-hours-val');
    const minutesEl = document.getElementById('today-minutes-val');
    if (hoursEl) hoursEl.innerText = Math.floor(totalMinutes / 60);
    if (minutesEl) minutesEl.innerText = String(totalMinutes % 60).padStart(2, '0');
}

function updateTodaysHarvestUI() {
    const todayKey = getLocalDateKey(new Date());
    updateTodayFocusDisplay(dailyFocusMilliseconds[todayKey] || 0);

    const subjectListEl = document.getElementById('today-subjects-list');
    if (!subjectListEl) return;

    const todayTasks = dailyTaskFocusMilliseconds[todayKey] || {};
    const taskEntries = tasks
        .map(task => ({
            task,
            milliseconds: todayTasks[String(task.id)] || 0
        }))
        .filter(entry => entry.milliseconds > 0);

    harvestPageCount = Math.ceil(taskEntries.length / 3);
    if (harvestFollowLatestPage) {
        harvestPageIndex = Math.max(0, harvestPageCount - 1);
    } else {
        harvestPageIndex = Math.min(harvestPageIndex, Math.max(0, harvestPageCount - 1));
    }

    subjectListEl.innerHTML = '';
    const pageEntries = taskEntries.slice(harvestPageIndex * 3, harvestPageIndex * 3 + 3);
    subjectListEl.classList.toggle('is-empty', pageEntries.length === 0);
    if (pageEntries.length === 0) {
        const emptyItem = document.createElement('li');
        emptyItem.className = 'harvest-empty';
        emptyItem.innerText = '待辦清單尚無項目';
        subjectListEl.appendChild(emptyItem);
    }

    pageEntries.forEach(({ task, milliseconds }) => {
        const row = document.createElement('li');
        row.className = 'sketch-subject-row';

        const topRow = document.createElement('div');
        topRow.className = 'sub-row-top';

        const name = document.createElement('span');
        name.className = 'sub-name';
        name.innerText = task.text;

        const time = document.createElement('span');
        time.className = 'sub-time';
        const totalMinutes = Math.floor(milliseconds / 60000);
        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;
        time.innerText = hours > 0 ? `${hours} 小時 ${minutes} 分` : `${minutes} 分`;

        topRow.append(name, time);

        const tomatoRow = document.createElement('div');
        tomatoRow.className = 'sub-visual-tomatoes';
        const tomatoCount = Math.min(Math.floor(milliseconds / (10 * 60 * 1000)), 15);
        for (let index = 0; index < tomatoCount; index++) {
            const tomato = document.createElement('span');
            tomato.className = 'harvest-tomato';
            tomato.setAttribute('aria-label', '專注滿10分鐘');
            tomato.innerHTML = getTomatoSVG(true, 'harvest-tomato-icon');
            tomatoRow.appendChild(tomato);
        }

        row.append(topRow, tomatoRow);
        subjectListEl.appendChild(row);
    });

    const previousButton = document.getElementById('harvest-prev');
    const nextButton = document.getElementById('harvest-next');
    const pageNumber = document.getElementById('harvest-page-number');
    if (pageNumber) {
        pageNumber.innerText = harvestPageCount > 0
            ? `第 ${harvestPageIndex + 1} 頁 / ${harvestPageCount} 頁`
            : '0 / 0';
    }
    if (previousButton) previousButton.disabled = harvestPageIndex === 0;
    if (nextButton) nextButton.disabled = harvestPageIndex >= harvestPageCount - 1;
}

function updateSketchAchievementsUI() {
    updateTodaysHarvestUI();
    updateHeatmapUI();
}

document.addEventListener('DOMContentLoaded', () => {
    updateSketchAchievementsUI();

    const previousButton = document.getElementById('heatmap-prev');
    const nextButton = document.getElementById('heatmap-next');
    const harvestPreviousButton = document.getElementById('harvest-prev');
    const harvestNextButton = document.getElementById('harvest-next');
    if (previousButton) previousButton.addEventListener('click', () => changeHeatmapMonth(-1));
    if (nextButton) nextButton.addEventListener('click', () => changeHeatmapMonth(1));
    if (harvestPreviousButton) {
        harvestPreviousButton.addEventListener('click', () => {
            if (harvestPageIndex > 0) {
                harvestPageIndex--;
                harvestFollowLatestPage = false;
                updateTodaysHarvestUI();
            }
        });
    }
    if (harvestNextButton) {
        harvestNextButton.addEventListener('click', () => {
            if (harvestPageIndex < harvestPageCount - 1) {
                harvestPageIndex++;
                harvestFollowLatestPage = harvestPageIndex === harvestPageCount - 1;
                updateTodaysHarvestUI();
            }
        });
    }
});

// ==========================================
// 10. 換裝商店分類、網格展示與動態調色邏輯
// ==========================================
let currentShopCategory = 'all';
const shopColorCategories = ['eyes', 'mouth', 'eyebrow', 'hair_front', 'hair_ext', 'hair_back', 'ahoge', 'body', 'clothes', 'outer', 'shoes'];
const defaultShopColor = '#FFFFFF';
const previousDefaultShopColor = '#F6A36F';
const savedShopColors = JSON.parse(localStorage.getItem('pomodoro_shop_colors') || '{}');
const shopColors = Object.fromEntries(shopColorCategories.map(category => [
    category,
    /^#[0-9a-f]{6}$/i.test(savedShopColors[category] || '')
        && savedShopColors[category].toLowerCase() !== previousDefaultShopColor.toLowerCase()
        ? savedShopColors[category]
        : defaultShopColor
]));
let activeColorCategory = 'hair_front';
let currentShopColor = shopColors[activeColorCategory];
const selectedShopItems = {
    eyes: 'eye_1',
    mouth: 'mouth_1',
    eyebrow: 'eyebrow_1',
    hair_front: 'hf_1',
    hair_ext: 'he_1',
    hair_back: 'hb_1',
    ahoge: 'ah_1',
    body: 'bd_1',
    clothes: 'cl_1',
    outer: 'ou_1',
    shoes: 'sh_1'
};
const DEFAULT_SHOP_SELECTION = { ...selectedShopItems }; // 多人連線：朋友沒有設定的部位用預設款
let isShopPreviewMode = false;
let previewShopItems = { ...selectedShopItems };

const shopItemsData = [
    // --- 眼睛 (eyes) ---
    { id: 'eye_1', category: 'eyes', name: '眼睛 01', mask: 'images/avatar/eye01_mask.png', line: 'images/avatar/eye01_line.png' },
    { id: 'eye_2', category: 'eyes', name: '眼睛 02', mask: 'images/avatar/eye02_mask.png', line: 'images/avatar/eye02_line.png' },
    { id: 'eye_3', category: 'eyes', name: '眼睛 03', mask: 'images/avatar/eye03_mask.png', line: 'images/avatar/eye03_line.png' },

    // --- 嘴巴 (mouth) ---
    { id: 'mouth_1', category: 'mouth', name: '嘴巴 01', mask: 'images/avatar/mouth_01.png', line: 'images/avatar/mouth_01.png' },
    { id: 'mouth_2', category: 'mouth', name: '嘴巴 02', mask: 'images/avatar/mouth_02.png', line: 'images/avatar/mouth_02.png' },
    { id: 'mouth_3', category: 'mouth', name: '嘴巴 03', mask: 'images/avatar/mouth_03.png', line: 'images/avatar/mouth_03.png' },
    { id: 'mouth_4', category: 'mouth', name: '嘴巴 04', mask: 'images/avatar/mouth_04.PNG', line: 'images/avatar/mouth_04.PNG' },

    // --- 眉毛 (eyebrow) ---
    { id: 'eyebrow_1', category: 'eyebrow', name: '眉毛 01', mask: 'images/avatar/eyebrow_01.png', line: 'images/avatar/eyebrow_01.png' },
    { id: 'eyebrow_2', category: 'eyebrow', name: '眉毛 02', mask: 'images/avatar/eyebrow_02.png', line: 'images/avatar/eyebrow_02.png' },
    { id: 'eyebrow_3', category: 'eyebrow', name: '眉毛 03', mask: 'images/avatar/eyebrow_03_mask.png', line: 'images/avatar/eyebrow_03_line.png' },

    // --- 瀏海 (hair_front) ---
    { id: 'hf_1', category: 'hair_front', name: '瀏海 01', mask: 'images/avatar/hair_front_01_mask.png', line: 'images/avatar/hair_front_01_line.png' },
    { id: 'hf_2', category: 'hair_front', name: '瀏海 02', mask: 'images/avatar/hair_front_02_mask.png', line: 'images/avatar/hair_front_02_line.png' },
    { id: 'hf_3', category: 'hair_front', name: '瀏海 03', mask: 'images/avatar/hair_front_03_mask.png', line: 'images/avatar/hair_front_03_line.png' },
    { id: 'hf_4', category: 'hair_front', name: '瀏海 04', mask: 'images/avatar/hair_front_04_mask.png', line: 'images/avatar/hair_front_04_line.png' },
    { id: 'hf_5', category: 'hair_front', name: '瀏海 05', mask: 'images/avatar/hair_front_05_mask.png', line: 'images/avatar/hair_front_05_line.png' },
    { id: 'hf_6', category: 'hair_front', name: '瀏海 06', mask: 'images/avatar/hair_front_06_mask.png', line: 'images/avatar/hair_front_06_line.png' },

    // --- 辮髮 (hair_ext) ---
    { id: 'he_1', category: 'hair_ext', name: '辮髮 01', mask: 'images/avatar/hair_ext_01_mask.png', line: 'images/avatar/hair_ext_01_line.png' },
    { id: 'he_2', category: 'hair_ext', name: '辮髮 02', mask: 'images/avatar/hair_ext_02_mask.png', line: 'images/avatar/hair_ext_02_line.png' },
    { id: 'he_3', category: 'hair_ext', name: '辮髮 03', mask: 'images/avatar/hair_ext_03_mask.png', line: 'images/avatar/hair_ext_03_line.png' },
    { id: 'he_4', category: 'hair_ext', name: '辮髮 04', mask: 'images/avatar/hair_ext_04_mask.png', line: 'images/avatar/hair_ext_04_line.png' },
    { id: 'he_none', category: 'hair_ext', name: '無', none: true },

    // --- 後髮 (hair_back) ---
    { id: 'hb_1', category: 'hair_back', name: '後髮 01', mask: 'images/avatar/hair_back_01_mask.png', line: 'images/avatar/hair_back_01_line.png' },
    { id: 'hb_2', category: 'hair_back', name: '後髮 02', mask: 'images/avatar/hair_back_02_mask.png', line: 'images/avatar/hair_back_02_line.png' },

    // --- 呆毛 (ahoge) ---
    { id: 'ah_1', category: 'ahoge', name: '呆毛 01', mask: 'images/avatar/ahoge_01_mask.png', line: 'images/avatar/ahoge_01_mask.png' },
    { id: 'ah_2', category: 'ahoge', name: '呆毛 02', mask: 'images/avatar/ahoge_02_mask.png', line: 'images/avatar/ahoge_02_line.png' },
    { id: 'ah_3', category: 'ahoge', name: '呆毛 03', mask: 'images/avatar/ahoge_03_mask.png', line: 'images/avatar/ahoge_03_line.png' },
    { id: 'ah_none', category: 'ahoge', name: '無', none: true },

    // --- 身體 (body) ---
    { id: 'bd_1', category: 'body', name: '身體 01', mask: 'images/avatar/body_01_mask.png', line: 'images/avatar/body_01_line.png' },

    // --- 衣服 (clothes) ---
    { id: 'cl_1', category: 'clothes', name: '衣服 01', mask: 'images/avatar/clothes_base_01.png', line: 'images/avatar/clothes_base_01.png' },
    { id: 'cl_2', category: 'clothes', name: '衣服 02', mask: 'images/avatar/clothes_base_02_mask.png', line: 'images/avatar/clothes_base_02_line.png' },
    { id: 'cl_3', category: 'clothes', name: '衣服 03', mask: 'images/avatar/clothes_base_03_mask.png', line: 'images/avatar/clothes_base_03_line.png' },

    // --- 外套 (outer) ---
    { id: 'ou_1', category: 'outer', name: '外套 01', mask: 'images/avatar/clothes_outer_01_mask.png', line: 'images/avatar/clothes_outer_01_line.png' },
    { id: 'ou_none', category: 'outer', name: '無', none: true },

    // --- 鞋子 (shoes) ---
    { id: 'sh_1', category: 'shoes', name: '鞋子 01', mask: 'images/avatar/shoes_01_mask.png', line: 'images/avatar/shoes_01_line.png' }
];

const shopItemUnlockPrices = {
    hair_ext: 5,
    body: 30,
    hair_back: 5,
    ahoge: 2,
    eyes: 5,
    mouth: 5,
    hair_front: 5,
    eyebrow: 2,
    clothes: 30,
    outer: 30,
    shoes: 5
};
const defaultUnlockedShopItems = shopItemsData
    .filter(item => item.name.endsWith('01') || item.none)
    .map(item => item.id);
const storedUnlockedShopItems = JSON.parse(localStorage.getItem('pomodoro_unlocked_shop_items') || '[]');
const unlockedShopItems = [...new Set([
    ...defaultUnlockedShopItems,
    ...storedUnlockedShopItems.filter(itemId => shopItemsData.some(item => item.id === itemId))
])];
localStorage.setItem('pomodoro_unlocked_shop_items', JSON.stringify(unlockedShopItems));

function confirmShopItemPurchase(item) {
    const dialog = document.getElementById('shop-purchase-dialog');
    const message = document.getElementById('shop-purchase-message');
    const confirmButton = document.getElementById('shop-purchase-yes');
    const cancelButton = document.getElementById('shop-purchase-no');
    if (!dialog || !message || !confirmButton || !cancelButton) {
        throw new Error('找不到商店購買確認視窗所需的頁面元素。');
    }

    message.textContent = `是否購買「${item.name}」？`;
    return new Promise(resolve => {
        const handleClose = () => resolve(dialog.returnValue === 'yes');
        dialog.addEventListener('close', handleClose, { once: true });
        confirmButton.onclick = () => dialog.close('yes');
        cancelButton.onclick = () => dialog.close('no');
        dialog.showModal();
    });
}

function renderShopGrid(category = 'all') {
    const gridContainer = document.getElementById('shop-grid-container');
    if (!gridContainer) return;

    gridContainer.innerHTML = '';
    const filteredItems = category === 'all' 
        ? shopItemsData 
        : shopItemsData.filter(item => item.category === category);

    if (filteredItems.length === 0) {
        gridContainer.innerHTML = '<div style="grid-column: 1/-1; text-align:center; color: var(--text-muted); padding: 20px;">此分類尚無道具</div>';
        return;
    }

    filteredItems.forEach(item => {
        const isSelected = item.id === (isShopPreviewMode
            ? previewShopItems[item.category]
            : selectedShopItems[item.category]);
        const isUnlocked = unlockedShopItems.includes(item.id);
        const showAsLocked = !isShopPreviewMode && !isUnlocked;
        const div = document.createElement('div');
        div.className = `shop-item ${isSelected ? 'selected' : ''} ${showAsLocked ? 'shop-item-locked' : ''}`;
        div.dataset.category = item.category;
        const preview = document.createElement('div');
        preview.className = 'shop-item-preview';

        if (item.none) {
            preview.classList.add('shop-item-preview-empty');
        } else {
            const maskLayer = document.createElement('div');
            maskLayer.className = 'shop-thumb-mask';
            maskLayer.style.backgroundColor = shopColors[item.category];
            const maskImage = `url("${item.mask}")`;
            maskLayer.style.maskImage = maskImage;
            maskLayer.style.setProperty('-webkit-mask-image', maskImage);
            preview.appendChild(maskLayer);

            const lineLayer = document.createElement('img');
            lineLayer.src = item.line;
            lineLayer.className = 'shop-thumb-layer';
            lineLayer.alt = `${item.name} line`;
            if (item.mask === item.line) {
                lineLayer.classList.add('shop-thumb-original');
            }
            preview.appendChild(lineLayer);
        }
        if (showAsLocked) {
            const lockOverlay = document.createElement('span');
            lockOverlay.className = 'shop-item-lock-overlay';
            lockOverlay.setAttribute('aria-label', '尚未解鎖');
            lockOverlay.innerHTML = '<i class="fa-solid fa-lock" aria-hidden="true"></i>';
            preview.appendChild(lockOverlay);
        }

        const itemName = document.createElement('span');
        itemName.className = 'shop-item-name';
        itemName.textContent = item.name;
        div.prepend(preview);
        div.appendChild(itemName);
        if (showAsLocked) {
            const priceLabel = document.createElement('span');
            priceLabel.className = 'shop-item-price';
            priceLabel.setAttribute('aria-label', `解鎖需要 ${shopItemUnlockPrices[item.category]} 金幣`);
            priceLabel.innerHTML = `<i class="fa-solid fa-coins icon-coin" aria-hidden="true"></i><span>${shopItemUnlockPrices[item.category]}</span>`;
            div.appendChild(priceLabel);
        }
        div.onclick = async () => {
            if (!isShopPreviewMode && !unlockedShopItems.includes(item.id)) {
                if (!await confirmShopItemPurchase(item)) return;
                if (!deductCoins(shopItemUnlockPrices[item.category])) return;
                unlockedShopItems.push(item.id);
                localStorage.setItem('pomodoro_unlocked_shop_items', JSON.stringify(unlockedShopItems));
            }

            if (isShopPreviewMode) {
                previewShopItems[item.category] = item.id;
            } else {
                selectedShopItems[item.category] = item.id;
                notifyAvatarChanged();
            }
            setActiveColorCategory(item.category);
            const targetContainers = isShopPreviewMode
                ? document.querySelectorAll('#page-shop .avatar-layered-container')
                : document.querySelectorAll('.avatar-layered-container');
            targetContainers.forEach(container => {
                equipShopItem(container, item);
            });
            renderShopGrid(currentShopCategory);
        };
        gridContainer.appendChild(div);
    });
}

const avatarLayerNames = {
    hair_ext: { mask: 'hair ext mask', line: 'hair ext line' },
    body: { mask: 'body mask', line: 'body line' },
    hair_back: { mask: 'hair back mask', line: 'hair back line' },
    eyes: { mask: 'eye mask', line: 'eye line' },
    mouth: { line: 'mouth' },
    hair_front: { mask: 'hair front mask', line: 'hair front line' },
    eyebrow: { line: 'eyebrow' },
    clothes: { mask: 'clothes mask', line: 'clothes line' },
    outer: { mask: 'outer mask', line: 'outer line' },
    shoes: { mask: 'shoes mask', line: 'shoes line' }
};

function setShopPreviewMode(enabled) {
    if (isShopPreviewMode === enabled) return;

    isShopPreviewMode = enabled;
    if (enabled) {
        previewShopItems = { ...selectedShopItems };
    } else {
        const shopPreview = document.querySelector('#page-shop .avatar-layered-container');
        if (shopPreview) {
            Object.values(selectedShopItems)
                .map(itemId => shopItemsData.find(item => item.id === itemId))
                .filter(Boolean)
                .forEach(item => equipShopItem(shopPreview, item));
        }
    }

    const toggle = document.getElementById('shop-preview-toggle');
    const status = document.getElementById('shop-preview-status');
    if (toggle) toggle.setAttribute('aria-checked', String(enabled));
    if (status) status.textContent = enabled ? 'ON' : 'OFF';
    renderShopGrid(currentShopCategory);
}

function equipShopItem(container, item) {
    let maskLayer;
    let lineLayer;

    if (item.none) {
        if (item.category === 'ahoge') {
            container.querySelectorAll('img.avatar-mask[alt^="ahoge"], img.avatar-line[alt^="ahoge"]')
                .forEach(layer => {
                    layer.style.display = 'none';
                });
        } else {
            const layerNames = avatarLayerNames[item.category];
            if (!layerNames) return;
            if (layerNames.mask) {
                maskLayer = container.querySelector(`img.avatar-mask[alt="${layerNames.mask}"]`);
            }
            if (layerNames.line) {
                lineLayer = container.querySelector(`img.avatar-line[alt="${layerNames.line}"]`);
            }
            if (maskLayer) maskLayer.style.display = 'none';
            if (lineLayer) lineLayer.style.display = 'none';
        }

        const tintLayer = container.querySelector(`.avatar-mask-tint[data-category="${item.category}"]`);
        if (tintLayer) tintLayer.style.display = 'none';
        return;
    }

    if (item.category === 'ahoge') {
        const masks = [...container.querySelectorAll('img.avatar-mask[alt^="ahoge"]')];
        const lines = [...container.querySelectorAll('img.avatar-line[alt^="ahoge"]')];
        maskLayer = masks[0];
        lineLayer = lines[0];
        masks.forEach((layer, index) => {
            layer.style.display = index === 0 ? '' : 'none';
        });
        lines.forEach((layer, index) => {
            layer.style.display = index === 0 ? '' : 'none';
        });
    } else {
        const layerNames = avatarLayerNames[item.category];
        if (!layerNames) return;
        if (layerNames.mask) {
            maskLayer = container.querySelector(`img.avatar-mask[alt="${layerNames.mask}"]`);
        }
        lineLayer = container.querySelector(`img.avatar-line[alt="${layerNames.line}"]`);
    }

    if (!lineLayer) return;

    if (maskLayer) {
        maskLayer.style.display = '';
        maskLayer.src = item.mask;
        maskLayer.style.visibility = 'hidden';
    }

    let tintLayer = container.querySelector(`.avatar-mask-tint[data-category="${item.category}"]`);
    if (!tintLayer) {
        tintLayer = document.createElement('div');
        tintLayer.className = 'avatar-mask-tint';
        tintLayer.dataset.category = item.category;
        container.appendChild(tintLayer);
    }
    tintLayer.style.display = '';

    const maskImage = `url("${item.mask}")`;
    tintLayer.style.maskImage = maskImage;
    tintLayer.style.setProperty('-webkit-mask-image', maskImage);
    tintLayer.style.backgroundColor = shopColors[item.category];
    tintLayer.style.zIndex = maskLayer
        ? maskLayer.style.zIndex
        : String(Math.max(0, Number(lineLayer.style.zIndex) - 1));

    lineLayer.src = item.line;
    lineLayer.style.filter = item.category === 'ahoge' && item.mask === item.line
        ? 'drop-shadow(1px 0 #8E4849) drop-shadow(-1px 0 #8E4849) drop-shadow(0 1px #8E4849) drop-shadow(0 -1px #8E4849)'
        : '';
    lineLayer.style.display = '';
    lineLayer.classList.toggle('avatar-layer-line-original', item.mask === item.line);
}

function setActiveColorCategory(category) {
    if (!shopColorCategories.includes(category)) return;

    activeColorCategory = category;
    currentShopColor = shopColors[category];

    const colorInput = document.getElementById('custom-color-input');
    if (colorInput) colorInput.value = currentShopColor;

    const targetLabel = document.getElementById('mask-color-target');
    if (targetLabel) targetLabel.textContent = `套用至：${getCategoryChineseName(category)}`;
}

window.filterShopCategory = function(category) {
    currentShopCategory = category;
    setActiveColorCategory(category);
    document.querySelectorAll('.filter-toggle .filter-btn').forEach(btn => {
        btn.classList.remove('active');
        if (btn.textContent.includes(getCategoryChineseName(category))) {
            btn.classList.add('active');
        }
    });
    renderShopGrid(category);
};

function getCategoryChineseName(cat) {
    const map = { 
        all: '全部', 
        hair_ext: '辮髮', 
        body: '身體', 
        hair_back: '後髮', 
        ahoge: '呆毛', 
        eyes: '眼睛', 
        mouth: '嘴巴', 
        hair_front: '瀏海', 
        eyebrow: '眉毛', 
        clothes: '衣服', 
        outer: '外套', 
        shoes: '鞋子' 
    };
    return map[cat] || '';
}

window.applyColor = function(hexColor) {
    currentShopColor = hexColor;
    shopColors[activeColorCategory] = hexColor;
    localStorage.setItem('pomodoro_shop_colors', JSON.stringify(shopColors));

    const shopGrid = document.getElementById('shop-grid-container');
    if (shopGrid) {
        shopGrid.querySelectorAll(`.shop-item[data-category="${activeColorCategory}"] .shop-thumb-mask`)
            .forEach(layer => {
                layer.style.backgroundColor = hexColor;
            });
    }

    document.querySelectorAll(`.avatar-mask-tint[data-category="${activeColorCategory}"]`).forEach(layer => {
        layer.style.backgroundColor = hexColor;
    });

    const colorInput = document.getElementById('custom-color-input');
    if (colorInput && colorInput.value.toLowerCase() !== hexColor.toLowerCase()) {
        colorInput.value = hexColor;
    }
    notifyAvatarChanged();
};

window.pickScreenColor = async function() {
    if (typeof window.EyeDropper !== 'function') {
        return;
    }

    try {
        const { sRGBHex } = await new window.EyeDropper().open();
        window.applyColor(sRGBHex);
    } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
            return;
        }

        console.error('無法使用滴管吸取顏色。', error);
    }
};

// 確保網頁載入時自動渲染商店格子
document.addEventListener('DOMContentLoaded', () => {
    renderShopGrid('all');
    setActiveColorCategory(activeColorCategory);
    const initialItems = Object.values(selectedShopItems)
        .map(itemId => shopItemsData.find(item => item.id === itemId))
        .filter(Boolean);
    document.querySelectorAll('.avatar-layered-container').forEach(container => {
        initialItems.forEach(item => equipShopItem(container, item));
    });
    window.applyColor(currentShopColor);

    const previewToggle = document.getElementById('shop-preview-toggle');
    if (previewToggle) {
        previewToggle.addEventListener('click', () => {
            setShopPreviewMode(!isShopPreviewMode);
        });
    }

    const eyedropperButton = document.getElementById('eyedropper-btn');
    if (eyedropperButton && typeof window.EyeDropper !== 'function') {
        eyedropperButton.disabled = true;
        eyedropperButton.title = '此瀏覽器不支援滴管，請使用自訂調色盤滑動選色';
    }
});


// ==========================================
// 導覽列收合：平常只顯示番茄 logo，點一下才展開
// ==========================================
(function setupNavToggle() {
    const appContainer = document.querySelector('.app-container');
    const toggle = document.getElementById('nav-toggle');
    const sidebar = document.getElementById('sidebar');
    if (!appContainer || !toggle || !sidebar) return;

    function setNavOpen(open) {
        appContainer.classList.toggle('nav-open', open);
        toggle.setAttribute('aria-expanded', String(open));
        const label = open ? '收起導覽列' : '打開導覽列';
        toggle.setAttribute('aria-label', label);
        toggle.title = label;
    }

    toggle.addEventListener('click', (event) => {
        event.stopPropagation();
        setNavOpen(!appContainer.classList.contains('nav-open'));
    });

    // 選了頁面就自動收起；收起時只看得到 icon，滑鼠移上去會顯示名稱
    document.querySelectorAll('.nav-item').forEach((item) => {
        const label = item.querySelector('span');
        if (label) {
            item.title = label.textContent.trim();
            item.setAttribute('aria-label', label.textContent.trim());
        }
        item.addEventListener('click', () => setNavOpen(false));
    });

    // 點導覽列以外的地方、或按 Esc 也會收起
    document.addEventListener('click', (event) => {
        if (appContainer.classList.contains('nav-open') && !sidebar.contains(event.target)) setNavOpen(false);
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') setNavOpen(false);
    });

    setNavOpen(false);
})();
// ==========================================
// 11. 番茄進度列、開始/預計結束時間與使用教學抽屜
// ==========================================
const timerProgressBarEl = document.getElementById('timer-progress-bar');
const timerScheduleTextEl = document.getElementById('timer-schedule-text');

function formatClockHHMM(dateObj) {
    const hh = String(dateObj.getHours()).padStart(2, '0');
    const mm = String(dateObj.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
}

function getCurrentScreenTomatoCount() {
    const cards = document.querySelectorAll('.setting-card');
    if (cards.length >= 3) {
        const inputEl = cards[2].querySelector('.setting-value');
        const parsed = inputEl ? parseInt(inputEl.value, 10) : NaN;
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 99) {
            return parsed;
        }
    }
    return Math.max(1, Number(tomatoCountSetting) || 4);
}

function updateTimerProgressBarUI() {
    if (!timerProgressBarEl) return;

    const total = getCurrentScreenTomatoCount();
    const rem = Math.max(0, Math.min(total, Number(remainingTomatoes) ?? total));
    const isFreshIdle = !isRunning && !isTimerPaused && rem === tomatoCountSetting;
    const completed = isFreshIdle ? 0 : Math.max(0, total - rem);

    // 參考 Tomodoro_Horizontal_Tomatoes.html 的三段式動態：
    // 1. i < completed：已完成 → 實心番茄
    // 2. i === completed 且計時進行/暫停中：正在進行 → 實心番茄 + 呼吸閃爍 (.is-current)
    // 3. 其餘：尚未開始 → 白色空心番茄
    let html = '';
    for (let i = 0; i < total; i++) {
        if (i < completed) {
            html += `<span class="timer-progress-tomato is-done">${getTomatoSVG(true)}</span>`;
        } else if (i === completed && (isRunning || isTimerPaused)) {
            html += `<span class="timer-progress-tomato is-current">${getTomatoSVG(true)}</span>`;
        } else {
            html += `<span class="timer-progress-tomato is-pending">${getTomatoSVG(false)}</span>`;
        }
    }
    timerProgressBarEl.innerHTML = html;
}

function updateTimerScheduleUI() {
    if (!timerScheduleTextEl) return;

    const now = new Date();
    // 估算整組剩餘或完整循環的總分鐘數
    const workMins = Math.max(1, Number(workTimeSetting) || 25);
    const breakMins = Math.max(0, Number(breakTimeSetting) || 0);
    const count = Math.max(1, Number(tomatoCountSetting) || 1);
    const rem = Math.max(0, Math.min(count, Number(remainingTomatoes) ?? count));

    let startDate = now;
    let remainingDurationMs = 0;

    if (isRunning && targetTime) {
        remainingDurationMs = Math.max(0, targetTime - Date.now());
        if (isWorkMode) {
            const laterTomatoes = Math.max(0, rem - 1);
            remainingDurationMs += (laterTomatoes * workMins + laterTomatoes * breakMins) * 60000;
        } else {
            remainingDurationMs += (rem * workMins + Math.max(0, rem - 1) * breakMins) * 60000;
        }
    } else if (isTimerPaused) {
        remainingDurationMs = Math.max(0, totalSeconds) * 1000;
        if (isWorkMode) {
            const laterTomatoes = Math.max(0, rem - 1);
            remainingDurationMs += (laterTomatoes * workMins + laterTomatoes * breakMins) * 60000;
        } else {
            remainingDurationMs += (rem * workMins + Math.max(0, rem - 1) * breakMins) * 60000;
        }
    } else {
        remainingDurationMs = (count * workMins + Math.max(0, count - 1) * breakMins) * 60000;
    }

    const endDate = new Date(startDate.getTime() + remainingDurationMs);
    timerScheduleTextEl.textContent = `開始時間：${formatClockHHMM(startDate)} ｜ 預計結束：${formatClockHHMM(endDate)}`;
}

// 掛載畫面刷新，不改動原本計時器內部邏輯
const _origUpdateTimerDisplay = updateTimerDisplay;
updateTimerDisplay = function() {
    _origUpdateTimerDisplay();
    updateTimerScheduleUI();
};

const _origUpdateTomatoDisplayUI = updateTomatoDisplayUI;
updateTomatoDisplayUI = function() {
    _origUpdateTomatoDisplayUI();
    updateTimerProgressBarUI();
    updateTimerScheduleUI();
};

(function setupTutorialDrawer() {
    const widget = document.querySelector('.tutorial-widget');
    const toggleBtn = document.getElementById('tutorial-toggle-btn');
    const closeBtn = document.getElementById('tutorial-close-btn');
    const drawer = document.getElementById('tutorial-drawer');
    if (!toggleBtn || !drawer) return;

    function setTutorialOpen(open) {
        if (widget) widget.classList.toggle('is-open', open);
        drawer.classList.toggle('is-open', open);
        toggleBtn.setAttribute('aria-expanded', String(open));
        drawer.setAttribute('aria-hidden', String(!open));
    }

    toggleBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        const willOpen = !drawer.classList.contains('is-open');
        setTutorialOpen(willOpen);
    });

    if (closeBtn) {
        closeBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            setTutorialOpen(false);
        });
    }

    document.addEventListener('click', (event) => {
        if (drawer.classList.contains('is-open') && !drawer.contains(event.target) && !toggleBtn.contains(event.target)) {
            setTutorialOpen(false);
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && drawer.classList.contains('is-open')) {
            setTutorialOpen(false);
        }
    });
})();

document.addEventListener('DOMContentLoaded', () => {
    updateTimerProgressBarUI();
    updateTimerScheduleUI();
});
/* ============================================================================
   手繪不規則對話框：慢慢浮出/淡出 + 隨機左右側 + 一般/摸摸獨立語句 + 功能開關
   ============================================================================ */
   (function initCharacterSpeechBubble() {
    const LINES_STORAGE_KEY = 'tomodoro_custom_speech_lines_v2';
    const PAT_LINES_STORAGE_KEY = 'tomodoro_custom_pat_lines_v1';
    const ENABLED_KEY = 'tomodoro_speech_enabled_v1';

    const DEFAULT_LINES = [
        '「專注的時候，你最棒了！加油加油！✨」',
        '「慢慢來沒關係，一步一步往前走～」',
        '「喝口水、伸個懶腰，準備好了嗎？」'
    ];

    const DEFAULT_PAT_LINES = [
        '「欸嘿嘿～被摸摸了！✨」',
        '「好舒服喔，專心力氣又回來了！」',
        '「再摸一下也沒關係喔～♡」'
    ];

    const bubbleEl = document.getElementById('character-speech-bubble');
    const textEl = document.getElementById('speech-bubble-text');
    const editBtn = document.getElementById('speech-edit-btn');
    const reopenBtn = document.getElementById('speech-reopen-btn');
    const popoverEl = document.getElementById('speech-editor-popover');
    const closeBtn = document.getElementById('speech-editor-close');
    const enableToggle = document.getElementById('speech-enable-toggle');
    const linesListEl = document.getElementById('speech-lines-list');
    const addLineBtn = document.getElementById('speech-add-line-btn');
    const patLinesListEl = document.getElementById('pat-lines-list');
    const patAddLineBtn = document.getElementById('pat-add-line-btn');
    const saveBtn = document.getElementById('speech-save-btn');
    const resetBtn = document.getElementById('speech-reset-btn');

    if (!bubbleEl || !textEl || !editBtn || !linesListEl || !patLinesListEl) return;

    let lastSide = null;
    let fadeOutTimer = null;
    let nextAppearTimer = null;
    let isHovered = false;

    function clearTimers() {
        if (fadeOutTimer) {
            clearTimeout(fadeOutTimer);
            fadeOutTimer = null;
        }
        if (nextAppearTimer) {
            clearTimeout(nextAppearTimer);
            nextAppearTimer = null;
        }
    }

    function isEditing() {
        return Boolean(popoverEl && !popoverEl.hidden);
    }

    function isSpeechEnabled() {
        try {
            const raw = localStorage.getItem(ENABLED_KEY);
            return raw === null ? true : raw === 'true';
        } catch (err) {
            return true;
        }
    }

    function setSpeechEnabled(enabled) {
        try {
            localStorage.setItem(ENABLED_KEY, String(Boolean(enabled)));
        } catch (err) {
            // 忽略儲存錯誤
        }
        applyEnabledState(Boolean(enabled));
    }

    function applyEnabledState(enabled) {
        if (enableToggle) enableToggle.checked = enabled;
        if (!enabled) {
            clearTimers();
            bubbleEl.classList.remove('is-visible', 'is-fading-out');
            if (reopenBtn) reopenBtn.hidden = false;
        } else {
            if (reopenBtn) reopenBtn.hidden = true;
            showBubble();
        }
    }

    function loadArray(storageKey, fallback) {
        try {
            const raw = localStorage.getItem(storageKey);
            if (!raw) return [...fallback];
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed) && parsed.length > 0) {
                const cleaned = parsed.map((s) => String(s).trim()).filter(Boolean);
                if (cleaned.length > 0) return cleaned;
            }
        } catch (err) {
            // 忽略讀取錯誤
        }
        return [...fallback];
    }

    function saveArray(storageKey, lines) {
        try {
            localStorage.setItem(storageKey, JSON.stringify(lines));
        } catch (err) {
            // 忽略寫入錯誤
        }
    }

    function loadLines() {
        return loadArray(LINES_STORAGE_KEY, DEFAULT_LINES);
    }

    function loadPatLines() {
        return loadArray(PAT_LINES_STORAGE_KEY, DEFAULT_PAT_LINES);
    }

    function pickRandomSide() {
        const sides = ['side-left', 'side-right'];
        const candidates = sides.filter((s) => s !== lastSide);
        const chosen = candidates[Math.floor(Math.random() * candidates.length)] || 'side-right';
        lastSide = chosen;
        return chosen;
    }

    function scheduleFadeOut(delayMs = 4600) {
        if (fadeOutTimer) clearTimeout(fadeOutTimer);
        fadeOutTimer = setTimeout(() => {
            if (!isSpeechEnabled()) return;
            if (isHovered || isEditing()) {
                scheduleFadeOut(2000);
                return;
            }
            bubbleEl.classList.remove('is-visible');
            bubbleEl.classList.add('is-fading-out');

            nextAppearTimer = setTimeout(() => {
                bubbleEl.classList.remove('is-fading-out');
                if (isSpeechEnabled()) showBubble();
            }, 1900);
        }, delayMs);
    }

    function showBubble(forcedText) {
        if (!isSpeechEnabled()) return;
        clearTimers();
        const lines = loadLines();
        const line = forcedText && forcedText.trim()
            ? forcedText.trim()
            : lines[Math.floor(Math.random() * lines.length)];

        const side = pickRandomSide();
        bubbleEl.classList.remove('side-left', 'side-right', 'is-visible', 'is-fading-out');
        bubbleEl.classList.add(side);
        textEl.textContent = line;

        void bubbleEl.offsetWidth;
        bubbleEl.classList.add('is-visible');
        scheduleFadeOut(4600);
    }

    function showPatBubble() {
        if (!isSpeechEnabled()) return;
        const patLines = loadPatLines();
        const chosen = patLines[Math.floor(Math.random() * patLines.length)];
        showBubble(chosen);
    }

    function refreshListIndices(container) {
        const rows = container.querySelectorAll('.speech-line-row');
        rows.forEach((row, idx) => {
            const badge = row.querySelector('.speech-line-index');
            if (badge) badge.textContent = String(idx + 1);
        });
    }

    function createLineRow(container, value = '', placeholder = '輸入一句對話...') {
        const row = document.createElement('div');
        row.className = 'speech-line-row';

        const indexSpan = document.createElement('span');
        indexSpan.className = 'speech-line-index';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'speech-line-input';
        input.maxLength = 40;
        input.placeholder = placeholder;
        input.value = value;

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'speech-line-del';
        delBtn.title = '刪除此句';
        delBtn.setAttribute('aria-label', '刪除此句');
        delBtn.textContent = '✕';
        delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (container.children.length <= 1) {
                input.value = '';
                input.focus();
                return;
            }
            row.remove();
            refreshListIndices(container);
        });

        row.append(indexSpan, input, delBtn);
        return row;
    }

    function renderListInputs(container, lines, placeholder) {
        container.innerHTML = '';
        const list = lines.length > 0 ? lines : [''];
        list.forEach((text) => {
            container.appendChild(createLineRow(container, text, placeholder));
        });
        refreshListIndices(container);
    }

    function collectListInputs(container) {
        return Array.from(container.querySelectorAll('.speech-line-input'))
            .map((inp) => inp.value.trim())
            .filter(Boolean);
    }

    function openEditor() {
        if (!popoverEl) return;
        if (enableToggle) enableToggle.checked = isSpeechEnabled();
        renderListInputs(linesListEl, loadLines(), '輸入一句一般對話...');
        renderListInputs(patLinesListEl, loadPatLines(), '輸入一句摸摸語句...');
        popoverEl.hidden = false;
    }

    function closeEditor() {
        if (!popoverEl) return;
        popoverEl.hidden = true;
    }

    bubbleEl.addEventListener('mouseenter', () => {
        isHovered = true;
    });

    bubbleEl.addEventListener('mouseleave', () => {
        isHovered = false;
        if (bubbleEl.classList.contains('is-visible') && !isEditing()) {
            scheduleFadeOut(2500);
        }
    });

    editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!popoverEl) return;
        popoverEl.hidden ? openEditor() : closeEditor();
    });

    reopenBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        openEditor();
    });

    closeBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        closeEditor();
    });

    addLineBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        const row = createLineRow(linesListEl, '', '輸入一句一般對話...');
        linesListEl.appendChild(row);
        refreshListIndices(linesListEl);
        row.querySelector('input')?.focus();
    });

    patAddLineBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        const row = createLineRow(patLinesListEl, '', '輸入一句摸摸語句...');
        patLinesListEl.appendChild(row);
        refreshListIndices(patLinesListEl);
        row.querySelector('input')?.focus();
    });

    enableToggle?.addEventListener('change', () => {
        setSpeechEnabled(enableToggle.checked);
    });

    saveBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        const collectedNormal = collectListInputs(linesListEl);
        const collectedPat = collectListInputs(patLinesListEl);

        const finalNormal = collectedNormal.length > 0 ? collectedNormal : [...DEFAULT_LINES];
        const finalPat = collectedPat.length > 0 ? collectedPat : [...DEFAULT_PAT_LINES];

        saveArray(LINES_STORAGE_KEY, finalNormal);
        saveArray(PAT_LINES_STORAGE_KEY, finalPat);

        const enabled = enableToggle ? enableToggle.checked : true;
        setSpeechEnabled(enabled);
        closeEditor();
        if (enabled) {
            showBubble(finalNormal[0]);
        }
    });

    resetBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        try {
            localStorage.removeItem(LINES_STORAGE_KEY);
            localStorage.removeItem(PAT_LINES_STORAGE_KEY);
        } catch (err) {
            // 忽略錯誤
        }
        renderListInputs(linesListEl, DEFAULT_LINES, '輸入一句一般對話...');
        renderListInputs(patLinesListEl, DEFAULT_PAT_LINES, '輸入一句摸摸語句...');
    });

    popoverEl?.addEventListener('click', (e) => {
        e.stopPropagation();
    });

    document.addEventListener('click', () => {
        closeEditor();
    });

    applyEnabledState(isSpeechEnabled());

    window.TomodoroSpeech = {
        show: showBubble,
        showPat: showPatBubble,
        getPatLines: loadPatLines,
        setEnabled: setSpeechEnabled
    };
})();

/* ============================================================================
   角色互動控制器：隨機眨眼 + 點頭 + 隨機方向角度微歪摸摸 + 自訂摸摸語句
   ============================================================================ */
(function initCharacterInteractions() {
    const avatarBox = document.getElementById('avatar-svg-container');
    const motionLayer = document.getElementById('avatar-motion-layer');
    const startBtn = document.getElementById('start-btn');
    const applyBtn = document.getElementById('apply-settings-btn');

    if (!avatarBox) return;

    let blinkTimer = null;
    let patTimer = null;
    let nodTimer = null;
    let isPatting = false;
    let lastTiltIndex = -1;

    // 多組不同方向與角度的微歪擺動方案
    const PAT_TILT_PRESETS = [
        { tilt1: '-4.2deg', tilt2: '2.6deg', tilt3: '-1.0deg', shiftY: '-2px' },
        { tilt1: '4.2deg',  tilt2: '-2.6deg', tilt3: '1.0deg', shiftY: '-2px' },
        { tilt1: '-2.8deg', tilt2: '3.8deg', tilt3: '-1.4deg', shiftY: '-3px' },
        { tilt1: '2.8deg',  tilt2: '-3.8deg', tilt3: '1.4deg', shiftY: '-3px' },
        { tilt1: '-5.0deg', tilt2: '1.8deg', tilt3: '-0.8deg', shiftY: '-1px' },
        { tilt1: '5.0deg',  tilt2: '-1.8deg', tilt3: '0.8deg', shiftY: '-1px' }
    ];

    function pickRandomTiltPreset() {
        const indices = PAT_TILT_PRESETS.map((_, i) => i).filter((i) => i !== lastTiltIndex);
        const idx = indices[Math.floor(Math.random() * indices.length)] ?? 0;
        lastTiltIndex = idx;
        return PAT_TILT_PRESETS[idx];
    }

    function triggerBlinkOnce(durationMs = 150) {
        if (isPatting) return;
        avatarBox.classList.add('is-blinking');
        setTimeout(() => {
            avatarBox.classList.remove('is-blinking');
        }, durationMs);
    }

    function scheduleNextBlink() {
        if (blinkTimer) clearTimeout(blinkTimer);
        const nextDelay = 2600 + Math.floor(Math.random() * 3400);
        blinkTimer = setTimeout(() => {
            if (!isPatting) {
                triggerBlinkOnce(145);
                if (Math.random() < 0.25) {
                    setTimeout(() => triggerBlinkOnce(135), 260);
                }
            }
            scheduleNextBlink();
        }, nextDelay);
    }

    function triggerNod() {
        if (!motionLayer) return;
        if (nodTimer) clearTimeout(nodTimer);
        motionLayer.classList.remove('is-nodding');
        void motionLayer.offsetWidth;
        motionLayer.classList.add('is-nodding');
        nodTimer = setTimeout(() => {
            motionLayer.classList.remove('is-nodding');
        }, 600);
    }

    function triggerPat() {
        avatarBox.classList.remove('is-blinking');
        if (patTimer) clearTimeout(patTimer);

        const preset = pickRandomTiltPreset();
        if (motionLayer) {
            motionLayer.style.setProperty('--pat-tilt-1', preset.tilt1);
            motionLayer.style.setProperty('--pat-tilt-2', preset.tilt2);
            motionLayer.style.setProperty('--pat-tilt-3', preset.tilt3);
            motionLayer.style.setProperty('--pat-shift-y', preset.shiftY);

            motionLayer.classList.remove('is-patting');
            void motionLayer.offsetWidth;
            motionLayer.classList.add('is-patting');
        }

        isPatting = true;
        avatarBox.classList.remove('is-patting');
        void avatarBox.offsetWidth;
        avatarBox.classList.add('is-patting');

        if (window.TomodoroSpeech && typeof window.TomodoroSpeech.showPat === 'function') {
            window.TomodoroSpeech.showPat();
        }

        patTimer = setTimeout(() => {
            isPatting = false;
            avatarBox.classList.remove('is-patting');
            motionLayer?.classList.remove('is-patting');
        }, 1200);
    }

    avatarBox.addEventListener('click', (e) => {
        e.stopPropagation();
        triggerPat();
    });

    startBtn?.addEventListener('click', () => {
        triggerNod();
    });

    applyBtn?.addEventListener('click', () => {
        triggerNod();
    });

    scheduleNextBlink();

    window.TomodoroAvatar = {
        nod: triggerNod,
        pat: triggerPat,
        blink: triggerBlinkOnce
    };
})();
/* ============================================================================
   RWD 側邊選單：窄螢幕點擊番茄 Logo（#nav-toggle）開合抽屜
   ============================================================================ */
(function initMobileDrawerMenu() {
    const appContainer = document.querySelector('.app-container');
    const logoToggleBtn = document.getElementById('nav-toggle');
    const backdrop = document.getElementById('mobile-sidebar-backdrop');
    const sidebar = document.getElementById('sidebar');

    if (!appContainer || !logoToggleBtn || !backdrop || !sidebar) return;

    function isMobileViewport() {
        return window.innerWidth <= 900;
    }

    function setDrawerOpen(open) {
        const isOpen = Boolean(open) && isMobileViewport();
        appContainer.classList.toggle('mobile-drawer-open', isOpen);
        logoToggleBtn.setAttribute('aria-expanded', String(isOpen));
        backdrop.hidden = !isOpen;
    }

    logoToggleBtn.addEventListener('click', (e) => {
        if (!isMobileViewport()) return;
        e.stopPropagation();
        const currentlyOpen = appContainer.classList.contains('mobile-drawer-open');
        setDrawerOpen(!currentlyOpen);
    }, true);

    backdrop.addEventListener('click', () => {
        setDrawerOpen(false);
    });

    sidebar.querySelectorAll('.nav-item').forEach((item) => {
        item.addEventListener('click', () => {
            if (isMobileViewport()) setDrawerOpen(false);
        });
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && appContainer.classList.contains('mobile-drawer-open')) {
            setDrawerOpen(false);
        }
    });

    window.addEventListener('resize', () => {
        if (!isMobileViewport()) {
            setDrawerOpen(false);
        }
    });
})();
/* ============================================================================
   桌寵休息狀態同步器：休息倒數時自動切換 rest_eyes + sleep_zzz
   ============================================================================ */
   (function initCharacterRestState() {
    const avatarBox = document.getElementById('avatar-svg-container');
    if (!avatarBox) return;

    let wasResting = false;

    const REST_START_LINES = [
        '「辛苦啦～先閉上眼睛休息一下吧… zzz 💤」',
        '「休息時間到囉！喝口水、伸個懶腰～」',
        '「充飽電再繼續下一顆番茄吧～✨」'
    ];

    function syncCharacterRestState() {
        const restingNow = Boolean(
            typeof isRunning !== 'undefined' && isRunning &&
            typeof isWorkMode !== 'undefined' && !isWorkMode
        );

        avatarBox.classList.toggle('is-resting', restingNow);

        // 剛進入休息模式時，讓桌寵說一句休息提示
        if (restingNow && !wasResting) {
            avatarBox.classList.remove('is-blinking');
            if (window.TomodoroSpeech && typeof window.TomodoroSpeech.show === 'function') {
                const line = REST_START_LINES[Math.floor(Math.random() * REST_START_LINES.length)];
                window.TomodoroSpeech.show(line);
            }
        }

        wasResting = restingNow;
    }

    // 監聽計時狀態變化與定時檢查，確保切換專注/休息/重置時即時同步
    window.addEventListener('tomodoro:timer', syncCharacterRestState);
    setInterval(syncCharacterRestState, 500);
    syncCharacterRestState();
})();
/* ============================================================================
   桌寵進階情境互動：新手教學提醒 + Hover 情境提示（重點提醒套用設定）+ 休息雙擊喚醒
   ============================================================================ */
   (function initAdvancedPetGuidance() {
    const ONBOARDING_HINT_KEY = 'tomodoro_onboarding_hint_shown_v1';

    const avatarBox = document.getElementById('avatar-svg-container');
    const motionLayer = document.getElementById('avatar-motion-layer');
    const settingsPanel = document.querySelector('#page-timer .settings-panel');
    const applyBtn = document.querySelector('#page-timer .btn-apply');
    const startBtn = document.getElementById('start-btn');

    let hasPendingSettingChanges = false;
    let lastHintAt = 0;
    let wakeUpTimer = null;
    let wakeBounceTimer = null;

    function speakIfAvailable(text, cooldownMs = 7000) {
        const now = Date.now();
        if (now - lastHintAt < cooldownMs) return;
        if (window.TomodoroSpeech && typeof window.TomodoroSpeech.show === 'function') {
            lastHintAt = now;
            window.TomodoroSpeech.show(text);
        }
    }

    function isCurrentlyResting() {
        return Boolean(
            typeof isRunning !== 'undefined' && isRunning &&
            typeof isWorkMode !== 'undefined' && !isWorkMode
        );
    }

    // ------------------------------------------------------------------------
    // 1. 新手第一次使用提醒（不擋畫面，用對話框提示看右上角使用教學）
    // ------------------------------------------------------------------------
    function checkAndShowOnboardingHint() {
        try {
            if (localStorage.getItem(ONBOARDING_HINT_KEY) === 'true') return;
            const hasTasks = Boolean(localStorage.getItem('pomodoro_tasks'));
            const hasFocusHistory = Boolean(localStorage.getItem('pomodoro_daily_focus_ms'));
            if (hasTasks || hasFocusHistory) {
                localStorage.setItem(ONBOARDING_HINT_KEY, 'true');
                return;
            }
            localStorage.setItem(ONBOARDING_HINT_KEY, 'true');
            setTimeout(() => {
                speakIfAvailable('「第一次來嗎？點右上角的小番茄可以看使用教學喔～✨」', 0);
            }, 900);
        } catch (err) {
            // 忽略儲存限制
        }
    }

    // ------------------------------------------------------------------------
    // 2. Hover 情境對話提醒（重點：調整計時設定後提醒按「套用設定」）
    // ------------------------------------------------------------------------
    if (settingsPanel) {
        // 偵測使用者調整了 + / - 或修改了數字，標記為「尚未按套用設定」
        settingsPanel.querySelectorAll('.circle-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                hasPendingSettingChanges = true;
                speakIfAvailable('「調好時間後，記得按一下『套用設定』才會生效喔！」', 4500);
            });
        });

        settingsPanel.querySelectorAll('.setting-value').forEach((input) => {
            input.addEventListener('input', () => {
                hasPendingSettingChanges = true;
            });
        });

        // 滑鼠移入計時設定區時的提醒
        settingsPanel.addEventListener('mouseenter', () => {
            if (typeof isRunning !== 'undefined' && isRunning) return;
            if (hasPendingSettingChanges) {
                speakIfAvailable('「剛剛改過時間囉！別忘了按『套用設定』再開始～」', 5000);
            } else {
                speakIfAvailable('「在這裡調整專注與休息分鐘，改完要按『套用設定』喔！」', 12000);
            }
        });
    }

    if (applyBtn) {
        applyBtn.addEventListener('click', () => {
            hasPendingSettingChanges = false;
            speakIfAvailable('「設定套用完成！隨時可以按『開始』衝刺囉～💪」', 2500);
        });
    }

    // 滑鼠移到「開始」按鈕時，如果改過設定卻還沒按套用，優先提醒
    if (startBtn) {
        startBtn.addEventListener('mouseenter', () => {
            if (typeof isRunning !== 'undefined' && !isRunning && hasPendingSettingChanges) {
                speakIfAvailable('「等一下～你剛剛調了時間還沒按『套用設定』喔！」', 4000);
            }
        });
    }

    // 滑鼠移到角色身上的 Hover 提示（依目前狀態給不同反應）
    if (avatarBox) {
        avatarBox.addEventListener('mouseenter', () => {
            if (isCurrentlyResting() && !avatarBox.classList.contains('is-awake')) {
                speakIfAvailable('「呼嚕…正在休息中…（點兩下可以叫醒我喔 zzz）」', 9000);
            } else if (typeof isRunning !== 'undefined' && isRunning && isWorkMode) {
                speakIfAvailable('「我們正在專注衝刺中！加油加油～✨」', 12000);
            }
        });

        // --------------------------------------------------------------------
        // 3. 休息時「點擊兩下（dblclick）」喚醒桌寵
        // --------------------------------------------------------------------
        avatarBox.addEventListener('dblclick', (e) => {
            if (!isCurrentlyResting()) return;
            e.stopPropagation();

            const WAKE_LINES = [
                '「哇！醒來了！怎麼了嗎？( •̀ ω •́ )✧」',
                '「唔嗯～被你叫醒啦！精神滿滿！」',
                '「欸嘿，沒有睡過頭吧？隨時準備好繼續囉！」'
            ];

            avatarBox.classList.add('is-awake');
            avatarBox.classList.remove('is-blinking');

            if (motionLayer) {
                motionLayer.classList.remove('is-waking-up');
                void motionLayer.offsetWidth;
                motionLayer.classList.add('is-waking-up');
                if (wakeBounceTimer) clearTimeout(wakeBounceTimer);
                wakeBounceTimer = setTimeout(() => {
                    motionLayer.classList.remove('is-waking-up');
                }, 600);
            }

            const line = WAKE_LINES[Math.floor(Math.random() * WAKE_LINES.length)];
            speakIfAvailable(line, 1200);

            // 醒來維持 8 秒，之後若還在休息時間內會再慢慢繼續打盹
            if (wakeUpTimer) clearTimeout(wakeUpTimer);
            wakeUpTimer = setTimeout(() => {
                avatarBox.classList.remove('is-awake');
            }, 8000);
        });
    }

    // 當休息結束回到專注或重置時，清除醒來狀態標記
    window.addEventListener('tomodoro:timer', () => {
        if (!isCurrentlyResting() && avatarBox) {
            avatarBox.classList.remove('is-awake');
        }
    });

    checkAndShowOnboardingHint();
})();
/* ============================================================================
   【窄螢幕抽屜開關】確保按鈕點擊能滑出選單與模糊遮罩
   ============================================================================ */
   (function bindMobileDrawer() {
    const appContainer = document.querySelector('.app-container');
    const toggleBtn = document.getElementById('nav-toggle');
    const backdrop = document.getElementById('mobile-sidebar-backdrop');
    const navLinks = document.querySelectorAll('#sidebar .nav-item');

    if (!appContainer || !toggleBtn) return;

    const isMobile = () => window.innerWidth <= 900;

    function setDrawer(open) {
        if (!isMobile()) {
            appContainer.classList.remove('mobile-drawer-open');
            toggleBtn.setAttribute('aria-expanded', 'false');
            if (backdrop) backdrop.hidden = true;
            return;
        }
        const nextOpen = Boolean(open);
        appContainer.classList.toggle('mobile-drawer-open', nextOpen);
        toggleBtn.setAttribute('aria-expanded', String(nextOpen));
        if (backdrop) backdrop.hidden = !nextOpen;
    }

    toggleBtn.addEventListener('click', (event) => {
        if (!isMobile()) return;
        event.preventDefault();
        event.stopPropagation();
        setDrawer(!appContainer.classList.contains('mobile-drawer-open'));
    }, true);

    if (backdrop) {
        backdrop.addEventListener('click', () => setDrawer(false));
    }

    navLinks.forEach((link) => {
        link.addEventListener('click', () => {
            if (isMobile()) setDrawer(false);
        });
    });

    window.addEventListener('resize', () => {
        if (!isMobile()) setDrawer(false);
    });
})();
/* ============================================================================
   【中型＋窄螢幕 <= 1100px】抽屜開關與模糊遮罩同步
   ============================================================================ */
   (function syncDrawerUpTo1100() {
    const appContainer = document.querySelector('.app-container');
    const toggleBtn = document.getElementById('nav-toggle');
    const backdrop = document.getElementById('mobile-sidebar-backdrop');
    const navLinks = document.querySelectorAll('#sidebar .nav-item');

    if (!appContainer || !toggleBtn) return;

    const usesDrawer = () => window.innerWidth <= 1100;

    function setDrawerState(open) {
        if (!usesDrawer()) {
            appContainer.classList.remove('mobile-drawer-open');
            toggleBtn.setAttribute('aria-expanded', 'false');
            if (backdrop) backdrop.hidden = true;
            return;
        }
        const isOpen = Boolean(open);
        appContainer.classList.toggle('mobile-drawer-open', isOpen);
        toggleBtn.setAttribute('aria-expanded', String(isOpen));
        if (backdrop) backdrop.hidden = !isOpen;
    }

    toggleBtn.addEventListener('click', (e) => {
        if (!usesDrawer()) return;
        e.preventDefault();
        e.stopPropagation();
        setDrawerState(!appContainer.classList.contains('mobile-drawer-open'));
    }, true);

    if (backdrop) {
        backdrop.addEventListener('click', () => setDrawerState(false));
    }

    navLinks.forEach((link) => {
        link.addEventListener('click', () => {
            if (usesDrawer()) setDrawerState(false);
        });
    });

    window.addEventListener('resize', () => {
        if (!usesDrawer()) setDrawerState(false);
    });
})();
/* ============================================================================
   【角色說話嘴巴連動】跟隨對話框顯示狀態自動開合嘴巴
   ============================================================================ */
   (function initAvatarMouthSpeaking() {
    const avatarBox = document.querySelector('#page-timer .avatar-box');
    const speechBubble = document.getElementById('character-speech-bubble');

    if (!avatarBox) return;

    function setAvatarSpeaking(speaking) {
        avatarBox.classList.toggle('is-speaking', Boolean(speaking));
    }

    // 暴露給外部呼叫（例如自訂觸發說話時）
    window.setAvatarSpeaking = setAvatarSpeaking;

    if (!speechBubble) return;

    function syncWithBubble() {
        const isVisible =
            speechBubble.classList.contains('is-visible') &&
            !speechBubble.classList.contains('is-fading-out');
        setAvatarSpeaking(isVisible);
    }

    const observer = new MutationObserver(syncWithBubble);
    observer.observe(speechBubble, {
        attributes: true,
        attributeFilter: ['class']
    });

    syncWithBubble();
})();
/* ============================================================================
   【說話嘴巴動畫控制】依對話框語句節奏切換 open / closed 差分
   ============================================================================ */
   (function initMouthLipSync() {
    const mouthGroups = () => Array.from(document.querySelectorAll('.avatar-mouth-group'));
    const bubbleEl = document.getElementById('character-speech-bubble');
    const bubbleTextEl = document.getElementById('speech-bubble-text');
    const avatarBoxEl = document.querySelector('#page-timer .avatar-box');

    let currentMouthId = 'mouth_01';
    let talkTimer = null;
    let stopTalkTimer = null;
    let isOpenFrame = false;

    function applyMouthState(speaking) {
        mouthGroups().forEach((group) => {
            group.setAttribute('data-active-mouth', currentMouthId);
            group.setAttribute('data-mouth-speaking', speaking ? 'true' : 'false');
        });
    }

    function stopTalking() {
        clearInterval(talkTimer);
        clearTimeout(stopTalkTimer);
        talkTimer = null;
        stopTalkTimer = null;
        isOpenFrame = false;
        applyMouthState(false);
    }

    function startTalking(durationMs = 1800) {
        stopTalking();
        if (!durationMs || durationMs <= 0) return;

        isOpenFrame = true;
        applyMouthState(true);

        // 每段間隔微調，讓張嘴閉嘴聽起來像在說話而不是機械式閃爍
        let elapsed = 0;
        const step = () => {
            if (elapsed >= durationMs) {
                stopTalking();
                return;
            }
            isOpenFrame = !isOpenFrame;
            applyMouthState(isOpenFrame);
            const interval = isOpenFrame ? 155 : 135;
            elapsed += interval;
            stopTalkTimer = setTimeout(step, interval);
        };

        stopTalkTimer = setTimeout(step, 160);
    }

    // 對外提供切換嘴巴款式（mouth_01 ~ mouth_04）
    window.setAvatarMouthStyle = function setAvatarMouthStyle(mouthId) {
        const validIds = ['mouth_01', 'mouth_02', 'mouth_03', 'mouth_04'];
        if (!validIds.includes(mouthId)) return;
        currentMouthId = mouthId;
        applyMouthState(isOpenFrame);
    };

    // 對外提供手動觸發說話動畫（例如自訂語句或測試用）
    window.triggerAvatarMouthTalk = function triggerAvatarMouthTalk(text = '') {
        const cleanLen = String(text || '').replace(/[「」『』…\s]/g, '').length;
        const duration = Math.min(4200, Math.max(900, cleanLen * 130));
        startTalking(duration);
    };

    // 監聽對話框文字內容更新
    if (bubbleTextEl) {
        let lastText = bubbleTextEl.textContent.trim();
        const observer = new MutationObserver(() => {
            const nextText = bubbleTextEl.textContent.trim();
            if (nextText && nextText !== lastText) {
                lastText = nextText;
                window.triggerAvatarMouthTalk(nextText);
            }
        });
        observer.observe(bubbleTextEl, { childList: true, characterData: true, subtree: true });
    }

    // 對話框淡出或隱藏時立即閉嘴
    if (bubbleEl) {
        const bubbleObserver = new MutationObserver(() => {
            const visible = bubbleEl.classList.contains('is-visible') && !bubbleEl.classList.contains('is-fading-out');
            if (!visible) {
                stopTalking();
            } else if (!isOpenFrame && bubbleTextEl && bubbleTextEl.textContent.trim()) {
                window.triggerAvatarMouthTalk(bubbleTextEl.textContent.trim());
            }
        });
        bubbleObserver.observe(bubbleEl, { attributes: true, attributeFilter: ['class'] });
    }

    // 點擊角色互動時也跟著動一下嘴巴
    if (avatarBoxEl) {
        avatarBoxEl.addEventListener('click', () => {
            startTalking(900);
        });
    }

    applyMouthState(false);
})();
/* ============================================================================
   【換裝商店四款嘴巴連動】選取、預覽與購買後同步 setAvatarMouthStyle
   ============================================================================ */
   (function bindShopMouthSync() {
    const VALID_MOUTHS = ['mouth_01', 'mouth_02', 'mouth_03', 'mouth_04'];
    const STORAGE_KEY = 'tomodoro_active_mouth_v1';

    let pendingMouthId = null;

    function normalizeMouthId(raw) {
        if (!raw) return null;
        const text = String(raw).toLowerCase();
        const directMatch = text.match(/mouth_0?[1-4]/);
        if (directMatch) {
            const num = directMatch[0].slice(-1);
            return `mouth_0${num}`;
        }
        // 若商品文字或 ID 寫成 嘴巴1 / 嘴巴 2 / 第3款嘴巴 等中文編號
        const cnMatch = text.match(/嘴巴[^\d一二三四]?([1-4一二三四])/);
        if (cnMatch) {
            const map = { '1': 'mouth_01', '一': 'mouth_01', '2': 'mouth_02', '二': 'mouth_02', '3': 'mouth_03', '三': 'mouth_03', '4': 'mouth_04', '四': 'mouth_04' };
            return map[cnMatch[1]] || null;
        }
        return null;
    }

    function extractMouthFromElement(el) {
        if (!el) return null;
        const attrCandidates = [
            el.dataset?.mouth,
            el.dataset?.mouthId,
            el.dataset?.itemId,
            el.dataset?.id,
            el.getAttribute('data-mouth'),
            el.getAttribute('data-item-id'),
            el.getAttribute('data-id')
        ];
        for (const val of attrCandidates) {
            const found = normalizeMouthId(val);
            if (found) return found;
        }

        const img = el.querySelector('img[src*="mouth_"]');
        if (img) {
            const found = normalizeMouthId(img.getAttribute('src'));
            if (found) return found;
        }

        const labelText = el.textContent || '';
        if (labelText.includes('嘴')) {
            return normalizeMouthId(labelText);
        }
        return null;
    }

    function applyAndSaveMouth(mouthId) {
        if (!VALID_MOUTHS.includes(mouthId)) return;
        try {
            localStorage.setItem(STORAGE_KEY, mouthId);
        } catch (_) {}

        if (typeof window.setAvatarMouthStyle === 'function') {
            window.setAvatarMouthStyle(mouthId);
        }
        if (typeof window.triggerAvatarMouthTalk === 'function') {
            window.triggerAvatarMouthTalk('啊！');
        }
    }

    // 1. 頁面載入時還原上次選擇的嘴巴款式
    try {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved && VALID_MOUTHS.includes(saved) && typeof window.setAvatarMouthStyle === 'function') {
            window.setAvatarMouthStyle(saved);
        }
    } catch (_) {}

    // 2. 點擊商店項目：若為已解鎖直接套用；若為未解鎖先暫存，等確認購買後套用
    document.addEventListener('click', (event) => {
        const shopItem = event.target.closest('#shop-grid-container .shop-item, .shop-item');
        if (!shopItem) return;

        const mouthId = extractMouthFromElement(shopItem);
        if (!mouthId) return;

        const isLocked =
            shopItem.classList.contains('shop-item-locked') ||
            shopItem.dataset.locked === 'true' ||
            Boolean(shopItem.querySelector('.shop-item-lock-overlay'));

        if (isLocked) {
            pendingMouthId = mouthId;
        } else {
            pendingMouthId = null;
            applyAndSaveMouth(mouthId);
        }
    }, true);

    // 3. 在購買確認彈窗中按下「是」時，套用剛剛暫存的嘴巴款式
    const yesBtn = document.getElementById('shop-purchase-yes');
    if (yesBtn) {
        yesBtn.addEventListener('click', () => {
            if (!pendingMouthId) {
                const msgText = document.getElementById('shop-purchase-message')?.textContent || '';
                pendingMouthId = normalizeMouthId(msgText);
            }
            if (pendingMouthId) {
                const targetMouth = pendingMouthId;
                pendingMouthId = null;
                // 略微延遲讓原商店扣幣／解鎖狀態先更新完成
                setTimeout(() => applyAndSaveMouth(targetMouth), 30);
            }
        }, true);
    }

    const noBtn = document.getElementById('shop-purchase-no');
    if (noBtn) {
        noBtn.addEventListener('click', () => {
            pendingMouthId = null;
        }, true);
    }
})();
/* ============================================================================
   【互動表情控制】連續摸太多次困擾 + 星星眼大笑特效
   ============================================================================ */
  /* ============================================================================
   【互動表情控制】防連點反白 + 單次點擊只出一個特效 + overpat 隱藏 pat_eyes
   ============================================================================ */
(function initPatAndApplyExpressions() {
    const avatarBox = document.querySelector('#page-timer .avatar-box');
    const bubbleText = document.getElementById('speech-bubble-text');
    const applyBtn = document.querySelector('#page-timer .btn-apply');
    if (!avatarBox) return;

    const PAT_WINDOW_MS = 2600;
    const OVERPAT_THRESHOLD = 4;
    const OVERPAT_DURATION_MS = 2400;
    const STAR_LAUGH_DURATION_MS = 1350;
    const PAT_EFFECT_DURATION_MS = 1150;

    let recentPatTimestamps = [];
    let overpatTimer = null;
    let starLaughTimer = null;
    let patEffectTimer = null;

    function clearAllExclusiveEffects() {
        clearTimeout(patEffectTimer);
        clearTimeout(starLaughTimer);
        clearTimeout(overpatTimer);
        patEffectTimer = null;
        starLaughTimer = null;
        overpatTimer = null;

        avatarBox.classList.remove(
            'show-heart',
            'show-star',
            'is-star-laugh',
            'is-overpatted'
        );
    }

    // 供「完成設定」呼叫：顯示星星眼 + 星星
    window.triggerStarLaugh = function triggerStarLaugh(customMsg) {
        clearAllExclusiveEffects();
        avatarBox.classList.add('is-star-laugh');
        if (customMsg && bubbleText) {
            bubbleText.textContent = customMsg;
        }
        starLaughTimer = setTimeout(() => {
            avatarBox.classList.remove('is-star-laugh');
            starLaughTimer = null;
        }, STAR_LAUGH_DURATION_MS);
    };

    // 摸太多次困擾（隱藏 pat_eyes，顯示 overpat_eyes + overpat_mouth + overpat_effect）
    window.triggerOverpat = function triggerOverpat(customMsg) {
        clearAllExclusiveEffects();
        avatarBox.classList.add('is-overpatted');

        document.querySelectorAll('.avatar-mouth-group').forEach((g) => {
            g.setAttribute('data-mouth-speaking', 'false');
        });
        if (customMsg && bubbleText) {
            bubbleText.textContent = customMsg;
        }
        overpatTimer = setTimeout(() => {
            avatarBox.classList.remove('is-overpatted');
            overpatTimer = null;
        }, OVERPAT_DURATION_MS);
    };

    avatarBox.addEventListener('dblclick', (e) => {
        e.preventDefault();
        if (window.getSelection) {
            window.getSelection().removeAllRanges();
        }
    });

    avatarBox.addEventListener('mousedown', (e) => {
        if (e.detail > 1) e.preventDefault();
    });

    // 點擊角色：先清掉舊特效，再依條件只觸發「一個」特效
    avatarBox.addEventListener('click', () => {
        const now = Date.now();
        recentPatTimestamps = recentPatTimestamps.filter((ts) => now - ts <= PAT_WINDOW_MS);
        recentPatTimestamps.push(now);

        if (recentPatTimestamps.length >= OVERPAT_THRESHOLD) {
            recentPatTimestamps = [];
            window.triggerOverpat('「哎呀～摸太多次啦！頭暈暈的＞＜」');
            return;
        }

        clearAllExclusiveEffects();

        const singleEffectClass = Math.random() < 0.5 ? 'show-star' : 'show-heart';
        avatarBox.classList.add(singleEffectClass);

        patEffectTimer = setTimeout(() => {
            avatarBox.classList.remove('show-star', 'show-heart');
            patEffectTimer = null;
        }, PAT_EFFECT_DURATION_MS);
    });

    if (applyBtn) {
        applyBtn.addEventListener('click', () => {
            window.triggerStarLaugh('「設定完成！準備開始專注囉 ★」');
        });
    }
})();

// ==========================================
// 12. 多人連線：把角色穿搭分享給讀書室的朋友（rooms.js 使用）
// ==========================================
function notifyAvatarChanged() {
    window.dispatchEvent(new CustomEvent('tomodoro:avatar'));
}

// 我的角色設定：穿哪些部位＋每個部位的顏色
window.getAvatarConfig = function() {
    const mouthGroup = document.querySelector('#avatar-svg-container .avatar-mouth-group');
    return {
        items: { ...selectedShopItems },
        colors: { ...shopColors },
        mouth: mouthGroup ? mouthGroup.dataset.activeMouth || null : null
    };
};

// 依照朋友的設定，畫出一個小角色（複製自己角色的圖層結構，再換成朋友的部位和顏色）
function equipBuddyItem(container, item, color) {
    const layerNames = avatarLayerNames[item.category];
    let maskLayer = null;
    let lineLayer = null;

    if (item.category === 'ahoge') {
        const masks = [...container.querySelectorAll('img.avatar-mask[alt^="ahoge"]')];
        const lines = [...container.querySelectorAll('img.avatar-line[alt^="ahoge"]')];
        masks.forEach((layer, index) => { layer.style.display = (!item.none && index === 0) ? '' : 'none'; });
        lines.forEach((layer, index) => { layer.style.display = (!item.none && index === 0) ? '' : 'none'; });
        maskLayer = masks[0];
        lineLayer = lines[0];
    } else if (layerNames) {
        if (layerNames.mask) maskLayer = container.querySelector(`img.avatar-mask[alt="${layerNames.mask}"]`);
        if (layerNames.line) lineLayer = container.querySelector(`img.avatar-line[alt="${layerNames.line}"]`);
    }

    let tint = container.querySelector(`.buddy-mask-tint[data-category="${item.category}"]`);
    if (item.none) {
        if (maskLayer) maskLayer.style.display = 'none';
        if (lineLayer) lineLayer.style.display = 'none';
        if (tint) tint.style.display = 'none';
        return;
    }
    if (!lineLayer) return;

    if (maskLayer) {
        maskLayer.style.display = '';
        maskLayer.src = item.mask;
        maskLayer.style.visibility = 'hidden';
    }
    if (!tint) {
        tint = document.createElement('div');
        tint.className = 'buddy-mask-tint';
        tint.dataset.category = item.category;
        container.appendChild(tint);
    }
    tint.style.display = '';
    const maskImage = `url("${item.mask}")`;
    tint.style.maskImage = maskImage;
    tint.style.setProperty('-webkit-mask-image', maskImage);
    tint.style.backgroundColor = /^#[0-9a-f]{6}$/i.test(color || '') ? color : defaultShopColor;
    tint.style.zIndex = maskLayer ? maskLayer.style.zIndex : String(Math.max(0, Number(lineLayer.style.zIndex) - 1));

    lineLayer.src = item.line;
    lineLayer.style.filter = item.category === 'ahoge' && item.mask === item.line
        ? 'drop-shadow(1px 0 #8E4849) drop-shadow(-1px 0 #8E4849) drop-shadow(0 1px #8E4849) drop-shadow(0 -1px #8E4849)'
        : '';
    lineLayer.style.display = '';
    lineLayer.classList.toggle('avatar-layer-line-original', item.mask === item.line);
}

window.renderBuddyAvatar = function(host, config = {}) {
    const template = document.querySelector('#avatar-svg-container .avatar-layered-container');
    if (!host || !template) return;
    const clone = template.cloneNode(true);
    clone.className = 'buddy-layered-container';
    clone.removeAttribute('style');
    clone.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    clone.querySelectorAll('.avatar-mask-tint').forEach(el => el.remove());
    clone.querySelectorAll('img').forEach(img => { img.alt = img.alt || ''; img.setAttribute('aria-hidden', 'true'); });

    const items = { ...DEFAULT_SHOP_SELECTION, ...(config.items || {}) };
    const colors = config.colors || {};
    Object.entries(items).forEach(([category, itemId]) => {
        const item = shopItemsData.find(entry => entry.id === itemId && entry.category === category)
            || shopItemsData.find(entry => entry.id === DEFAULT_SHOP_SELECTION[category]);
        if (item) equipBuddyItem(clone, item, colors[category]);
    });

    const mouthGroup = clone.querySelector('.avatar-mouth-group');
    if (mouthGroup) {
        const fromItem = /^mouth_(\d)$/.exec(items.mouth || '');
        // 改名，主角色說話時才不會連夥伴的嘴巴一起動
        mouthGroup.className = 'buddy-mouth-group';
        mouthGroup.removeAttribute('data-mouth-speaking');
        mouthGroup.dataset.activeMouth = config.mouth || (fromItem ? `mouth_0${fromItem[1]}` : 'mouth_01');
    }
    host.replaceChildren(clone);
    window.setBuddyMouth(host, false);
};

// 夥伴的嘴巴：閉嘴／張嘴
window.setBuddyMouth = function(host, open) {
    const group = host && host.querySelector('.buddy-mouth-group');
    if (!group) return;
    const mouth = group.dataset.activeMouth || 'mouth_01';
    const state = open ? 'open' : 'closed';
    group.querySelectorAll('.avatar-mouth-img').forEach(img => {
        img.classList.toggle('is-current', img.dataset.mouth === mouth && img.dataset.state === state);
    });
};
// ===== 網站封鎖插件介紹視窗 =====
// ===== 網站封鎖插件介紹視窗 =====
document.addEventListener('DOMContentLoaded', () => {
    const extensionBtn = document.getElementById('extension-nav-btn');
    const extensionModal = document.getElementById('extension-modal');
    const extensionCloseBtn = document.getElementById('extension-close-btn');
    const extensionContent = document.querySelector('.extension-modal-content');

    // 手機／平板裝置無法使用桌機擴充套件，直接隱藏入口按鈕
    const isMobileDevice = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
    if (isMobileDevice) {
        if (extensionBtn) {
            extensionBtn.style.display = 'none';
            extensionBtn.hidden = true;
        }
        if (extensionModal) {
            extensionModal.hidden = true;
            extensionModal.style.display = 'none';
        }
        return;
    }

    // 確認必要元素都存在
    if (!extensionBtn || !extensionModal || !extensionCloseBtn) {
        return;
    }

    // 開啟視窗
    extensionBtn.addEventListener('click', () => {
        extensionModal.classList.add('active');
        extensionModal.setAttribute('aria-hidden', 'false');
    });

    // 關閉視窗
    function closeExtensionModal() {
        extensionModal.classList.remove('active');
        extensionModal.setAttribute('aria-hidden', 'true');
    }

    extensionCloseBtn.addEventListener('click', closeExtensionModal);

    // 點擊視窗外部關閉
    extensionModal.addEventListener('click', (event) => {
        if (event.target === extensionModal) {
            closeExtensionModal();
        }
    });

    // 點擊視窗內容不關閉
    if (extensionContent) {
        extensionContent.addEventListener('click', (event) => {
            event.stopPropagation();
        });
    }

    // 按 ESC 關閉
    document.addEventListener('keydown', (event) => {
        if (
            event.key === 'Escape' &&
            extensionModal.classList.contains('active')
        ) {
            closeExtensionModal();
        }
    });
});