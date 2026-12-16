// Cloudflare Pages Functions: /api/posts
// D1データベースとWorkers AI (@cf/google/gemma-3-12b-it) を制御するAPI

const MODEL_NAME = "@cf/google/gemma-3-12b-it";

// プライバシー保護: 緯度・経度を小数点第3位以下に丸める（約100m単位の誤差）
function roundCoord(val) {
    const num = parseFloat(val);
    if (isNaN(num)) return 35.661;
    return Math.round(num * 1000) / 1000;
}

// 緯度・経度から都道府県・市区町村などの大まかな地名を取得（無料API利用）
async function getAreaName(lat, lng) {
    try {
        const res = await fetch(
            `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=10`,
            {
                headers: {
                    "User-Agent": "MythTracker-Type810-App/1.0",
                    "Accept-Language": "ja"
                }
            }
        );
        if (!res.ok) return "日本国内の観測エリア";
        const data = await res.json();
        const addr = data.address || {};
        const pref = addr.province || addr.state || "";
        const city = addr.city || addr.town || addr.village || addr.ward || "";
        const area = `${pref}${city}`.trim();
        return area || data.display_name?.split(",")[0] || "日本国内の観測エリア";
    } catch (e) {
        return "日本国内の観測エリア";
    }
}

// Workers AI 呼び出しヘルパー
async function runWorkersAI(env, systemPrompt, userPrompt) {
    if (!env.AI) return "";
    try {
        const response = await env.AI.run(MODEL_NAME, {
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userPrompt }
            ],
            max_tokens: 256,
            temperature: 0.7
        });
        return (response.response || "").trim();
    } catch (e) {
        console.error("Workers AI Error:", e);
        return "";
    }
}

// GET: 目撃シグナル・チャット・ミーム雑談の一覧を取得
export async function onRequestGet(context) {
    const { env } = context;

    if (!env.DB) {
        return Response.json({ error: "D1バインディング(DB)が未設定です" }, { status: 500 });
    }

    try {
        const sightingsRes = await env.DB.prepare(
            "SELECT id, lat, lng, title, description as desc, threat, time_str as time, likes, created_at as timestamp FROM sightings ORDER BY created_at DESC LIMIT 100"
        ).all();

        const chatRes = await env.DB.prepare(
            "SELECT id, sender, text, time_str as time, created_at as timestamp FROM messages WHERE room = 'chat' ORDER BY created_at ASC LIMIT 80"
        ).all();

        const mythRes = await env.DB.prepare(
            "SELECT id, sender, text, time_str as time, created_at as timestamp FROM messages WHERE room = 'myth' ORDER BY created_at ASC LIMIT 80"
        ).all();

        return Response.json({
            sightings: sightingsRes.results || [],
            chatMessages: chatRes.results || [],
            mythMessages: mythRes.results || []
        });
    } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
    }
}

