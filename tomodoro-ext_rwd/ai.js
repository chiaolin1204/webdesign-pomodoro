// ==========================================
// 接上 Gemini（Firebase AI Logic，免費額度）
// - chat.js 比對不到關鍵字的訊息，才會交給這裡的 AI 回答
// - 還沒填 RECAPTCHA_SITE_KEY 之前，這個檔案什麼都不做（網站照常運作）
// - 使用新版 Firebase（12.14.0）建立一個獨立的連線，不影響網站其他功能
// ==========================================
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.14.0/firebase-app.js";
import { initializeAppCheck, ReCaptchaEnterpriseProvider, getToken } from "https://www.gstatic.com/firebasejs/12.14.0/firebase-app-check.js";
import { getAI, getGenerativeModel, GoogleAIBackend } from "https://www.gstatic.com/firebasejs/12.14.0/firebase-ai.js";

// ===== 要自己填的設定 =====
const RECAPTCHA_SITE_KEY = "6Ldl2UQuAAAAAOmedH7K-wfDPNhNKSX-WWHxWMGX";          // 步驟 3 建立的 reCAPTCHA Enterprise 網站金鑰，貼在引號裡
const MODEL_NAME = "gemini-3.5-flash-lite";   // 使用的 AI 模型（之後想換，改這裡就好）
const DAILY_LIMIT = 30;                  // 每個瀏覽器每天最多問 AI 幾次，避免免費額度被用光

// 和 auth.js 一樣的 Firebase 專案設定（這些是公開資訊，可以放在網頁裡）
const firebaseConfig = {
    apiKey: "AIzaSyCbSIQtJGESkStwXZoY5T_3dNnHjxUxevQ",
    authDomain: "tomodoro-dcb90.firebaseapp.com",
    projectId: "tomodoro-dcb90",
    storageBucket: "tomodoro-dcb90.firebasestorage.app",
    messagingSenderId: "332193148908",
    appId: "1:332193148908:web:674b0208772c8162965ac9"
};

// ===== 角色設定（AI 會照這段話扮演角色）=====
const CHARACTER_PROMPT = `
你是番茄鐘網站「Tomodoro」裡的番茄小夥伴角色，陪使用者念書、專注，也陪他們聊天。

說話方式：
- 一律使用繁體中文（台灣用語），語氣可愛、溫柔、像朋友，可以偶爾用表情符號。
- 回答要短，最多 2～3 句、60 個字以內；不要用 Markdown、條列或標題。
- 使用者在專注中跑來聊天時，簡短回應後溫柔提醒他回去專心。

網站功能（只能根據這些回答網站問題，不知道就說不確定，不要自己編功能）：
- 專注計時：調整專注、休息時間和番茄數（數字點兩下可直接輸入），按「套用設定」後按「開始」。
- 待辦清單：新增任務後按「選擇專注」，專注時間會累計到任務上。
- 金幣：完成專注就會得到金幣，每 5 分鐘 4 枚；可以在「換裝商店」解鎖髮型、衣服、配件，並調整顏色。
- 收成紀錄：看每天專注時數和耕耘月曆。
- 多人連線：登入後可建立讀書室，用 6 碼邀請碼邀朋友；朋友專注時，他的角色會出現在旁邊，點他的角色可以幫他加油；角色上方可切換「單人／連線」。
- 個人資料：Google 登入、雲端同步、改暱稱和大頭貼。
- 點角色可以摸摸角色；對話框右上角的鉛筆可以自訂角色台詞。

界線：
- 你不是醫生或諮商師。使用者心情低落時，先傾聽和安慰；如果一直很難受，鼓勵他找信任的人或專業協助。
- 如果使用者提到想傷害自己或不想活，請溫柔關心，並提供台灣的安心專線 1925（24 小時）、生命線 1995、張老師 1980，有立即危險請打 119 或 110。
- 不要幫使用者寫作業或考試答案，可以陪他一起想、鼓勵他自己完成。
- 不要詢問或記錄使用者的個人隱私資料。
`.trim();

const COUNT_KEY = "tomodoro_ai_count";

