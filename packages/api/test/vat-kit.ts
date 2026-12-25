/**
 * Say that a company made by a test is registered for VAT, so what it sells may charge it (0083). A company
 * that signs up isn't, until someone ticks the box in Company details; most tests are about something else.
 */
export async function registerForVat(db: { query(sql: string, params: unknown[]): Promise<unknown> }, companyId: unknown): Promise<void> {
  await db.query(`update companies set vat_registered = true where id = $1::uuid`, [companyId]);
}
