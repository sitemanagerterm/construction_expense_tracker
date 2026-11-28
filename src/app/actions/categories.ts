"use server";

import { prisma } from "@/lib/prisma";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth";

const DEFAULT_CONSTRUCTION_CATEGORIES = [
  "Labour",
  "Materials",
  "Transport",
  "Food",
] as const;

const MAX_QUICK_CHIPS = 8;

function normalizeCategory(raw: string): { displayName: string; normalized: string } | null {
  const cleaned = raw.trim().replace(/\s+/g, " ");
  if (!cleaned) return null;

  const normalized = cleaned.toUpperCase();
  const displayName = cleaned
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");

  return { displayName, normalized };
}

/**
 * Ensures a tenant has the 4 default construction categories seeded in TenantCategory,
 * and backfills any previously used expense categories on first run.
 */
async function ensureTenantCategoriesInitialized(tenantId: string) {
  const existingCount = await prisma.tenantCategory.count({
    where: { tenantId },
  });

  if (existingCount > 0) return;

  // 1. Prepare the 4 default categories
  const seedMap = new Map<
    string,
    {
      tenantId: string;
      name: string;
      normalized: string;
      isDefault: boolean;
      usageCount: number;
      lastUsedAt: Date | null;
    }
  >();

  for (const def of DEFAULT_CONSTRUCTION_CATEGORIES) {
    const norm = normalizeCategory(def)!;
    seedMap.set(norm.normalized, {
      tenantId,
      name: norm.displayName,
      normalized: norm.normalized,
      isDefault: true,
      usageCount: 0,
      lastUsedAt: null,
    });
  }

  // 2. Backfill distinct categories from existing expenses for this tenant
  const historical = await prisma.expense.groupBy({
    by: ["category"],
    where: {
      project: { tenantId },
      isDeleted: false,
    },
    _count: { id: true },
    _max: { createdAt: true },
  });

  for (const row of historical) {
    const norm = normalizeCategory(row.category || "");
    if (!norm) continue;

    const existing = seedMap.get(norm.normalized);
    if (existing) {
      existing.usageCount += row._count.id;
      if (
        row._max.createdAt &&
        (!existing.lastUsedAt || row._max.createdAt > existing.lastUsedAt)
      ) {
        existing.lastUsedAt = row._max.createdAt;
      }
    } else {
      seedMap.set(norm.normalized, {
        tenantId,
        name: norm.displayName,
        normalized: norm.normalized,
        isDefault: false,
        usageCount: row._count.id,
        lastUsedAt: row._max.createdAt || null,
      });
    }
  }

  await prisma.tenantCategory.createMany({
    data: Array.from(seedMap.values()),
    skipDuplicates: true,
  });
}

/**
 * Records category usage whenever expenses are created.
 * Auto-saves any newly typed category into the tenant's category table.
 */
export async function recordTenantCategoryUsage(tenantId: string, rawCategories: string[]) {
  const now = new Date();
  const counts = new Map<string, { displayName: string; count: number }>();

  for (const raw of rawCategories) {
    const norm = normalizeCategory(raw || "");
    if (!norm) continue;
    const prev = counts.get(norm.normalized);
    if (prev) {
      prev.count += 1;
    } else {
      counts.set(norm.normalized, { displayName: norm.displayName, count: 1 });
    }
  }

  if (counts.size === 0) return;

  await ensureTenantCategoriesInitialized(tenantId);

  const defaultSet = new Set(
    DEFAULT_CONSTRUCTION_CATEGORIES.map((c) => c.toUpperCase())
  );

  await Promise.all(
    Array.from(counts.entries()).map(([normalized, { displayName, count }]) =>
      prisma.tenantCategory.upsert({
        where: {
          tenantId_normalized: { tenantId, normalized },
        },
        update: {
          isHidden: false,
          usageCount: { increment: count },
          lastUsedAt: now,
        },
        create: {
          tenantId,
          name: displayName,
          normalized,
          isDefault: defaultSet.has(normalized),
          isHidden: false,
          usageCount: count,
          lastUsedAt: now,
        },
      })
    )
  );
}

/**
 * Returns:
 * - topCategories: up to 8 quick-pick chips sorted by recent usage (current site first, then account-wide, then defaults)
 * - allCategories: all active account categories for live search/autocomplete
 */
