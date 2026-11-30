import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { products, warehouseStock } from "@/db/schema";
import {
  errResponse,
  HttpError,
  parseUnit,
  readJson,
  requireUser,
  requireWriter,
} from "@/lib/api";
import { checkImageUrl } from "@/lib/images";
import { applyProductImage, isOwnStoredImageUrl } from "@/lib/product-images";
import { deleteProducts } from "@/lib/products";
import { fetchProductRow, fetchTransactionRows } from "@/lib/query";
import { canEditSku } from "@/lib/roles";
import { MAX_STOCK_PIECES } from "@/lib/units";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx) {
  try {
    await requireUser();
    const { id: rawId } = await ctx.params;
    const id = Number(rawId);
    if (!Number.isInteger(id)) throw new HttpError(400, "Invalid product id.");
    const product = await fetchProductRow(id);
    if (!product) throw new HttpError(404, "Product not found.");
    const history = await fetchTransactionRows({ productId: id, sinceDays: 30, limit: 500 });
    return Response.json({ product, history });
  } catch (e) {
    return errResponse(e);
  }
}

export async function PATCH(req: Request, ctx: Ctx) {
  try {
    const user = await requireWriter();
    const { id: rawId } = await ctx.params;
    const id = Number(rawId);
    if (!Number.isInteger(id)) throw new HttpError(400, "Invalid product id.");
    const body = await readJson(req);

    const updates: {
      sku?: string;
      name?: string;
      imageUrl?: string;
      cartonContains?: number;
      stockUnit?: "piece" | "carton";
    } = {};
    let imageChanged = false;

    if (body.sku !== undefined) {
      // The SKU is the product's identity: only Admin and Stock Head may
      // change it, even though other writers can edit the remaining fields.
      if (!canEditSku(user.role)) {
        throw new HttpError(403, "Only Admin and Stock Head can change a product's SKU.");
      }
      const sku = String(body.sku).trim();
      if (!sku || sku.length > 60) {
        throw new HttpError(400, "SKU is required (max 60 characters).");
      }
      const currentRows = await db
        .select({ sku: products.sku })
        .from(products)
        .where(eq(products.id, id))
        .limit(1);
      if (!currentRows[0]) throw new HttpError(404, "Product not found.");
      if (sku !== currentRows[0].sku) {
        const existing = await db
          .select({ id: products.id })
          .from(products)
          .where(eq(products.sku, sku))
          .limit(1);
        if (existing.length > 0) {
          throw new HttpError(409, `A product with SKU "${sku}" already exists.`);
        }
        updates.sku = sku;
      }
    }

    if (body.name !== undefined) {
      updates.name = String(body.name).trim().slice(0, 120);
    }
    if (body.cartonContains !== undefined) {
      const c = Number(body.cartonContains);
      if (!Number.isInteger(c) || c < 1) {
        throw new HttpError(400, "Carton Contains must be a whole number of at least 1.");
      }
      updates.cartonContains = c;
    }
    if (body.stockUnit !== undefined) {
      updates.stockUnit = parseUnit(body.stockUnit);
    }

    if (body.imageUrl !== undefined) {
      const checked = checkImageUrl(body.imageUrl);
      if (!checked.ok) throw new HttpError(400, checked.error);

      const currentRows = await db
        .select({ imageUrl: products.imageUrl })
        .from(products)
        .where(eq(products.id, id))
        .limit(1);
      if (!currentRows[0]) throw new HttpError(404, "Product not found.");

      const unchanged =
        checked.value === currentRows[0].imageUrl ||
        (isOwnStoredImageUrl(id, checked.value) && isOwnStoredImageUrl(id, currentRows[0].imageUrl));

      if (!unchanged) {
        // Uploaded photos move into the image table; links replace old uploads.
        updates.imageUrl = await applyProductImage(id, checked.value);
        imageChanged = true;
      }
    }
    if (Object.keys(updates).length === 0) {
      // Nothing actually changed (e.g. the form re-sent the existing photo).
      return Response.json({ ok: true, unchanged: true });
    }

    const updated = await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ cartonContains: products.cartonContains })
        .from(products)
        .where(eq(products.id, id))
        .limit(1)
        .for("update");
      if (!current) throw new HttpError(404, "Product not found.");

      const newPer = updates.cartonContains;
      if (newPer !== undefined && newPer !== current.cartonContains) {
        // Stock is stored in pieces; CTN is only a display value. Keep the
        // carton count and scale the pieces to the new pack size, preserving
        // any loose pieces that do not fill a carton.
        const oldPer = Math.max(current.cartonContains, 1);
        const stockRows = await tx
          .select({
            warehouseId: warehouseStock.warehouseId,
            qtyPieces: warehouseStock.qtyPieces,
          })
          .from(warehouseStock)
          .where(eq(warehouseStock.productId, id))
          .for("update");

        const recalculated = stockRows.map((row) => {
          const cartons = Math.floor(row.qtyPieces / oldPer);
          const loose = row.qtyPieces % oldPer;
          return {
            warehouseId: row.warehouseId,
            qtyPieces: cartons * newPer + loose,
          };
        });
        const totalPieces = recalculated.reduce((sum, row) => sum + row.qtyPieces, 0);
        const tooLarge =
          !Number.isSafeInteger(totalPieces) ||
          totalPieces > MAX_STOCK_PIECES ||
          recalculated.some(
            (row) => !Number.isSafeInteger(row.qtyPieces) || row.qtyPieces > MAX_STOCK_PIECES,
          );
        if (tooLarge) {
          throw new HttpError(
            400,
            "New Carton Contains makes the stock too large for StarStock's quantity limits.",
          );
        }

        for (const row of recalculated) {
          await tx
            .update(warehouseStock)
            .set({ qtyPieces: row.qtyPieces, updatedAt: new Date() })
            .where(
              and(
                eq(warehouseStock.productId, id),
                eq(warehouseStock.warehouseId, row.warehouseId),
              ),
            );
        }
      }

      let row: { id: number; imageUrl: string } | undefined;
      try {
        [row] = await tx
          .update(products)
          .set(updates)
          .where(eq(products.id, id))
          .returning({ id: products.id, imageUrl: products.imageUrl });
      } catch (error) {
        // A concurrent registration or rename can claim the SKU after the
        // pre-check; the unique constraint remains the final guard.
        if (updates.sku !== undefined && (error as { code?: string } | null)?.code === "23505") {
          throw new HttpError(409, `A product with SKU "${updates.sku}" already exists.`);
        }
        throw error;
      }
      if (!row) throw new HttpError(404, "Product not found.");
      return row;
    });
    return Response.json({
      ok: true,
      imageChanged,
      imageUrl: updated.imageUrl,
      ...(updates.sku !== undefined ? { sku: updates.sku } : {}),
    });
  } catch (e) {
    return errResponse(e);
  }
}

/**
 * Removes a product from the catalog only after confirming that it holds no
 * stock in any warehouse.
 */
export async function DELETE(_req: Request, ctx: Ctx) {
  try {
    await requireWriter();
    const { id: rawId } = await ctx.params;
    const id = Number(rawId);
    if (!Number.isInteger(id)) throw new HttpError(400, "Invalid product id.");

    const [deleted] = await deleteProducts([id]);
    if (!deleted) throw new HttpError(404, "Product not found.");
    return Response.json({ ok: true, sku: deleted.sku });
  } catch (e) {
    return errResponse(e);
  }
}
