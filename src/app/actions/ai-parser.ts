"use server";

import { GoogleGenAI, Type, Schema } from "@google/genai";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const TRIAL_MAX_AI_USES = 5;
const PAID_DAILY_AI_USES = 30;

// Ordered fallback chain: disable thinking on Flash models so responses return in ~2s instead of ~27s
const GEMINI_FALLBACK_MODELS: Array<{ model: string; disableThinking: boolean }> = [
  { model: "gemini-3.5-flash", disableThinking: true },
  { model: "gemini-3.5-flash-lite", disableThinking: false },
  { model: "gemini-3.8-flash", disableThinking: true },
];

const PER_MODEL_TIMEOUT_MS = 12000;

export type AiQuotaStatus = {
  allowed: boolean;
  isTrial: boolean;
  used: number;
  limit: number;
  remaining: number;
  period: "total" | "daily";
  reason?: string;
};

/** Returns today's date string in IST (YYYY-MM-DD) for consistent daily quota resets. */
function getTodayDateKey(): string {
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(now.getTime() + istOffsetMs);
  return istDate.toISOString().slice(0, 10);
}

/**
 * Checks session auth, subscription validity, and per-tenant AI quota.
 * Trial accounts: 5 total maximum.
 * Paid accounts: 30 per day.
 */
async function evaluateTenantAiQuota(): Promise<{
  ok: boolean;
  tenantId?: string;
  isTrial?: boolean;
  todayKey?: string;
  quota?: AiQuotaStatus;
  error?: string;
}> {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id || !session?.user?.tenantId) {
    return { ok: false, error: "Please sign in to use Smart Entry AI." };
  }

  const tenantId = session.user.tenantId as string;
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: {
      id: true,
      subscriptionTier: true,
      subscriptionExpiry: true,
      aiTrialUsageCount: true,
      aiDailyUsageCount: true,
      aiDailyUsageDate: true,
    },
  });

  if (!tenant) {
    return { ok: false, error: "Account not found." };
  }

  // Block expired accounts
  if (tenant.subscriptionExpiry && new Date(tenant.subscriptionExpiry) < new Date()) {
    return {
      ok: false,
      error: "Your subscription has expired. Please renew to use Smart Entry AI.",
    };
  }

  const isTrial = !tenant.subscriptionTier || tenant.subscriptionTier.toUpperCase() === "TRIAL";
  const todayKey = getTodayDateKey();

  if (isTrial) {
    const used = tenant.aiTrialUsageCount || 0;
    const remaining = Math.max(0, TRIAL_MAX_AI_USES - used);
    const allowed = remaining > 0;
    const quota: AiQuotaStatus = {
      allowed,
      isTrial: true,
      used,
      limit: TRIAL_MAX_AI_USES,
      remaining,
      period: "total",
      ...(!allowed && {
        reason: `Trial AI limit reached (${TRIAL_MAX_AI_USES}/${TRIAL_MAX_AI_USES}). Upgrade your plan for ${PAID_DAILY_AI_USES} AI scans per day, or type directly above.`,
      }),
    };
    return {
      ok: allowed,
      tenantId,
      isTrial: true,
      todayKey,
      quota,
      error: quota.reason,
    };
  }

  // Paid account: 30/day
  const isSameDay = tenant.aiDailyUsageDate === todayKey;
  const used = isSameDay ? tenant.aiDailyUsageCount || 0 : 0;
  const remaining = Math.max(0, PAID_DAILY_AI_USES - used);
  const allowed = remaining > 0;
  const quota: AiQuotaStatus = {
    allowed,
    isTrial: false,
    used,
    limit: PAID_DAILY_AI_USES,
    remaining,
    period: "daily",
    ...(!allowed && {
      reason: `Daily AI limit reached (${PAID_DAILY_AI_USES}/${PAID_DAILY_AI_USES} today). Resets tomorrow, or use Quick Text entry above.`,
    }),
  };

  return {
    ok: allowed,
    tenantId,
    isTrial: false,
    todayKey,
    quota,
    error: quota.reason,
  };
}