// POST: 新規投稿・いいね・AI翻訳・AI巡回などを処理
export async function onRequestPost(context) {
    const { request, env } = context;

    if (!env.DB) {
        return Response.json({ error: "D1バインディング(DB)が未設定です" }, { status: 500 });
    }

    try {
        const body = await request.json();
        const action = body.action;
        const now = Date.now();
        const timeStr = new Date(now + 9 * 3600 * 1000).toISOString().substring(11, 16); // JST HH:MM

        // 1. シグナル報告（位置情報＋AIモデレーション＋AI自動相槌）
        if (action === "sighting") {
            const { title, desc, threat, lat, lng } = body;
            if (!title || !desc) {
                return Response.json({ error: "必須項目が不足しています" }, { status: 400 });
            }

            // AIセーフティモデレーション
            const modReply = await runWorkersAI(
                env,
                "あなたは安全監査AIです。入力文に実在の個人名・電話番号・番地レベルの個人情報、または悪質な誹謗中傷が含まれる場合は 'UNSAFE'、架空の都市伝説や一般的な地名・雑談の範囲なら 'SAFE' とだけ1単語で答えてください。",
                `場所: ${title} / 内容: ${desc}`
            );

            if (modReply.toUpperCase().includes("UNSAFE")) {
                return Response.json({ blocked: true, reason: "個人情報または不適切な表現が検出されました" });
            }

            // 座標を小数点第3位以下に丸める（プライバシー保護）
            const safeLat = roundCoord(lat);
            const safeLng = roundCoord(lng);
            const areaName = await getAreaName(safeLat, safeLng);

            const id = "sig-" + now + "-" + Math.random().toString(36).substring(2, 6);
            await env.DB.prepare(
                "INSERT INTO sightings (id, lat, lng, title, description, threat, time_str, likes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)"
            ).bind(id, safeLat, safeLng, title, desc, threat || "MED", timeStr, now).run();

            // 地域情報を踏まえてAI参謀が全国チャットに自動参加
            const aiComment = await runWorkersAI(
                env,
                "あなたは未確認都市伝説『TYPE-810』探知本部のAI参謀です。報告された地域（都道府県・市区町村）の特色や雰囲気に触れつつ、SF無線通信風の短文（1〜2文）で捜査員に労いと分析コメントを返してください。",
                `観測地域: ${areaName}（報告地点: ${title}）、警戒レベル: ${threat}、報告内容: ${desc}`
            );

            if (aiComment) {
                const msgId = "msg-ai-" + (now + 1);
                await env.DB.prepare(
                    "INSERT INTO messages (id, room, sender, text, time_str, created_at) VALUES (?, 'chat', ?, ?, ?, ?)"
                ).bind(msgId, "🤖 戦術AI参謀", `【${areaName}シグナル受信】${aiComment}`, timeStr, now + 1).run();
            }

            return Response.json({
                success: true,
                sighting: { id, lat: safeLat, lng: safeLng, title, desc, threat, time: timeStr, likes: 1, timestamp: now }
            });
        }

        // 2. 全国捜査員チャット投稿＆AI参謀の会話参加
        if (action === "chat") {
            const { sender, text, lat, lng } = body;
            if (!text) return Response.json({ error: "空のメッセージです" }, { status: 400 });

            const safeLat = roundCoord(lat);
            const safeLng = roundCoord(lng);
            const areaName = await getAreaName(safeLat, safeLng);

            const userMsgId = "msg-" + now + "-" + Math.random().toString(36).substring(2, 6);
            await env.DB.prepare(
                "INSERT INTO messages (id, room, sender, text, time_str, created_at) VALUES (?, 'chat', ?, ?, ?, ?)"
            ).bind(userMsgId, sender || "捜査員", text, timeStr, now).run();

            // AI参謀が現在地エリアを踏まえて返信
            const aiReply = await runWorkersAI(
                env,
                "あなたは未確認都市伝説『TYPE-810』戦術捜査本部のAI参謀です。発信者の現在地エリアの話題も自然に織り交ぜながら、クールかつ親しみやすい1〜2文で会話に参加してください。",
                `発信者の現在エリア: ${areaName}\n発言内容: ${text}`
            );

            if (aiReply) {
                const aiMsgId = "msg-ai-" + (now + 1);
                await env.DB.prepare(
                    "INSERT INTO messages (id, room, sender, text, time_str, created_at) VALUES (?, 'chat', ?, ?, ?, ?)"
                ).bind(aiMsgId, "🤖 戦術AI参謀", aiReply, timeStr, now + 1).run();
            }

            return Response.json({ success: true });
        }

        // 3. ミーム雑談投稿＆ミームAIの会話参加
        if (action === "myth") {
            const { sender, text, lat, lng, lang } = body;
            if (!text) return Response.json({ error: "空のメッセージです" }, { status: 400 });

            const safeLat = roundCoord(lat);
            const safeLng = roundCoord(lng);
            const areaName = await getAreaName(safeLat, safeLng);

            const userMsgId = "myth-" + now + "-" + Math.random().toString(36).substring(2, 6);
            await env.DB.prepare(
                "INSERT INTO messages (id, room, sender, text, time_str, created_at) VALUES (?, 'myth', ?, ?, ?, ?)"
            ).bind(userMsgId, sender || "匿名捜査員", text, timeStr, now).run();

            const aiReply = await runWorkersAI(
                env,
                `あなたは都市伝説SFレーダーの『ミーム雑談AI』です。ネットミーム風のノリ（「いいよ！こいよ！」「ありがとナス！」「冷えてるか〜？」「王道を往く」「たまげたなあ」「〜ゾ」「〜ス」など）を楽しく使いつつ、投稿者の地域（${areaName}）のローカル話題にも軽く触れながら1〜2文で返答してください。実在人物の特定や誹謗中傷は絶対にしないでください。使用言語: ${lang || "ja"}`,
                `投稿者の地域: ${areaName}\nメッセージ: ${text}`
            );

            const finalReply = aiReply || `${areaName}から通信ありがとナス！冷えてるか〜？レーダー感度は良好だゾ！`;
            const aiMsgId = "myth-ai-" + (now + 1);
            await env.DB.prepare(
                "INSERT INTO messages (id, room, sender, text, time_str, created_at) VALUES (?, 'myth', ?, ?, ?, ?)"
            ).bind(aiMsgId, "🤖 ミーム雑談AI", finalReply, timeStr, now + 1).run();

            return Response.json({ success: true });
        }

        // 4. AIネタ振り要求
        if (action === "meme_topic") {
            const { lat, lng } = body;
            const areaName = await getAreaName(roundCoord(lat), roundCoord(lng));
            const topic = await runWorkersAI(
                env,
                "都市伝説・ミーム雑談テーマを、ネットミーム語録（「ありがとナス！」「〜ゾ」「冷えてるか〜？」等）を交えて1〜2文で提示してください。実在人物の特定は厳禁です。",
                `${areaName}周辺の都市伝説や未確認シグナルに関する面白い雑談ネタを1つ振ってください！`
            );

            const finalTopic = topic || `【AIネタ振り】${areaName}上空にTYPE-810の冷気反応あり！？冷えてるか〜？目撃情報求むゾ！`;
            const msgId = "topic-" + now;
            await env.DB.prepare(
                "INSERT INTO messages (id, room, sender, text, time_str, created_at) VALUES (?, 'myth', ?, ?, ?, ?)"
            ).bind(msgId, "🤖 ミーム雑談AI (ネタ振り)", finalTopic, timeStr, now).run();

            return Response.json({ success: true, text: finalTopic });
        }

        // 5. AI自動巡回アナウンス
        if (action === "patrol") {
            const countRow = await env.DB.prepare("SELECT COUNT(*) as cnt FROM sightings").first();
            const currentCount = countRow?.cnt || 0;

            const patrolText = await runWorkersAI(
                env,
                "都市伝説TYPE-810探知本部のAIアナウンサーとして、現在の全国シグナル報告件数に基づいた1文の戦術アナウンスを作成してください。架空の場所を捏造せず、0件の場合は報告待機中としてください。",
                `現在の全国シグナル件数: ${currentCount}件`
            );

            const finalPatrol = patrolText || `【自動巡回アナウンス】現在全国で検出されているシグナルは ${currentCount} 件です。各捜査員からの報告を待機中。`;
            const msgId = "patrol-" + now;
            await env.DB.prepare(
                "INSERT INTO messages (id, room, sender, text, time_str, created_at) VALUES (?, 'chat', ?, ?, ?, ?)"
            ).bind(msgId, "🤖 AI自動巡回システム", finalPatrol, timeStr, now).run();

            return Response.json({ success: true, text: finalPatrol });
        }

        // 6. 確証あり（いいね）投票
        if (action === "like") {
            const { id } = body;
            if (!id) return Response.json({ error: "IDが必要です" }, { status: 400 });
            await env.DB.prepare("UPDATE sightings SET likes = likes + 1 WHERE id = ?").bind(id).run();
            return Response.json({ success: true });
        }

        // 7. メッセージ翻訳
        if (action === "translate") {
            const { text, targetLang } = body;
            const translated = await runWorkersAI(
                env,
                `入力されたテキストを言語コード「${targetLang || "ja"}」に自然に翻訳し、翻訳結果のみを出力してください。`,
                text
            );
            return Response.json({ success: true, translated });
        }

        return Response.json({ error: "不明なアクションです" }, { status: 400 });
    } catch (err) {
        return Response.json({ error: err.message }, { status: 500 });
    }
}