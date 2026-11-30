import { createTestPostgresClient } from './postgres-client';

/** Simule une ligne historique corrompue pour tester les gardes de reprise de stock. */
export async function insertLegacyInvalidOrderLine(
  merchantId: string,
  orderId: string,
  productId: string,
  qty: number,
): Promise<string> {
  const db = createTestPostgresClient(
    process.env.SUPABASE_DB_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54322/postgres',
  );
  await db.connect();
  try {
    await db.query('begin');
    // Bypass limited to this disposable local session and this synthetic row.
    await db.query('set local session_replication_role = replica');
    const inserted = await db.query(
      `insert into public.order_line
        (merchant_account_id, shop_id, order_id, product_id, raw_title, qty, match_status)
       select $1, shop_id, id, $3, 'Legacy fixture', $4, 'matched'
       from public.orders where id = $2 and merchant_account_id = $1 returning id`,
      [merchantId, orderId, productId, qty],
    );
    if (inserted.rowCount !== 1) throw new Error('legacy fixture order not found');
    await db.query('commit');
    return inserted.rows[0].id as string;
  } catch (error) {
    await db.query('rollback');
    throw error;
  } finally {
    await db.end();
  }
}