/** Increments AI usage only after a successful parse so failed/503 calls never waste user credits. */
async function incrementTenantAiUsage(
  tenantId: string,
  isTrial: boolean,
  todayKey: string
): Promise<AiQuotaStatus> {
  if (isTrial) {
    const updated = await prisma.tenant.update({
      where: { id: tenantId },
      data: {
        aiTrialUsageCount: { increment: 1 },
      },
      select: { aiTrialUsageCount: true },
    });
    const used = updated.aiTrialUsageCount;
    const remaining = Math.max(0, TRIAL_MAX_AI_USES - used);
    return {
      allowed: remaining > 0,
      isTrial: true,
      used,
      limit: TRIAL_MAX_AI_USES,
      remaining,
      period: "total",
    };
  }

  // Paid account daily counter
  const current = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { aiDailyUsageDate: true, aiDailyUsageCount: true },
  });

  const isSameDay = current?.aiDailyUsageDate === todayKey;
  const updated = await prisma.tenant.update({
    where: { id: tenantId },
    data: isSameDay
      ? { aiDailyUsageCount: { increment: 1 } }
      : { aiDailyUsageDate: todayKey, aiDailyUsageCount: 1 },
    select: { aiDailyUsageCount: true },
  });

  const used = updated.aiDailyUsageCount;
  const remaining = Math.max(0, PAID_DAILY_AI_USES - used);
  return {
    allowed: remaining > 0,
    isTrial: false,
    used,
    limit: PAID_DAILY_AI_USES,
    remaining,
    period: "daily",
  };
}

/** Public server action for the UI to display remaining Smart Entry AI quota. */
export async function getAiQuotaStatus(): Promise<{
  success: boolean;
  quota?: AiQuotaStatus;
  error?: string;
}> {
  try {
    const check = await evaluateTenantAiQuota();
    if (check.quota) {
      return { success: true, quota: check.quota };
    }
    return { success: false, error: check.error };
  } catch (error) {
    console.error("Failed to fetch AI quota status:", error);
    return { success: false, error: "Could not load AI quota" };
  }
}

function isRetryableOrFallbackError(error: any): boolean {
  const status = error?.status ?? error?.code;
  const msg = String(error?.message || "").toLowerCase();
  return (
    status === 503 ||
    status === 429 ||
    status === 500 ||
    status === 404 ||
    msg.includes("503") ||
    msg.includes("429") ||
    msg.includes("timeout") ||
    msg.includes("unavailable") ||
    msg.includes("high demand") ||
    msg.includes("overloaded") ||
    msg.includes("resource_exhausted") ||
    msg.includes("quota") ||
    msg.includes("rate limit") ||
    msg.includes("not found")
  );
}

function formatFriendlyAiError(error: any, fallbackText: string): string {
  const status = error?.status ?? error?.code;
  const msg = String(error?.message || "").toLowerCase();

  if (
    status === 503 ||
    msg.includes("503") ||
    msg.includes("timeout") ||
    msg.includes("unavailable") ||
    msg.includes("high demand") ||
    msg.includes("overloaded")
  ) {
    return "AI service is busy right now. Please try again in a few seconds, or type directly above.";
  }

  if (
    status === 429 ||
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("rate limit") ||
    msg.includes("quota")
  ) {
    return "Too many AI requests right now. Please wait a moment and try again, or use Quick Text entry.";
  }

  if (msg.includes("api key") || msg.includes("permission") || status === 401 || status === 403) {
    return "AI service is temporarily unavailable. Please use Manual or Quick Text entry.";
  }

  return fallbackText;
}

/**
 * Calls Gemini with automatic model fallback and a brief retry on transient 503/429 spikes.
 */