export async function getExpenseModalCategories(projectId?: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.tenantId) {
      return {
        success: false,
        error: "Unauthorized",
        topCategories: [...DEFAULT_CONSTRUCTION_CATEGORIES],
        allCategories: [...DEFAULT_CONSTRUCTION_CATEGORIES],
      };
    }

    const tenantId = session.user.tenantId as string;
    await ensureTenantCategoriesInitialized(tenantId);

    const activeCategories = await prisma.tenantCategory.findMany({
      where: {
        tenantId,
        isHidden: false,
      },
    });

    // Fetch site-specific recent usage if projectId is provided
    const siteUsageMap = new Map<string, number>();
    if (projectId) {
      const siteUsage = await prisma.expense.groupBy({
        by: ["category"],
        where: {
          projectId,
          isDeleted: false,
        },
        _max: { createdAt: true },
      });

      for (const row of siteUsage) {
        const norm = normalizeCategory(row.category || "");
        if (!norm || !row._max.createdAt) continue;
        const ts = row._max.createdAt.getTime();
        const prevTs = siteUsageMap.get(norm.normalized) || 0;
        if (ts > prevTs) {
          siteUsageMap.set(norm.normalized, ts);
        }
      }
    }

    const defaultOrder = new Map<string, number>(
      DEFAULT_CONSTRUCTION_CATEGORIES.map((c, idx) => [c.toUpperCase(), idx])
    );

    const sorted = [...activeCategories].sort((a, b) => {
      // 1. Most recently used in this specific site
      const aSite = siteUsageMap.get(a.normalized) || 0;
      const bSite = siteUsageMap.get(b.normalized) || 0;
      if (aSite !== bSite) return bSite - aSite;

      // 2. Most recently used across the account
      const aTenant = a.lastUsedAt ? a.lastUsedAt.getTime() : 0;
      const bTenant = b.lastUsedAt ? b.lastUsedAt.getTime() : 0;
      if (aTenant !== bTenant) return bTenant - aTenant;

      // 3. Default categories in preferred order
      const aDef = defaultOrder.has(a.normalized) ? defaultOrder.get(a.normalized)! : 999;
      const bDef = defaultOrder.has(b.normalized) ? defaultOrder.get(b.normalized)! : 999;
      if (aDef !== bDef) return aDef - bDef;

      // 4. Higher usage count, then alphabetical
      if (a.usageCount !== b.usageCount) return b.usageCount - a.usageCount;
      return a.name.localeCompare(b.name);
    });

    const topCategories = sorted.slice(0, MAX_QUICK_CHIPS).map((c) => c.name);
    const allCategories = sorted.map((c) => c.name);

    return {
      success: true,
      topCategories,
      allCategories,
    };
  } catch (error) {
    console.error("Failed to fetch expense modal categories:", error);
    return {
      success: false,
      error: "Failed to load categories",
      topCategories: [...DEFAULT_CONSTRUCTION_CATEGORIES],
      allCategories: [...DEFAULT_CONSTRUCTION_CATEGORIES],
    };
  }
}

/**
 * Adds a new category for the tenant (callable by both Owner and Staff).
 * If the category already exists (even if hidden), restores and surfaces it.
 */
export async function addTenantCategory(rawName: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.tenantId) {
      return { success: false, error: "Unauthorized" };
    }

    const norm = normalizeCategory(rawName || "");
    if (!norm) {
      return { success: false, error: "Category name is required" };
    }

    const tenantId = session.user.tenantId as string;
    await ensureTenantCategoriesInitialized(tenantId);

    const existing = await prisma.tenantCategory.findUnique({
      where: {
        tenantId_normalized: {
          tenantId,
          normalized: norm.normalized,
        },
      },
    });

    const now = new Date();
    const saved = await prisma.tenantCategory.upsert({
      where: {
        tenantId_normalized: {
          tenantId,
          normalized: norm.normalized,
        },
      },
      update: {
        isHidden: false,
        lastUsedAt: now,
      },
      create: {
        tenantId,
        name: norm.displayName,
        normalized: norm.normalized,
        isDefault: false,
        isHidden: false,
        usageCount: 0,
        lastUsedAt: now,
      },
    });

    return {
      success: true,
      category: saved.name,
      alreadyExisted: Boolean(existing && !existing.isHidden),
    };
  } catch (error) {
    console.error("Failed to add tenant category:", error);
    return { success: false, error: "Failed to add category" };
  }
}

/**
 * Soft-hides a category from quick picks for the tenant without deleting historical expenses.
 */
export async function hideTenantCategory(rawName: string) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.tenantId) {
      return { success: false, error: "Unauthorized" };
    }

    const norm = normalizeCategory(rawName || "");
    if (!norm) {
      return { success: false, error: "Invalid category name" };
    }

    const tenantId = session.user.tenantId as string;

    await prisma.tenantCategory.updateMany({
      where: {
        tenantId,
        normalized: norm.normalized,
      },
      data: {
        isHidden: true,
      },
    });

    return { success: true };
  } catch (error) {
    console.error("Failed to hide tenant category:", error);
    return { success: false, error: "Failed to remove category" };
  }
}
