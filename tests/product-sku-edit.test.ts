import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import EmbeddedPostgres from "embedded-postgres";
import { Client } from "pg";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { canEditSku, ROLES, type Role } from "@/lib/roles";

let activeCookieToken: string | undefined;

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "ss_session" && activeCookieToken
        ? { name: "ss_session", value: activeCookieToken }
        : undefined,
    set: () => {},
  }),
}));

let embedded: EmbeddedPostgres;
let control: Client;
let db: typeof import("@/db").db;
let pool: typeof import("@/db").pool;
let schema: typeof import("@/db/schema");
let productsRoute: typeof import("@/app/api/products/route");
let productDetailRoute: typeof import("@/app/api/products/[id]/route");

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("No test port available.");
  }
  const port = address.port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

beforeAll(async () => {
  const dataDirectory = path.join(
    tmpdir(),
    `starstock-sku-edit-test-${process.pid}-${randomUUID().slice(0, 8)}`,
  );
  const port = await availablePort();
  embedded = new EmbeddedPostgres({
    databaseDir: dataDirectory,
    user: "postgres",
    password: "test-only-password",
    port,
    persistent: false,
    onLog: () => {},
  });
  await embedded.initialise();
  await embedded.start();
  await embedded.createDatabase("starstock_sku_edit_test");

  const connectionString = `postgresql://postgres:test-only-password@127.0.0.1:${port}/starstock_sku_edit_test`;
  process.env.DATABASE_URL = connectionString;

  control = new Client({ connectionString });
  await control.connect();
  const baseSchema = await readFile(
    path.join(process.cwd(), "tests/fixtures/pre-migration-schema.sql"),
    "utf8",
  );
  await control.query(baseSchema);
  await control.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token text PRIMARY KEY,
      user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const dbModule = await import("@/db");
  db = dbModule.db;
  pool = dbModule.pool;
  schema = await import("@/db/schema");
  productsRoute = await import("@/app/api/products/route");
  productDetailRoute = await import("@/app/api/products/[id]/route");
});

afterAll(async () => {
  activeCookieToken = undefined;
  if (pool) await pool.end();
  if (control) await control.end();
  if (embedded) await embedded.stop();
});

async function createUserWithSession(role: Role) {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await db
    .insert(schema.users)
    .values({
      username: `user-${role}-${suffix}`,
      displayName: `User ${role} ${suffix}`,
      passwordHash: "unused",
      role,
    })
    .returning();
  const token = randomBytes(24).toString("hex");
  await db.insert(schema.sessions).values({
    token,
    userId: user.id,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return { user, token };
}

async function createWarehouse(label: string) {
  const [wh] = await db
    .insert(schema.warehouses)
    .values({ name: `${label} ${randomUUID().slice(0, 6)}` })
    .returning();
  return wh;
}

/** Lists a product through the real POST endpoint (also bootstraps the schema). */
async function createProduct(token: string, sku: string, warehouseId: number, openingQty = 12) {
  activeCookieToken = token;
  const res = await productsRoute.POST(
    new Request("http://starstock.test/api/products", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sku,
        name: `Product ${sku}`,
        imageUrl: "",
        stockUnit: "piece",
        cartonContains: 1,
        openingQty,
        warehouseId,
      }),
    }),
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { productId: number };
  return body.productId;
}