async function generateWithFallback(
  contents: any,
  config: { responseMimeType: string; responseSchema: Schema }
) {
  let lastError: any = null;

  for (let i = 0; i < GEMINI_FALLBACK_MODELS.length; i++) {
    const { model, disableThinking } = GEMINI_FALLBACK_MODELS[i];
    const requestConfig = disableThinking
      ? { ...config, thinkingConfig: { thinkingBudget: 0 } }
      : config;
    try {
      const response = await Promise.race([
        ai.models.generateContent({
          model,
          contents,
          config: requestConfig,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Model "${model}" timeout`)), PER_MODEL_TIMEOUT_MS)
        ),
      ]);
      if (response.text) {
        return response.text;
      }
      throw new Error("Empty AI response");
    } catch (error: any) {
      lastError = error;
      console.warn(`[AI Parser] Model "${model}" failed:`, error?.message || error);

      if (!isRetryableOrFallbackError(error)) {
        break;
      }

      // Brief backoff before trying the next fallback model
      if (i < GEMINI_FALLBACK_MODELS.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
    }
  }

  throw lastError || new Error("All AI models failed");
}

// The expected output schema for the LLM
const expenseSchema: Schema = {
  type: Type.OBJECT,
  properties: {
    amount: {
      type: Type.NUMBER,
      description: "The total expense amount. Output as a clean number.",
    },
    category: {
      type: Type.STRING,
      description:
        "The name of the item or expense type (e.g., Cement, Sand, Labour, Transport, Petrol, Diesel, Tools, Paint). Output this in clear English with the first letter capitalized. Do NOT use broad categories like 'MATERIALS'.",
    },
    notes: {
      type: Type.STRING,
      description: "A short description of what was purchased or the vendor name. Keep it concise.",
    },
  },
  required: ["amount", "category"],
};

export async function parseExpenseFromImage(base64Image: string, mimeType: string) {
  try {
    const quotaCheck = await evaluateTenantAiQuota();
    if (!quotaCheck.ok || !quotaCheck.tenantId || !quotaCheck.todayKey) {
      return {
        success: false,
        error: quotaCheck.error || "AI limit reached.",
        quota: quotaCheck.quota,
      };
    }

    const text = await generateWithFallback(
      [
        {
          role: "user",
          parts: [
            { inlineData: { data: base64Image, mimeType } },
            {
              text: "You are a strict construction site expense analyzer. Analyze this receipt/invoice. Extract the total amount, categorize it for a construction site, and provide a short note (like the vendor name). EVERYTHING must be interpreted strictly in the context of construction.",
            },
          ],
        },
      ],
      {
        responseMimeType: "application/json",
        responseSchema: expenseSchema,
      }
    );

    const cleanText = text.replace(/```json/gi, "").replace(/```/g, "").trim();
    const parsed = JSON.parse(cleanText);

    const updatedQuota = await incrementTenantAiUsage(
      quotaCheck.tenantId,
      Boolean(quotaCheck.isTrial),
      quotaCheck.todayKey
    );

    return { success: true, data: parsed, quota: updatedQuota };
  } catch (error: any) {
    console.error("AI Image Parse Error:", error);
    return {
      success: false,
      error: formatFriendlyAiError(
        error,
        "Couldn't read this receipt clearly. Please try a clearer photo or enter manually."
      ),
    };
  }
}

export async function parseExpenseFromAudio(base64Audio: string, mimeType: string) {
  try {
    const quotaCheck = await evaluateTenantAiQuota();
    if (!quotaCheck.ok || !quotaCheck.tenantId || !quotaCheck.todayKey) {
      return {
        success: false,
        error: quotaCheck.error || "AI limit reached.",
        quota: quotaCheck.quota,
      };
    }

    const text = await generateWithFallback(
      [
        {
          role: "user",
          parts: [
            { inlineData: { data: base64Audio, mimeType: mimeType.split(";")[0] } },
            {
              text: "You are a strict construction expense parser. Listen to this construction site worker recording an expense. Extract the amount, categorize it, and summarize what they bought. CRITICAL INSTRUCTION: EVERYTHING they say MUST be interpreted strictly in the context of CONSTRUCTION (e.g. tools, materials, labor, machinery, transport, site expenses). Do not interpret any word as a non-construction item. Write the summary (notes) in the EXACT SAME LANGUAGE that the worker is speaking (e.g., if they speak in Tamil, write the notes in Tamil script). CONTEXT: Expect regional construction terminology (e.g. in Tamil: Sengal/செங்கல் = Bricks, Siment/சிமெண்ட் = Cement, Kambi/கம்பி = Steel/Rebar, Manal/மணல் = Sand, 'man' or 'm-sand' = M-Sand/Sand, Jalli/ஜல்லி = Gravel, Kooli/கூலி = Labor). Do NOT confuse 'Sengal' with the English word 'Single', or 'man'/'manal' with the English word 'man'.",
            },
          ],
        },
      ],
      {
        responseMimeType: "application/json",
        responseSchema: expenseSchema,
      }
    );

    const cleanText = text.replace(/```json/gi, "").replace(/```/g, "").trim();
    const parsed = JSON.parse(cleanText);

    const updatedQuota = await incrementTenantAiUsage(
      quotaCheck.tenantId,
      Boolean(quotaCheck.isTrial),
      quotaCheck.todayKey
    );

    return { success: true, data: parsed, quota: updatedQuota };
  } catch (error: any) {
    console.error("AI Audio Parse Error:", error);
    return {
      success: false,
      error: formatFriendlyAiError(
        error,
        "Couldn't understand the voice note. Please speak clearly or type directly above."
      ),
    };
  }
}

const multipleExpensesSchema: Schema = {
  type: Type.OBJECT,
  description: "A wrapper containing a list of expenses.",
  properties: {
    expenses: {
      type: Type.ARRAY,
      description: "A list of expenses extracted from the audio.",
      items: {
        type: Type.OBJECT,
        properties: {
          amount: {
            type: Type.NUMBER,
            description: "The total expense amount. Output as a clean number.",
          },
          category: {
            type: Type.STRING,
            description:
              "The specific name of the item or expense type (e.g., Cement, Sand, Steel, Brick, Labour, Diesel). Output this in clear English with the first letter capitalized. Do NOT use broad categories like 'MATERIALS'.",
          },
          notes: {
            type: Type.STRING,
            description: "A short description of what was purchased or the vendor name. Keep it concise.",
          },
        },
        required: ["amount", "category"],
      },
    },
  },
  required: ["expenses"],
};

export async function parseMultipleExpensesFromAudio(base64Audio: string, mimeType: string) {
  try {
    const quotaCheck = await evaluateTenantAiQuota();
    if (!quotaCheck.ok || !quotaCheck.tenantId || !quotaCheck.todayKey) {
      return {
        success: false,
        error: quotaCheck.error || "AI limit reached.",
        quota: quotaCheck.quota,
      };
    }

    const text = await generateWithFallback(
      [
        {
          role: "user",
          parts: [
            { inlineData: { data: base64Audio, mimeType: mimeType.split(";")[0] } },
            {
              text: "You are a strict construction expense parser. Listen to this construction site worker recording multiple expenses at once. Extract all the expenses mentioned. For each expense, extract the amount, categorize it, and provide a short note. CRITICAL INSTRUCTION: EVERYTHING they say MUST be interpreted strictly in the context of CONSTRUCTION (e.g. tools, materials, labor, machinery, transport, site expenses). Do not interpret any word as a non-construction item. Write the notes in the EXACT SAME LANGUAGE that the worker is speaking (e.g., if they speak in Tamil, write the notes in Tamil script). Understand regional construction terminology (e.g. in Tamil: Sengal/செங்கல் = Bricks, Siment/சிமெண்ட் = Cement, Kambi/கம்பி = Steel/Rebar, Manal/மணல் = Sand, 'man' or 'm-sand' = M-Sand/Sand, Jalli/ஜல்லி = Gravel, Kooli/கூலி = Labor). Do NOT confuse 'Sengal' with the English word 'Single', or 'man'/'manal' with the English word 'man'. Return an array of expenses.",
            },
          ],
        },
      ],
      {
        responseMimeType: "application/json",
        responseSchema: multipleExpensesSchema,
      }
    );

    const cleanText = text.replace(/```json/gi, "").replace(/```/g, "").trim();
    let parsed;
    try {
      parsed = JSON.parse(cleanText);
    } catch {
      return {
        success: false,
        error: "Couldn't understand the voice note clearly. Please try again or type directly above.",
      };
    }

    const finalData = Array.isArray(parsed) ? parsed : parsed.expenses || [];

    const updatedQuota = await incrementTenantAiUsage(
      quotaCheck.tenantId,
      Boolean(quotaCheck.isTrial),
      quotaCheck.todayKey
    );

    return { success: true, data: finalData, quota: updatedQuota };
  } catch (error: any) {
    console.error("AI Audio Parse Error (Multiple):", error);
    return {
      success: false,
      error: formatFriendlyAiError(
        error,
        "Couldn't process the voice note right now. Please try again or type directly above."
      ),
    };
  }
}
