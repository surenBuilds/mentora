import express from "express";
import axios from "axios";
import { createHash } from "crypto";
import { Telegraf } from "telegraf";
import { config } from "./config";
import { loadState, saveState, Session } from "./state";
import { sendDigest } from "./digest";
import { searchTopic } from "./search";
import { summarizeTopic } from "./summarize";
import {
  generateQuizQuestion,
  evaluateAnswer,
  updateKnowledge,
  getDueTopics,
} from "./tutor";

const API_ROOT = process.env.TELEGRAM_API_ROOT || "https://api.telegram.org";
const bot = new Telegraf(config.telegramBotToken, { telegram: { apiRoot: API_ROOT } });
const app = express();

const PORT = process.env.PORT || 10000;
// token-ը URL-ում և log-երում չի հայտնվում
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const WEBHOOK_PATH = `/telegraf/${hash("path:" + config.telegramBotToken).slice(0, 32)}`;
const WEBHOOK_SECRET = hash("secret:" + config.telegramBotToken);
const TG_API = `${API_ROOT}/bot${config.telegramBotToken}`;

function escapeMd(text: string): string {
  return text.replace(/([_*[\]()~`>#+\-=|{}.!])/g, "\\$1");
}

async function send(chatId: string, text: string, markdown = true): Promise<void> {
  const chunks = text.match(/[\s\S]{1,3900}/g) || [text];
  for (const chunk of chunks) {
    const post = (extra: object, body: string) =>
      axios.post(`${TG_API}/sendMessage`, { chat_id: chatId, text: body, ...extra }, { timeout: 15000 });
    try {
      await post(markdown ? { parse_mode: "MarkdownV2" } : {}, chunk);
    } catch (err: any) {
      console.error("Telegram ուղարկման սխալ:", err?.response?.data?.description || err.message);
      if (markdown) {
        await post({}, chunk.replace(/\\(.)/g, "$1")).catch((e) =>
          console.error("Telegram fallback սխալ:", e.message)
        );
      }
    }
  }
}

/** typing... ցուցիչ, քանի դեռ աշխատանքը ընթացքի մեջ է */
async function withTyping<T>(chatId: string, work: () => Promise<T>): Promise<T> {
  const typing = () => {
    bot.telegram.sendChatAction(chatId, "typing").catch(() => {});
  };
  typing();
  const timer = setInterval(typing, 4500);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

// մեկ chat-ում միաժամանակ միայն մեկ ծանր գործողություն
const busy = new Set<string>();
function background(chatId: string, work: () => Promise<void>): void {
  busy.add(chatId);
  withTyping(chatId, work)
    .catch(async (err) => {
      console.error("Ֆոնային սխալ:", err.message);
      await send(chatId, "⚠️ AI ծառայությունը հիմա չի պատասխանում։ Փորձիր մի փոքր ուշ։", false);
    })
    .finally(() => busy.delete(chatId));
}

/**
 * Սովորել + Հասկանալ փուլ. որոնում է նյութ, ամփոփում, ուղարկում,
 * հետո գեներացնում ու ուղարկում է ստուգիչ հարց (Ստուգվել փուլի սկիզբ)։
 */
async function runLearnAndQuiz(chatId: string, topic: string): Promise<void> {
  const started = Date.now();
  const results = await searchTopic(topic);
  const raw = await summarizeTopic(topic, results, "detailed");
  const [summary, ownQuestion] = raw.split(/\n\s*\**ՀԱՐՑ\**\s*[:՝]\**/);
  await send(chatId, `🔎 *${escapeMd(topic.toUpperCase())}*\n\n${escapeMd(summary.trim())}`);
  console.log(`/now պատասխան ${Date.now() - started}ms`);

  // երկրորդ Gemini կանչ միայն եթե հարցը առաջինում չկար
  const question = ownQuestion?.trim() || (await generateQuizQuestion(topic, summary));

  const state = await loadState();
  state.chatId = chatId;
  state.session = { status: "awaiting_answer", topic, summary, question };
  await saveState(state);

  await send(chatId, `❓ ${escapeMd(question)}`);
}

/**
 * Ստուգվել + Feedback փուլ. գնահատում է պատասխանը, տալիս feedback,
 * թարմացնում է գիտելիքի քարտեզը (Կրկնել փուլի ժամանակացույց)։
 */
async function runEvaluateAndSchedule(
  chatId: string,
  session: Required<Pick<Session, "topic" | "summary" | "question">>,
  userAnswer: string
): Promise<void> {
  const { topic, summary, question } = session;
  const result = await evaluateAnswer(topic, summary, question, userAnswer);

  const state = await loadState();
  const existing = state.knowledgeMap[topic];
  const updated = updateKnowledge(existing, result.verdict);
  state.knowledgeMap[topic] = updated;
  state.session = { status: "awaiting_topic" }; // շարունակում ենք ցիկլը հաջորդ թեմայի համար
  await saveState(state);

  const verdictEmoji =
    result.verdict === "correct" ? "✅" : result.verdict === "partial" ? "🟡" : "🔁";
  const nextReviewDays = Math.round(
    (new Date(updated.nextReviewAt).getTime() - Date.now()) / (24 * 60 * 60 * 1000)
  );
  await send(
    chatId,
    `${verdictEmoji} ${escapeMd(result.feedback)}\n\n_Հաջորդ կրկնությունը՝ մոտ ${nextReviewDays} օր հետո_`
  );
  await send(
    chatId,
    "Էլի ի՞նչ ես ուզում սովորել։ (կամ /review՝ կրկնվող թեմաների համար, /stop՝ ավարտելու)",
    false
  );
}

bot.start(async (ctx) => {
  const state = await loadState();
  state.chatId = String(ctx.chat.id);
  await saveState(state);
  await ctx.reply(
    "Բարև՛, ես Mentora-ն եմ 📚 քո անհատական AI ուսուցիչը։\n\n" +
      `Ամեն օր, ծրագրված ժամին, ինքնաբերաբար կուղարկեմ digest այս ոլորտներով՝ ${state.topics.join(", ")}\n\n` +
      "Յուրաքանչյուր թեմա անցնում է ցիկլով՝ Սովորել → Հասկանալ → Ստուգվել → Feedback → Կրկնել (spaced repetition), որ գիտելիքն իրապես մնա հիշողության մեջ։\n\n" +
      "Հրամաններ.\n" +
      "/now — սովորել կոնկրետ ոլորտի մասին հենց հիմա\n" +
      "/review — տեսնել, որ թեմաներն են արդեն կրկնության ժամանակ\n" +
      "/stop — կանգնեցնել հոսքը\n" +
      "/topics — տեսնել ամենօրյա digest-ի ոլորտները\n" +
      "/settopics ոլորտ1, ոլորտ2, ... — փոխել ամենօրյա digest-ի ոլորտները"
  );
});

bot.command("now", async (ctx) => {
  const chatId = String(ctx.chat.id);
  const state = await loadState();
  state.chatId = chatId;
  const topic = ctx.payload.trim();
  state.session = { status: topic ? "idle" : "awaiting_topic" };
  await saveState(state);
  if (topic) {
    if (busy.has(chatId)) return void (await ctx.reply("Նախորդ հարցումդ դեռ մշակվում է ⏳"));
    background(chatId, () => runLearnAndQuiz(chatId, topic));
    return;
  }
  await ctx.reply(
    'Ի՞նչ ոլորտի կամ թեմայի մասին ես ուզում սովորել հիմա։ (գրիր, օր. "արհեստական բանականություն" կամ "ապրանքանիշի կառուցում")'
  );
});

bot.command("review", async (ctx) => {
  const state = await loadState();
  const due = getDueTopics(state.knowledgeMap);
  if (due.length === 0) {
    await ctx.reply(
      Object.keys(state.knowledgeMap).length === 0
        ? "Դեռ ոչ մի թեմա չես սովորել /now-ով։ Փորձիր հիմա՝ գրիր /now։"
        : "Հիմա կրկնության ժամանակ ունեցող թեմա չկա, ամեն ինչ թարմ է 👍"
    );
    return;
  }
  await ctx.reply(
    `Այս թեմաները արդեն կրկնության ժամանակ ունեն.\n${due.map((t) => `• ${t}`).join("\n")}\n\n` +
      "Գրիր /now, հետո նշիր դրանցից մեկը՝ կրկնելու համար։"
  );
});

// Ազատ տեքստով պատասխան.
// 1) եթե սպասում ենք quiz-ի պատասխանի՝ գնահատում ենք
// 2) եթե սպասում ենք թեմայի անվանում՝ սկսում ենք Սովորել+Ստուգվել ցիկլը
// Session-ը պահվում է Redis-ում (ոչ թե հիշողությունում), որ չկորչի,
// երբ Render-ի free tier service-ը «քնում» է հաղորդագրությունների միջև։
bot.on("text", async (ctx, next) => {
  const chatId = String(ctx.chat.id);
  const text = ctx.message.text.trim();

  if (text.startsWith("/")) return next();

  if (busy.has(chatId)) {
    await ctx.reply("Նախորդ հարցումդ դեռ մշակվում է ⏳");
    return;
  }

  const state = await loadState();
  const session = state.session;
  if (busy.has(chatId)) return; // զուգահեռ հաղորդագրությունն արդեն մշակվում է

  if (session.status === "awaiting_answer" && session.topic && session.summary && session.question) {
    const sessionData = {
      topic: session.topic,
      summary: session.summary,
      question: session.question,
    };
    busy.add(chatId);
    await ctx.reply("Ստուգում եմ պատասխանդ, մի պահ...");
    background(chatId, () => runEvaluateAndSchedule(chatId, sessionData, text));
    return;
  }

  if (session.status === "awaiting_topic") {
    state.chatId = chatId;
    state.session = { status: "idle" }; // մինչև runLearnAndQuiz-ը կսահմանի awaiting_answer
    await saveState(state);

    busy.add(chatId);
    await ctx.reply(`Փնտրում եմ նյութեր «${text}» թեմայով, մի պահ...`);
    background(chatId, () => runLearnAndQuiz(chatId, text));
    return;
  }

  // /now-ից դուրս գրված տեքստը նույնպես պատասխան է ստանում
  await ctx.reply("Թեմա սովորելու համար գրիր /now, օրինակ՝ /now մարքեթինգ");
});

bot.command("stop", async (ctx) => {
  const chatId = String(ctx.chat.id);
  const state = await loadState();
  state.chatId = chatId;
  state.session = { status: "idle" };
  await saveState(state);
  await ctx.reply("Լավ, կանգնեցրի։ Երբ ուզես նորից սովորել՝ գրիր /now։");
});

bot.command("topics", async (ctx) => {
  const state = await loadState();
  await ctx.reply(`Ամենօրյա digest-ի ոլորտները՝\n${state.topics.map((t) => `• ${t}`).join("\n")}`);
});

bot.command("settopics", async (ctx) => {
  const text = ctx.message.text.replace("/settopics", "").trim();
  if (!text) {
    await ctx.reply("Օգտագործում՝ /settopics ոլորտ1, ոլորտ2, ոլորտ3");
    return;
  }
  const newTopics = text.split(",").map((t) => t.trim()).filter(Boolean);
  if (newTopics.length === 0) {
    await ctx.reply("Ոչ մի վավեր ոլորտ չգտնվեց։");
    return;
  }
  const state = await loadState();
  state.topics = newTopics;
  state.chatId = String(ctx.chat.id);
  await saveState(state);
  await ctx.reply(`Ամենօրյա digest-ի ոլորտները թարմացվեցին՝\n${newTopics.map((t) => `• ${t}`).join("\n")}`);
});

bot.command("settime", async (ctx) => {
  await ctx.reply(
    "Ամենօրյա digest-ի ուղարկման ժամանակացույցը կառավարվում է GitHub Actions workflow-ով, ոչ թե բոտի միջոցով։\n" +
      "Փոխելու համար՝ խմբագրիր .github/workflows/daily-digest.yml ֆայլի cron տողը " +
      "(հիշիր՝ ժամը UTC է, Երևանից 4 ժամ պակաս)։"
  );
});

bot.catch((err) => console.error("Բոտի սխալ:", err));

app.use(bot.webhookCallback(WEBHOOK_PATH, { secretToken: WEBHOOK_SECRET }));

app.get("/", (_req, res) => {
  res.send("Mentora bot is running.");
});

app.post("/trigger-digest", (req, res) => {
  const secret = req.header("X-Trigger-Secret") || req.query.secret;
  if (!process.env.TRIGGER_SECRET || secret !== process.env.TRIGGER_SECRET) {
    res.status(403).send("Forbidden");
    return;
  }
  res.status(202).send("Digest sending started");
  loadState()
    .then(sendDigest)
    .catch((err) => console.error("Digest սխալ:", err.message));
});

async function registerWebhook(url: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await bot.telegram.setWebhook(`${url}${WEBHOOK_PATH}`, { secret_token: WEBHOOK_SECRET });
      console.log("Webhook-ը սահմանված է");
      return;
    } catch (err: any) {
      const wait = Math.min(attempt * 5000, 60000);
      console.error(`setWebhook սխալ (${err.message}), կրկին ${wait / 1000}վ հետո`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

process.on("unhandledRejection", (err: any) => console.error("Unhandled:", err?.message || err));

const publicUrl = process.env.RENDER_EXTERNAL_URL;
app.listen(PORT, () => {
  console.log(`Server լսում է port ${PORT}-ին`);
  if (publicUrl) void registerWebhook(publicUrl);
  else console.warn("RENDER_EXTERNAL_URL հասանելի չէ. webhook-ը չի սահմանվի։");
});
