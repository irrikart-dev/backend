import { prisma } from '../../config/db.js';

// GST invoice series: IRK/<financial year>/<4-digit running number>, e.g. IRK/26-27/0001.
// The running number restarts each Indian financial year (1 April – 31 March, IST).

const IST_OFFSET_MS = 330 * 60 * 1000;

/** "26-27" for any date from 1 Apr 2026 to 31 Mar 2027 (Indian time). */
export function financialYear(date = new Date()) {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const start = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  const yy = (y) => String(y % 100).padStart(2, '0');
  return `${yy(start)}-${yy(start + 1)}`;
}

export const formatInvoiceNumber = (fy, n) => `IRK/${fy}/${String(n).padStart(4, '0')}`;

/**
 * Gives a confirmed order its invoice number, once. Locks the order row so two
 * concurrent confirmations (payment webhook + app poll) can't both take a number,
 * and bumps the year's counter with a single upsert so numbers never repeat.
 * Pass the caller's transaction to number the order inside it.
 */
export async function assignInvoiceNumber(orderId, client) {
  const run = async (tx) => {
    const [row] = await tx.$queryRaw`SELECT "invoiceNumber" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
    if (!row) return null;
    if (row.invoiceNumber) return row.invoiceNumber;
    const fy = financialYear();
    const [{ last }] = await tx.$queryRaw`
      INSERT INTO "InvoiceCounter" ("fy", "last") VALUES (${fy}, 1)
      ON CONFLICT ("fy") DO UPDATE SET "last" = "InvoiceCounter"."last" + 1
      RETURNING "last"`;
    const invoiceNumber = formatInvoiceNumber(fy, Number(last));
    await tx.order.update({ where: { id: orderId }, data: { invoiceNumber } });
    return invoiceNumber;
  };
  return client ? run(client) : prisma.$transaction(run);
}
