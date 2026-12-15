// ==========================================
// 和角色聊天：使用教學問答＋陪伴
// - 先用「關鍵字比對」回答（免費、穩定、內容完全由我們控制）
// - 比對不到時，如果之後接上 AI（window.TomodoroChatAI），就交給 AI 回答
// - 回覆會同時出現在聊天框和角色的對話框（嘴巴會跟著動）
// ==========================================
(function initCharacterChat() {
    const HISTORY_KEY = "tomodoro_chat_history";
    const MAX_HISTORY = 40;

    const openBtn = document.getElementById("chat-open-btn");
    const panel = document.getElementById("chat-panel");
    const closeBtn = document.getElementById("chat-close-btn");
    const list = document.getElementById("chat-messages");
    const form = document.getElementById("chat-form");
    const input = document.getElementById("chat-input");
    const chips = document.getElementById("chat-chips");
    if (!openBtn || !panel || !list || !form || !input) return;

    // ---------- 小工具 ----------
    const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

    function userName() {
        const profile = window.tomodoroProfile || {};
        return profile.nickname || "";
    }

    function timerState() {
        return window.getTimerState ? window.getTimerState() : { status: "idle", todayFocusMs: 0 };
    }

    function formatMinutes(ms) {
        const minutes = Math.round((ms || 0) / 60000);
        if (minutes < 60) return `${minutes} 分鐘`;
        const h = Math.floor(minutes / 60);
        const m = minutes % 60;
        return m ? `${h} 小時 ${m} 分鐘` : `${h} 小時`;
    }

    function normalize(text) {
        return String(text || "")
            .toLowerCase()
            .replace(/臺/g, "台")
            .replace(/[\s,，.。!！?？~～、:：;；"'「」『』()（）…]/g, "");
    }

    // ---------- 回答資料庫 ----------
    // keys：出現這些詞就算符合（越長的詞越準，分數越高）
    // reply：文字（陣列會隨機挑一句），或回傳 {text, go, goLabel, mood} 的函式
    // go：附一個「帶我去」按鈕，直接切到那一頁
    const INTENTS = [
        // ===== 網站使用教學 =====
        {
            id: "pomodoro",
            keys: ["什麼是番茄", "番茄工作法", "番茄鐘是什麼", "番茄是什麼", "pomodoro"],
            reply: "番茄工作法是把念書拆成「專注衝刺」和「短暫休息」的循環，常見是 25 分鐘專注＋5 分鐘休息。這樣大腦比較不容易累，也比較不會拖延喔 🍅"
        },
        {
            id: "start",
            keys: ["怎麼開始", "開始專注", "怎麼用", "怎麼使用", "如何使用", "計時", "倒數", "開始"],
            reply: "在「專注計時」頁先調整專注、休息時間和番茄數，按「套用設定」，再按「開始」就會開始倒數囉！專注結束會自動切換到休息 ⏱️",
            go: "page-timer", goLabel: "回到專注計時"
        },
        {
            id: "settings",
            keys: ["設定", "改時間", "幾分鐘", "休息時間", "專注時間", "番茄數", "套用", "調整時間", "輸入數字"],
            reply: "計時設定在倒數下面：用「－／＋」調整，或在數字上點兩下直接輸入（手機也是點兩下）。改完記得按「套用設定」！休息時間也可以設成 0 喔。"
        },
        {
            id: "pause",
            keys: ["暫停", "重置", "跳過", "停止", "停下來", "重來"],
            reply: "倒數中按「暫停」可以先停下來，再按一次就繼續。「跳過／重置」可以跳到下一段，或把這顆番茄重新開始。"
        },
        {
            id: "tasks",
            keys: ["待辦", "任務", "清單", "todo", "要做的事", "選擇專注"],
            reply: "到左邊的「待辦清單」新增要做的事，再按「選擇專注」。之後每完成一顆番茄，專注時間就會自動算到這個任務上 📒",
            go: "page-todo", goLabel: "打開待辦清單"
        },
        {
            id: "coins",
            keys: ["金幣", "賺錢", "怎麼賺", "錢不夠", "沒有錢", "coin"],
            reply: "每完成一段專注就會拿到金幣，專注越久拿越多（每 5 分鐘 4 枚，25 分鐘就是 20 枚）！金幣可以到「換裝商店」幫我換新造型 💰",
            go: "page-shop", goLabel: "打開換裝商店"
        },
        {
            id: "shop",
            keys: ["換裝", "衣服", "髮型", "頭髮", "商店", "顏色", "造型", "配件", "換顏色", "穿搭", "嘴巴", "眼睛"],
            reply: "到「換裝商店」可以用金幣解鎖髮型、衣服和配件，還能自由調整每個部位的顏色！快幫我打扮一下嘛 ✨",
            go: "page-shop", goLabel: "打開換裝商店"
        },
        {
            id: "today",
            keys: ["今天讀", "讀了多久", "今天專注", "專注多久", "今天念", "念了多久", "今天的成果", "今天幾分鐘"],
            reply: () => {
                const ms = timerState().todayFocusMs || 0;
                if (ms < 60000) return { text: "今天還沒有專注紀錄喔～要不要現在一起開始第一顆番茄？🍅", go: "page-timer", goLabel: "去開始專注" };
                return { text: `你今天已經專注 ${formatMinutes(ms)} 了！好厲害，我都看在眼裡喔 🌟`, mood: "star" };
            }
        },
        {
            id: "stats",
            keys: ["紀錄", "收成", "月曆", "統計", "時數", "歷史", "成就", "熱力圖"],
            reply: "到「收成紀錄」可以看每天累積的專注時數，還有耕耘月曆，顏色越深代表那天越努力 📅",
            go: "page-achievements", goLabel: "打開收成紀錄"
        },
        {
            id: "rooms",
            keys: ["讀書室", "朋友", "一起讀", "一起念", "多人", "邀請碼", "加入", "建立", "同學", "好友"],
            reply: "先登入，再到「多人連線」建立讀書室，把 6 碼邀請碼傳給朋友，朋友在「加入讀書室」輸入就可以了！之後就能看到彼此的專注狀態 👥",
            go: "page-rooms", goLabel: "打開多人連線"
        },
        {
            id: "partner",
            keys: ["夥伴", "互動夥伴", "單人", "連線模式", "切換模式", "朋友的角色", "對方的角色", "旁邊的角色"],
            reply: "讀書室裡有朋友在專注時，他的角色會出現在我旁邊陪我們一起努力！在讀書室的成員卡片按「選為互動夥伴」可以指定是誰；不想被打擾就按角色上方的「單人」。"
        },
        {
            id: "cheerHow",
            keys: ["幫朋友加油", "怎麼加油", "幫他加油", "送加油"],
            reply: "連線模式下，點一下旁邊朋友的角色，就能幫他加油！他那邊的角色會變成星星眼喔 🌟（同一個人 30 秒可以加油一次）"
        },
        {
            id: "login",
            keys: ["登入", "帳號", "google", "同步", "雲端", "換手機", "換電腦", "資料不見", "登出"],
            reply: "到「個人資料」用 Google 登入後，進度會自動存到雲端。換電腦或手機只要登入同一個帳號，金幣和紀錄就會跟著你 ☁️",
            go: "page-profile", goLabel: "打開個人資料"
        },
        {
            id: "profile",
            keys: ["暱稱", "改名", "名字", "頭貼", "大頭貼", "頭像", "個人資料"],
            reply: "到「個人資料」可以改暱稱和大頭貼，讀書室的朋友看到的就是這個名字喔！",
            go: "page-profile", goLabel: "打開個人資料"
        },
        {
            id: "speech",
            keys: ["對話框", "台詞", "語句", "自訂", "關掉對話", "不要講話", "太吵", "說話"],
            reply: "點我對話框右上角的鉛筆，就能自己寫我要說的話，也可以把對話框關掉。想再打開時，按旁邊出現的小對話圖示就好 💬"
        },
        {
            id: "pat",
            keys: ["摸摸", "摸頭", "點角色", "點你", "互動"],
            reply: "直接點我就是摸摸我！不過摸太多次我會害羞喔…(*/ω＼*)",
            mood: "pat"
        },
        {
            id: "sound",
            keys: ["鈴聲", "聲音", "音效", "鬧鐘", "提醒聲", "靜音"],
            reply: "右下角的「鈴聲」按鈕可以開關時間到的提醒聲 🔔"
        },
        {
            id: "app",
            keys: ["手機", "app", "下載", "主畫面"],
            reply: "Tomodoro 是網頁，手機直接用瀏覽器打開就能用！如果是在 IG 或 LINE 裡打開，建議改用 Safari 或 Chrome，登入才會正常喔 📱"
        },
        {
            id: "who",
            keys: ["你是誰", "你叫什麼", "你是什麼", "自我介紹", "你會什麼", "你能做什麼"],
            reply: "我是陪你專注的番茄小夥伴！可以回答網站怎麼用，也可以陪你聊聊心情。累了、煩了都可以跟我說喔 🍅"
        },

        // ===== 陪伴 =====
        {
            id: "greet",
            keys: ["你好", "嗨", "哈囉", "hello", "hi", "早安", "午安", "安安", "在嗎"],
            reply: () => {
                const h = new Date().getHours();
                const name = userName();
                const hi = h < 11 ? "早安" : h < 18 ? "午安" : "晚上好";
                return { text: `${hi}${name ? "，" + name : ""}！今天也一起加油吧 ✨`, mood: "nod" };
            }
        },
        {
            id: "tired",
            keys: ["好累", "累了", "很累", "疲憊", "沒力", "好疲倦", "累死"],
            reply: [
                "辛苦了…先喝口水、伸個懶腰吧。休息也是努力的一部分喔 🍵",
                "累的話就把專注時間調短一點，15 分鐘也很棒！慢慢來就好～",
                "你已經很努力了。要不要先休息 5 分鐘，等等我陪你再一起衝？"
            ]
        },
        {
            id: "sleepy",
            keys: ["想睡", "好睏", "睏", "睡著", "愛睏"],
            reply: [
                "想睡的話，起來走一走、洗把臉會比較清醒喔 💧",
                "如果真的很睏，小睡 15～20 分鐘再回來，效率會比硬撐好！"
            ]
        },
        {
            id: "sad",
            keys: ["難過", "傷心", "想哭", "心情不好", "低落", "不開心", "好煩", "崩潰", "憂鬱"],
            reply: [
                "抱抱你…發生什麼事了嗎？想說的話我都在這裡聽 🫂",
                "心情不好的時候，不用勉強自己。先深呼吸三次，我陪著你。",
                "你願意說出來就很勇敢了。如果一直很難受，也可以找信任的朋友、家人聊聊喔。"
            ],
            mood: "soft"
        },
        {
            id: "stress",
            keys: ["壓力", "焦慮", "緊張", "考試", "期末", "期中", "報告", "來不及", "deadline", "趕不完"],
            reply: [
                "事情很多的時候，先挑一件最小的開始就好。把它寫進待辦清單，我們一顆番茄一顆番茄解決！",
                "會緊張代表你很在乎。先專注 25 分鐘就好，不用一次想完全部 💪",
                "來得及的！把大目標拆小，一次只顧眼前這一顆番茄。"
            ]
        },
        {
            id: "procrastinate",
            keys: ["不想讀", "不想念", "不想寫", "拖延", "讀不下", "專心不了", "分心", "滑手機", "不想動", "好懶", "沒動力"],
            reply: [
                "那我們先約定「只做 5 分鐘」就好！開始了通常就停不下來了 😆",
                "把手機放遠一點，按下開始，我在旁邊盯著你喔 👀",
                "不想讀很正常！先從最簡單的一小段開始，做完我幫你放煙火 🎉"
            ],
            go: "page-timer", goLabel: "現在就開始"
        },
        {
            id: "lonely",
            keys: ["孤單", "寂寞", "一個人", "沒人陪"],
            reply: [
                "你不是一個人，我一直都在這裡陪你 🍅",
                "要不要找朋友開一間讀書室？大家一起專注就不孤單了！"
            ],
            go: "page-rooms", goLabel: "打開多人連線"
        },
        {
            id: "bored",
            keys: ["無聊", "好無聊"],
            reply: [
                "無聊的話…要不要幫我換個新造型？😳",
                "來挑戰一顆番茄吧！完成還有金幣可以拿喔～"
            ]
        },
        {
            id: "done",
            keys: ["讀完", "完成了", "做完", "考完", "寫完", "做到了", "好開心", "成功"],
            reply: [
                "太棒了！！你真的做到了 🎉",
                "好厲害！今天的你閃閃發光 ✨",
                "辛苦了～記得好好獎勵自己一下！"
            ],
            mood: "star"
        },
        {
            id: "encourage",
            keys: ["加油", "鼓勵我", "給我力量", "打氣"],
            reply: [
                "加油加油！你一定可以的 💪",
                "我相信你！一顆番茄一顆番茄來，我陪你～",
                "你比自己想的還要厲害喔！衝吧 🔥"
            ],
            mood: "nod"
        },
        {
            id: "thanks",
            keys: ["謝謝", "感謝", "3q", "thank", "多謝"],
            reply: ["不客氣～能幫上忙我好開心！", "嘿嘿，隨時都可以找我喔 🍅"],
            mood: "star"
        },
        {
            id: "praise",
            keys: ["可愛", "好棒", "喜歡你", "愛你", "好萌", "你好棒"],
            reply: ["欸嘿嘿…被稱讚了 (〃▽〃)", "你這樣說我會害羞啦～"],
            mood: "pat"
        },
        {
            id: "hungry",
            keys: ["好餓", "肚子餓", "吃什麼", "想吃", "午餐", "晚餐", "早餐"],
            reply: "餓了就先去吃點東西吧！吃飽才有力氣專注～順便補充水分喔 🍙"
        },
        {
            id: "water",
            keys: ["口渴", "喝水", "渴", "水分", "補水"],
            reply: ["去喝杯水吧！記得多補充水分 💧", "我也想喝珍奶…"]
        },
        {
            id: "bye",
            keys: ["掰掰", "再見", "晚安", "bye", "先走了", "去睡了", "我要睡了", "明天見", "下次見", "明天再聊", "下次再聊", "先關機", "先關電腦", "先關手機", "先下線", "先下線了"],
            reply: () => {
                const ms = timerState().todayFocusMs || 0;
                return ms >= 60000
                    ? `今天專注了 ${formatMinutes(ms)}，辛苦了！好好休息，明天見 🌙`
                    : "好好休息，明天見 🌙";
            }
        }
    ];

    // 需要更多關心的訊息，優先處理
    const CRISIS_KEYS = ["想死", "自殺", "不想活", "活不下去", "結束生命", "傷害自己", "自殘", "割腕", "去死", "消失就好"];
    const CRISIS_REPLY = "聽到你這麼說，我很擔心你。你現在的感受很重要，請不要一個人撐著。\n\n可以馬上打給：\n・安心專線 1925（24 小時、免付費）\n・生命線 1995\n・張老師 1980\n如果有立即的危險，請打 119 或 110。\n\n也可以找身邊信任的人陪你。我也在這裡，想說什麼都可以跟我說。";

    const FALLBACK = [
        "嗯…這個我還不太懂 🥺 我比較會回答網站怎麼用，或陪你聊聊心情。可以試試下面的問題喔！",
        "這題考倒我了～你可以問我怎麼開始專注、怎麼賺金幣，或跟我說說今天的心情！"
    ];

    const QUICK_QUESTIONS = ["怎麼開始專注？", "怎麼賺金幣？", "怎麼和朋友一起讀？", "我今天讀了多久？", "好累喔…"];

    // ---------- 比對 ----------
    function findIntent(text) {
        const clean = normalize(text);
        if (!clean) return null;
        if (CRISIS_KEYS.some((k) => clean.includes(k))) return { id: "crisis", reply: CRISIS_REPLY, mood: "soft" };
        let best = null;
        let bestScore = 0;
        INTENTS.forEach((intent) => {
            let score = 0;
            intent.keys.forEach((key) => {
                const k = normalize(key);
                if (k && clean.includes(k)) score += k.length;
            });
            if (score > bestScore) {
                best = intent;
                bestScore = score;
            }
        });
        // 只靠一個很短的詞（例如「顏色」）勉強對上，而句子又比較長：
        // 可能是在聊別的事，有接 AI 的話就交給 AI
        if (best && bestScore <= 2 && clean.length > bestScore + 4 && typeof window.TomodoroChatAI === "function") {
            return null;
        }
        return best;
    }

    function buildReply(intent) {
        let result = typeof intent.reply === "function" ? intent.reply() : intent.reply;
        if (Array.isArray(result)) result = pick(result);
        if (typeof result === "string") result = { text: result };
        return {
            go: intent.go,
            goLabel: intent.goLabel,
            mood: intent.mood,
            ...result
        };
    }

    async function answer(text) {
        const intent = findIntent(text);
        if (intent) return { ...buildReply(intent), intent: intent.id };

        // 之後接上 AI：window.TomodoroChatAI = async (message, context) => "回覆文字"
        if (typeof window.TomodoroChatAI === "function") {
            try {
                const aiText = await window.TomodoroChatAI(text, {
                    nickname: userName(),
                    timer: timerState(),
                    history: loadHistory().slice(-10)
                });
                if (aiText) return { text: String(aiText), intent: "ai" };
            } catch (error) {
                console.warn("AI 回覆失敗，改用預設回答", error);
            }
        }
        return { text: pick(FALLBACK), intent: "fallback", showChips: true };
    }

    // ---------- 角色反應 ----------
    function characterReact(reply) {
        // 對話框只放短短一句（長的說明留在聊天框）
        const firstLine = reply.text.split("\n")[0];
        const short = firstLine.length > 42 ? firstLine.slice(0, 40) + "…" : firstLine;
        if (window.TomodoroSpeech && window.TomodoroSpeech.show) window.TomodoroSpeech.show(short);
        try {
            if (reply.mood === "star" && window.triggerStarLaugh) window.triggerStarLaugh();
            else if (reply.mood === "nod" && window.TomodoroAvatar && window.TomodoroAvatar.nod) window.TomodoroAvatar.nod();
            else if (reply.mood === "pat" && window.TomodoroAvatar && window.TomodoroAvatar.pat) window.TomodoroAvatar.pat();
        } catch (error) {
            // 動畫失敗不影響聊天
        }
    }

    // ---------- 紀錄 ----------
    function loadHistory() {
        try { return JSON.parse(localStorage.getItem(HISTORY_KEY)) || []; } catch (error) { return []; }
    }

    function saveHistory(history) {
        try { localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-MAX_HISTORY))); } catch (error) { /* 空間不足就算了 */ }
    }

    // ---------- 畫面 ----------
    function addMessage(message, { save = true } = {}) {
        const row = document.createElement("div");
        row.className = `chat-msg from-${message.from}`;
        const bubble = document.createElement("div");
        bubble.className = "chat-bubble";
        bubble.textContent = message.text;
        row.appendChild(bubble);
        if (message.go && message.from === "bot") {
            const goBtn = document.createElement("button");
            goBtn.type = "button";
            goBtn.className = "chat-go-btn";
            goBtn.textContent = `${message.goLabel || "帶我去"} →`;
            goBtn.addEventListener("click", () => {
                if (window.switchPage) window.switchPage(message.go);
                if (window.matchMedia("(max-width: 760px)").matches) closePanel();
            });
            row.appendChild(goBtn);
        }
        list.appendChild(row);
        list.scrollTop = list.scrollHeight;
        if (save) {
            const history = loadHistory();
            history.push({ from: message.from, text: message.text, go: message.go, goLabel: message.goLabel });
            saveHistory(history);
        }
    }

    function showTyping() {
        const row = document.createElement("div");
        row.className = "chat-msg from-bot is-typing";
        row.innerHTML = '<div class="chat-bubble"><span></span><span></span><span></span></div>';
        list.appendChild(row);
        list.scrollTop = list.scrollHeight;
        return row;
    }

    function renderChips() {
        chips.innerHTML = "";
        QUICK_QUESTIONS.forEach((q) => {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = "chat-chip";
            chip.textContent = q;
            chip.addEventListener("click", () => send(q));
            chips.appendChild(chip);
        });
    }

    let busy = false;
    async function send(text) {
        const message = String(text || "").trim().slice(0, 200);
        if (!message || busy) return;
        busy = true;
        input.value = "";
        addMessage({ from: "user", text: message });
        const typing = showTyping();
        const [reply] = await Promise.all([answer(message), new Promise((r) => setTimeout(r, 650))]);
        typing.remove();

        // 專注中來聊天：溫柔提醒一下（危機訊息除外）
        let text2 = reply.text;
        if (timerState().status === "focusing" && !["crisis", "sad"].includes(reply.intent) && Math.random() < 0.5) {
            text2 += "\n（現在是專注時間喔，聊完記得回來專心～）";
        }
        addMessage({ from: "bot", text: text2, go: reply.go, goLabel: reply.goLabel });
        characterReact(reply);
        busy = false;
    }

    function openPanel() {
        panel.hidden = false;
        openBtn.setAttribute("aria-expanded", "true");
        document.body.classList.add("chat-open");
        if (!list.children.length) {
            const history = loadHistory();
            if (history.length) {
                history.forEach((m) => addMessage(m, { save: false }));
            } else {
                const name = userName();
                addMessage({ from: "bot", text: `嗨${name ? " " + name : ""}！我是你的番茄小夥伴 🍅\n網站不會用、想找人聊聊，都可以問我喔！` });
            }
        }
        list.scrollTop = list.scrollHeight;
        setTimeout(() => input.focus(), 50);
    }

    function closePanel() {
        panel.hidden = true;
        openBtn.setAttribute("aria-expanded", "false");
        document.body.classList.remove("chat-open");
    }

    openBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        if (panel.hidden) openPanel();
        else closePanel();
    });
    closeBtn.addEventListener("click", closePanel);
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        send(input.value);
    });
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !panel.hidden) closePanel();
    });
    renderChips();

    // 給測試和之後的功能使用
    window.TomodoroChat = { open: openPanel, close: closePanel, send, findIntent: (t) => (findIntent(t) || {}).id || null };
})();

// 聊天按鈕固定在「自己角色框」的右下角（有沒有夥伴都一樣）
(function placeChatButton() {
    const btn = document.getElementById("chat-open-btn");
    const box = document.getElementById("avatar-svg-container");
    const stage = document.getElementById("character-stage");
    if (!btn || !box || !stage) return;
    const inset = () => (window.matchMedia("(max-width: 760px)").matches ? 10 : 14);
    function place() {
        if (!box.offsetWidth) return;
        const size = btn.offsetWidth || 46;
        btn.style.left = `${box.offsetLeft + box.offsetWidth - size + inset()}px`;
        btn.style.top = `${box.offsetTop + box.offsetHeight - size + inset()}px`;
    }
    place();
    if (window.ResizeObserver) {
        const ro = new ResizeObserver(place);
        ro.observe(box);
        ro.observe(stage);
    }
    new MutationObserver(place).observe(stage, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("resize", place);
    setInterval(place, 1500);
})();