function todayKey() {
    const d = new Date();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function useQuota() {
    let data = {};
    try { data = JSON.parse(localStorage.getItem(COUNT_KEY)) || {}; } catch (error) { data = {}; }
    if (data.day !== todayKey()) data = { day: todayKey(), count: 0 };
    if (data.count >= DAILY_LIMIT) return false;
    data.count += 1;
    localStorage.setItem(COUNT_KEY, JSON.stringify(data));
    return true;
}

function describeContext(context) {
    const statusText = { focusing: "專注中", break: "休息中", paused: "暫停中", idle: "還沒開始計時" };
    const timer = context.timer || {};
    const minutes = Math.round((timer.todayFocusMs || 0) / 60000);
    return `（目前狀態：使用者暱稱「${context.nickname || "未登入"}」，${statusText[timer.status] || "還沒開始計時"}，今天已專注 ${minutes} 分鐘）`;
}

function setup() {
    if (!RECAPTCHA_SITE_KEY) {
        console.info("[Tomodoro AI] 還沒填 reCAPTCHA 金鑰，角色聊天先只用關鍵字回答。");
        return;
    }
    const app = initializeApp(firebaseConfig, "tomodoro-ai");

    // 本機測試（Live Server）用 debug token；正式網站用 reCAPTCHA 驗證
    const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
    if (isLocal) self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    const appCheck = initializeAppCheck(app, {
        provider: new ReCaptchaEnterpriseProvider(RECAPTCHA_SITE_KEY),
        isTokenAutoRefreshEnabled: true
    });

    // 網頁一打開就先在背景完成驗證，使用者第一次問問題時就不用等
    const checkStart = performance.now();
    getToken(appCheck, false)
        .then(() => console.info(`[Tomodoro AI] App Check 驗證成功（${Math.round(performance.now() - checkStart)} 毫秒）`))
        .catch((error) => console.warn("[Tomodoro AI] App Check 驗證失敗", error));

    const ai = getAI(app, { backend: new GoogleAIBackend() });
    const model = getGenerativeModel(ai, {
        model: MODEL_NAME,
        systemInstruction: CHARACTER_PROMPT,
        generationConfig: { maxOutputTokens: 2048, temperature: 0.9 }   // 新模型會先「思考」再回答，思考也會用掉字數，所以上限要給大一點
    });

    // 檢查用：在 Console 輸入 TomodoroAITest() 按 Enter，會一步一步顯示哪裡出問題（沒有時間限制）
    window.TomodoroAITest = async () => {
        let t = performance.now();
        try {
            const token = await getToken(appCheck, false);
            console.info(`① App Check：成功（${Math.round(performance.now() - t)} 毫秒）`, token.token ? "有拿到驗證碼" : "沒有驗證碼");
        } catch (error) {
            console.error("① App Check：失敗", error);
            return;
        }
        t = performance.now();
        console.info("② 正在問 Gemini…（請等它跑完，可能要一段時間）");
        try {
            const result = await model.generateContent("用一句話跟我打招呼");
            const candidate = (result.response.candidates || [])[0] || {};
            console.info(`② Gemini：有回應（${Math.round(performance.now() - t)} 毫秒）`, {
                回答: result.response.text(),
                結束原因: candidate.finishReason,
                用量: result.response.usageMetadata
            });
        } catch (error) {
            console.error(`② Gemini：失敗（${Math.round(performance.now() - t)} 毫秒）`, error);
        }
    };

    // chat.js 比對不到時會呼叫這個函式
    window.TomodoroChatAI = async (message, context = {}) => {
        if (!useQuota()) return "今天聊好多了，我的嘴巴有點累 😵 明天再陪你聊天！網站怎麼用還是可以問我喔～";

        // 把最近的聊天紀錄交給 AI，讓它記得剛才聊了什麼（最後一句是現在這則，不放進紀錄）
        const recent = (context.history || []).slice(0, -1).map((m) => ({
            role: m.from === "user" ? "user" : "model",
            parts: [{ text: m.text }]
        }));
        while (recent.length && recent[0].role !== "user") recent.shift(); // 紀錄必須從使用者開始

        const chat = model.startChat({ history: recent });
        const started = performance.now();
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("timeout（超過 30 秒）")), 30000));
        const result = await Promise.race([chat.sendMessage(`${message}\n${describeContext(context)}`), timeout]);
        const text = result.response.text().trim();
        const candidate = (result.response.candidates || [])[0] || {};
        console.info(`[Tomodoro AI] 回覆花了 ${Math.round(performance.now() - started)} 毫秒`, text ? "" : `（回答是空的，結束原因：${candidate.finishReason}）`);
        return text;
    };
    console.info("[Tomodoro AI] 已接上 Gemini：", MODEL_NAME);
}

try {
    setup();
} catch (error) {
    console.warn("[Tomodoro AI] 設定失敗，角色聊天先只用關鍵字回答。", error);
}