function patchProduct(id: number, body: Record<string, unknown>) {
  return productDetailRoute.PATCH(
    new Request(`http://starstock.test/api/products/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: String(id) }) },
  );
}

async function productById(id: number) {
  const [row] = await db
    .select()
    .from(schema.products)
    .where(eq(schema.products.id, id));
  return row;
}

describe("SKU editing is restricted to Admin and Stock Head", () => {
  test("canEditSku allows only admin and stock_head", () => {
    expect(ROLES.filter((role) => canEditSku(role))).toEqual(["admin", "stock_head"]);
  });

  test("admin can change the SKU and stock/history stay attached to the product", async () => {
    const { token } = await createUserWithSession("admin");
    const wh = await createWarehouse("Surat Hub");
    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const productId = await createProduct(token, `SKU-ADM-${suffix}`, wh.id, 12);

    activeCookieToken = token;
    const newSku = `SKU-ADM-NEW-${suffix}`;
    const res = await patchProduct(productId, { sku: newSku, name: "Renamed product" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; sku?: string };
    expect(body).toMatchObject({ ok: true, sku: newSku });

    // Same product row (id unchanged) now carries the new SKU and name.
    const row = await productById(productId);
    expect(row.sku).toBe(newSku);
    expect(row.name).toBe("Renamed product");

    // Stock and transaction history remain attached to the same product id.
    const stockRows = await db
      .select()
      .from(schema.warehouseStock)
      .where(eq(schema.warehouseStock.productId, productId));
    expect(stockRows).toEqual([
      expect.objectContaining({ warehouseId: wh.id, qtyPieces: 12 }),
    ]);
    const txRows = await db
      .select()
      .from(schema.transactions)
      .where(eq(schema.transactions.productId, productId));
    expect(txRows.length).toBeGreaterThan(0);

    // The detail endpoint reports the new SKU.
    const detailRes = await productDetailRoute.GET(
      new Request(`http://starstock.test/api/products/${productId}`),
      { params: Promise.resolve({ id: String(productId) }) },
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { product: { sku: string } };
    expect(detail.product.sku).toBe(newSku);
  });

  test("stock_head can change the SKU (trimmed before saving)", async () => {
    const { token } = await createUserWithSession("stock_head");
    const wh = await createWarehouse("Mumbai Hub");
    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const productId = await createProduct(token, `SKU-HEAD-${suffix}`, wh.id);

    activeCookieToken = token;
    const res = await patchProduct(productId, { sku: `  SKU-HEAD-NEW-${suffix}  ` });
    expect(res.status).toBe(200);
    const row = await productById(productId);
    expect(row.sku).toBe(`SKU-HEAD-NEW-${suffix}`);
  });

  test("stock_boy cannot change the SKU but can still edit other fields", async () => {
    const { token: adminToken } = await createUserWithSession("admin");
    const { token: boyToken } = await createUserWithSession("stock_boy");
    const wh = await createWarehouse("Depot");
    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const originalSku = `SKU-BOY-${suffix}`;
    const productId = await createProduct(adminToken, originalSku, wh.id);

    activeCookieToken = boyToken;
    const denied = await patchProduct(productId, { sku: `SKU-BOY-HACK-${suffix}` });
    expect(denied.status).toBe(403);
    const deniedBody = (await denied.json()) as { error: string };
    expect(deniedBody.error).toMatch(/Admin and Stock Head/i);
    expect((await productById(productId)).sku).toBe(originalSku);

    // Even re-sending the current SKU is rejected for non-privileged writers.
    const deniedSame = await patchProduct(productId, { sku: originalSku, name: "Nope" });
    expect(deniedSame.status).toBe(403);
    expect((await productById(productId)).name).toBe(`Product ${originalSku}`);

    // Other product edits remain available to stock_boy.
    const allowed = await patchProduct(productId, { name: "Updated by stock boy" });
    expect(allowed.status).toBe(200);
    const row = await productById(productId);
    expect(row.name).toBe("Updated by stock boy");
    expect(row.sku).toBe(originalSku);
  });

  test("member (read-only) cannot change the SKU or anything else", async () => {
    const { token: adminToken } = await createUserWithSession("admin");
    const { token: memberToken } = await createUserWithSession("member");
    const wh = await createWarehouse("Read-only Depot");
    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const originalSku = `SKU-MEM-${suffix}`;
    const productId = await createProduct(adminToken, originalSku, wh.id);

    activeCookieToken = memberToken;
    const res = await patchProduct(productId, { sku: `SKU-MEM-HACK-${suffix}` });
    expect(res.status).toBe(403);
    expect((await productById(productId)).sku).toBe(originalSku);
  });

  test("unauthenticated SKU changes are rejected", async () => {
    const { token } = await createUserWithSession("admin");
    const wh = await createWarehouse("Anon Depot");
    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const productId = await createProduct(token, `SKU-ANON-${suffix}`, wh.id);

    activeCookieToken = undefined;
    const res = await patchProduct(productId, { sku: "WHATEVER" });
    expect(res.status).toBe(401);
  });

  test("rejects duplicate, empty and oversized SKUs without touching the product", async () => {
    const { token } = await createUserWithSession("admin");
    const wh = await createWarehouse("Validation Depot");
    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const skuA = `SKU-DUP-A-${suffix}`;
    const skuB = `SKU-DUP-B-${suffix}`;
    const idA = await createProduct(token, skuA, wh.id);
    await createProduct(token, skuB, wh.id);

    activeCookieToken = token;
    const duplicate = await patchProduct(idA, { sku: skuB });
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as { error: string }).error).toContain(skuB);

    const empty = await patchProduct(idA, { sku: "   " });
    expect(empty.status).toBe(400);

    const oversized = await patchProduct(idA, { sku: "X".repeat(61) });
    expect(oversized.status).toBe(400);

    expect((await productById(idA)).sku).toBe(skuA);
  });

  test("re-sending the unchanged SKU is a no-op and combines with other edits", async () => {
    const { token } = await createUserWithSession("admin");
    const wh = await createWarehouse("No-op Depot");
    const suffix = randomUUID().slice(0, 6).toUpperCase();
    const sku = `SKU-SAME-${suffix}`;
    const productId = await createProduct(token, sku, wh.id);

    activeCookieToken = token;
    const noOp = await patchProduct(productId, { sku });
    expect(noOp.status).toBe(200);
    expect((await noOp.json()) as { unchanged?: boolean }).toMatchObject({
      ok: true,
      unchanged: true,
    });

    const combined = await patchProduct(productId, { sku, name: "Same SKU, new name" });
    expect(combined.status).toBe(200);
    const row = await productById(productId);
    expect(row.sku).toBe(sku);
    expect(row.name).toBe("Same SKU, new name");
  });
});
