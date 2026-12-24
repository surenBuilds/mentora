import Redis from "ioredis";
import { config } from "./config";

export interface TopicKnowledge {
  level: number; // 0 = նոր, մեծանում է ամեն ճիշտ պատասխանից, նվազում սխալից
  lastStudiedAt: string; // ISO timestamp
  nextReviewAt: string; // ISO timestamp — երբ պիտի կրկնվի (spaced repetition)
  timesReviewed: number;
  lastResult: "correct" | "partial" | "incorrect" | null;
}

export interface Session {
  status: "idle" | "awaiting_topic" | "awaiting_answer";
  topic?: string;
  summary?: string;
  question?: string;
}

export interface State {
  chatId: string;
  topics: string[];
  sendTime: string; // cron expression, minute hour * * *
  knowledgeMap: Record<string, TopicKnowledge>;
  session: Session;
}

const REDIS_URL = process.env.REDIS_URL || "";
const STATE_KEY = "mentora:state";

let redis: Redis | null = null;
if (REDIS_URL) {
  redis = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false, // անջատված Redis-ը չի դանդաղեցնում պատասխանները
    connectTimeout: 3000,
    commandTimeout: 3000,
  });
  redis.on("error", (err) => console.error("Redis սխալ:", err.message));
}

function defaultState(): State {
  return {
    chatId: config.telegramChatId,
    topics: config.defaultTopics,
    sendTime: config.sendTime,
    knowledgeMap: {},
    session: { status: "idle" },
  };
}

// cold start-ի ժամանակ միացմանը տալիս ենք մինչև 2վ, հետո այլևս չենք սպասում
const bootDeadline = Date.now() + 2000;
async function waitForBoot(): Promise<void> {
  while (redis && redis.status !== "ready" && Date.now() < bootDeadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Վերջին հայտնի state-ը. օգտագործվում է, երբ Redis-ը հասանելի չէ
let memory: State | null = null;
// Ճշմարիտ է, երբ Redis-ից կարդալ հաջողվել է. այլապես չենք գրում, որ պահված տվյալները չվերագրվեն
let synced = false;

export async function loadState(): Promise<State> {
  const fallback = defaultState();
  if (!redis) return structuredClone(memory || fallback);

  await waitForBoot();
  try {
    const raw = await redis.get(STATE_KEY);
    synced = true;
    if (!raw) return structuredClone(memory || fallback);
    const parsed = JSON.parse(raw) as Partial<State>;
    memory = {
      ...fallback,
      ...parsed,
      knowledgeMap: parsed.knowledgeMap || {},
      session: parsed.session || { status: "idle" },
    };
  } catch (err: any) {
    synced = false;
    console.error("State բեռնման սխալ, օգտագործում ենք հիշողության պատճենը:", err.message);
  }
  return structuredClone(memory || fallback);
}

export async function saveState(state: State): Promise<void> {
  memory = structuredClone(state);
  if (!redis) {
    console.warn("REDIS_URL սահմանված չէ. փոփոխությունները չեն պահպանվի restart-ից հետո։");
    return;
  }
  if (!synced) {
    console.warn("Redis-ը հասանելի չէ. state-ը պահվում է միայն հիշողության մեջ։");
    return;
  }
  try {
    await redis.set(STATE_KEY, JSON.stringify(state));
  } catch (err: any) {
    console.error("State պահպանման սխալ:", err.message);
  }
}
