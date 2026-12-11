import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { INITIAL_BOOKS } from './src/data/initialBooks';
import { AuditLogEntry, Book, LoanRecord, ReadingGoal, WaitlistEntry } from './src/types';
import {
  fetchAllBooks,
  fetchAllLoans,
  fetchAllPatrons,
  fetchAuditLogs,
  fetchReadingGoals,
  getPool,
  initializeDatabase,
  insertAuditLog,
  isDatabaseAvailable,
  isDatabaseConfigured,
  mapBookRow,
  upsertBookRow,
  upsertWaitlistRow,
} from './server/db';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: '5mb' }));

// Health endpoint for Docker & Dev Server
app.get('/api/health', async (_req, res) => {
  if (!isDatabaseConfigured()) {
    return res.json({ ok: true, mode: 'local-fallback', database: 'unconfigured' });
  }
  try {
    const db = getPool();
    await db.query('SELECT 1');
    return res.json({ ok: true, mode: 'postgres', database: 'connected' });
  } catch (err) {
    return res.status(503).json({
      ok: false,
      mode: 'postgres',
      database: 'disconnected',
      error: err instanceof Error ? err.message : 'Connection failed',
    });
  }
});

function requireDb(_req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!isDatabaseConfigured() || !isDatabaseAvailable()) {
    return res.status(503).json({
      error: 'PostgreSQL database is unavailable; using browser localStorage mode.',
      fallback: true,
    });
  }
  next();
}

// Destructive catalogue replacement is deliberately unavailable to ordinary browser sessions.
// Configure CATALOG_RESET_TOKEN on the server and send it only from a trusted admin environment.
function requireCatalogResetToken(req: express.Request, res: express.Response, next: express.NextFunction) {
  const expected = process.env.CATALOG_RESET_TOKEN;
  if (!expected) {
    return res.status(503).json({ error: 'Catalogue reset is disabled: server CATALOG_RESET_TOKEN is not configured.' });
  }
  const supplied = req.get('x-catalog-reset-token') || '';
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const suppliedBuffer = Buffer.from(supplied, 'utf8');
  if (expectedBuffer.length !== suppliedBuffer.length || !timingSafeEqual(expectedBuffer, suppliedBuffer)) {
    return res.status(401).json({ error: 'Invalid catalogue reset authorization.' });
  }
  next();
}

function parsePositiveInt(raw: string | string[] | undefined): number | null {
  const str = Array.isArray(raw) ? raw[0] : raw;
  const n = Number(str);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function paramStr(raw: string | string[] | undefined): string {
  return Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
}

// ============================================================================
// BOOKS & CATALOG ROUTES
// ============================================================================
app.get('/api/books', requireDb, async (_req, res) => {
  try {
    const db = getPool();
    const [books, loans] = await Promise.all([fetchAllBooks(db), fetchAllLoans(db)]);
    return res.json({ books, loans });
  } catch (err) {
    console.error('[GET /api/books]', err);
    return res.status(500).json({ error: 'Failed to load catalog from PostgreSQL' });
  }
});

app.post('/api/books', requireDb, async (req, res) => {
  const body = req.body as Partial<Book>;
  if (!body || typeof body.title !== 'string' || !body.title.trim()) {
    return res.status(400).json({ error: 'Book title is required' });
  }

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const acquiredDate = body.acquiredDate || new Date().toISOString().split('T')[0];

    const insertRes = await client.query<{ id: number }>(
      `INSERT INTO books (
        title, author, genre, call_number, isbn, year, pages, description, shelf_location,
        is_out, times_borrowed, is_new_arrival, acquired_date, condition, supplier
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE, 0, $10, $11, $12, $13)
      RETURNING id`,
      [
        body.title.trim(),
        (body.author || 'Unknown Author').trim(),
        (body.genre || 'General').trim(),
        (body.call || 'Z100 .A1').trim(),
        body.isbn?.trim() || null,
        body.year ?? null,
        body.pages ?? null,
        body.description?.trim() || null,
        (body.shelfLocation || 'Stack 1A · Shelf 1').trim(),
        body.isNewArrival ?? true,
        acquiredDate,
        body.condition || 'Mint / Brand New',
        body.supplier?.trim() || 'Campus Stacks Intake',
      ]
    );

    const newId = insertRes.rows[0].id;
    await insertAuditLog(
      client,
      'BOOK_ADDED',
      `Cataloged "${body.title.trim()}" by ${(body.author || 'Unknown Author').trim()} into ${(body.shelfLocation || 'Stack 1A · Shelf 1').trim()}.`,
      newId
    );
    await client.query('COMMIT');

    const books = await fetchAllBooks(db);
    const created = books.find((b) => b.id === newId);
    return res.status(201).json({ book: created });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[POST /api/books]', err);
    return res.status(500).json({ error: 'Failed to create book' });
  } finally {
    client.release();
  }
});

app.patch('/api/books/:id', requireDb, async (req, res) => {
  const bookId = parsePositiveInt(req.params.id);
  if (!bookId) return res.status(400).json({ error: 'Invalid book ID' });

  const body = req.body as Partial<Book>;
  const db = getPool();
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    const existingRes = await client.query('SELECT * FROM books WHERE id = $1', [bookId]);
    if (existingRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Book not found' });
    }

    const row = existingRes.rows[0];
    await client.query(
      `UPDATE books SET
        title = $1,
        author = $2,
        genre = $3,
        call_number = $4,
        isbn = $5,
        year = $6,
        pages = $7,
        description = $8,
        shelf_location = $9,
        is_new_arrival = $10,
        acquired_date = $11,
        condition = $12,
        supplier = $13,
        updated_at = NOW()
      WHERE id = $14`,
      [
        body.title !== undefined ? body.title : row.title,
        body.author !== undefined ? body.author : row.author,
        body.genre !== undefined ? body.genre : row.genre,
        body.call !== undefined ? body.call : row.call_number,
        body.isbn !== undefined ? body.isbn || null : row.isbn,
        body.year !== undefined ? body.year : row.year,
        body.pages !== undefined ? body.pages : row.pages,
        body.description !== undefined ? body.description || null : row.description,
        body.shelfLocation !== undefined ? body.shelfLocation : row.shelf_location,
        body.isNewArrival !== undefined ? Boolean(body.isNewArrival) : row.is_new_arrival,
        body.acquiredDate !== undefined ? body.acquiredDate || null : row.acquired_date,
        body.condition !== undefined ? body.condition : row.condition,
        body.supplier !== undefined ? body.supplier || null : row.supplier,
        bookId,
      ]
    );

    await insertAuditLog(
      client,
      'BOOK_EDITED',
      `Updated catalog record for "${body.title || row.title}".`,
      bookId
    );
    await client.query('COMMIT');

    const books = await fetchAllBooks(db);
    return res.json({ book: books.find((b) => b.id === bookId) });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[PATCH /api/books/:id]', err);
    return res.status(500).json({ error: 'Failed to update book' });
  } finally {
    client.release();
  }
});

app.delete('/api/books/:id', requireDb, async (req, res) => {
  const bookId = parsePositiveInt(req.params.id);
  if (!bookId) return res.status(400).json({ error: 'Invalid book ID' });

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const existingRes = await client.query<{ title: string }>('SELECT title FROM books WHERE id = $1', [bookId]);
    if (existingRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Book not found' });
    }
    const title = existingRes.rows[0].title;

    // Close active loan in history instead of deleting loan history
    await client.query(
      `UPDATE loans SET status = 'returned', returned_date = COALESCE(returned_date, CURRENT_DATE)
       WHERE book_id = $1 AND status IN ('active', 'overdue')`,
      [bookId]
    );

    await client.query('DELETE FROM books WHERE id = $1', [bookId]);
    await insertAuditLog(client, 'BOOK_EDITED', `Uncataloged book #${bookId} (${title}).`, bookId);
    await client.query('COMMIT');
    return res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[DELETE /api/books/:id]', err);
    return res.status(500).json({ error: 'Failed to delete book' });
  } finally {
    client.release();
  }
});

app.post('/api/books/reset', requireDb, requireCatalogResetToken, async (_req, res) => {
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE loans SET status = 'returned', returned_date = COALESCE(returned_date, CURRENT_DATE)
       WHERE status IN ('active', 'overdue')`
    );
    await client.query('DELETE FROM waitlist_entries');
    await client.query('DELETE FROM books');
    for (const b of INITIAL_BOOKS) {
      await upsertBookRow(client, b);
      if (b.waitlist) for (const w of b.waitlist) await upsertWaitlistRow(client, b.id, b.title, w);
    }
    await client.query(`
      SELECT setval(pg_get_serial_sequence('books', 'id'), COALESCE((SELECT MAX(id) FROM books), 1), true);
    `);
    await insertAuditLog(client, 'DB_RESTORED', `Replaced catalogue with ${INITIAL_BOOKS.length} published book records; previous loan history retained.`);
    await client.query('COMMIT');
    const [books, loans] = await Promise.all([fetchAllBooks(db), fetchAllLoans(db)]);
    return res.json({ books, loans });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[POST /api/books/reset]', err);
    return res.status(500).json({ error: 'Failed to reset catalog' });
  } finally {
    client.release();
  }
});

// ============================================================================
// CIRCULATION: BORROW / RETURN / RENEW
// ============================================================================
app.post('/api/books/:id/borrow', requireDb, async (req, res) => {
  const bookId = parsePositiveInt(req.params.id);
  if (!bookId) return res.status(400).json({ error: 'Invalid book ID' });

  const { patronName, patronId, days } = req.body as {
    patronName?: string;
    patronId?: string;
    days?: number;
  };
  if (!patronName || !patronName.trim() || !patronId || !patronId.trim()) {
    return res.status(400).json({ error: 'patronName and patronId are required' });
  }

  const duration = Math.max(1, Math.min(90, Number(days) || 14));
  const now = new Date();
  const due = new Date(now);
  due.setDate(due.getDate() + duration);
  const borrowedDateIso = now.toISOString().split('T')[0];
  const dueDateIso = due.toISOString().split('T')[0];
  const dueDisplay = due.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });

  const cleanPatronName = patronName.trim();
  const cleanPatronId = patronId.trim();
  const role = cleanPatronId.toUpperCase().startsWith('FAC')
    ? 'Faculty'
    : cleanPatronId.toUpperCase().startsWith('LIB')
    ? 'Librarian'
    : 'Student';

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const existingRes = await client.query<{ title: string; is_out: boolean }>(
      'SELECT title, is_out FROM books WHERE id = $1 FOR UPDATE',
      [bookId]
    );
    if (existingRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Book not found' });
    }
    if (existingRes.rows[0].is_out) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Book is already checked out' });
    }

    const bookTitle = existingRes.rows[0].title;

    await client.query(
      `INSERT INTO patrons (id, name, role, books_borrowed_total, first_active_date, last_active_date)
       VALUES ($1, $2, $3, 1, $4, $4)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         books_borrowed_total = patrons.books_borrowed_total + 1,
         last_active_date = EXCLUDED.last_active_date`,
      [cleanPatronId, cleanPatronName, role, borrowedDateIso]
    );

    await client.query(
      `UPDATE books SET
        is_out = TRUE,
        borrower = $1,
        borrower_id = $2,
        borrowed_date = $3,
        due_display = $4,
        due_date_iso = $5,
        times_borrowed = times_borrowed + 1,
        updated_at = NOW()
      WHERE id = $6`,
      [cleanPatronName, cleanPatronId, borrowedDateIso, dueDisplay, dueDateIso, bookId]
    );

    const loanId = `loan-${Date.now()}-${bookId}`;
    await client.query(
      `INSERT INTO loans (id, book_id, book_title, patron_id, patron_name, borrowed_date, due_date, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active')`,
      [loanId, bookId, bookTitle, cleanPatronId, cleanPatronName, borrowedDateIso, dueDateIso]
    );

    await insertAuditLog(
      client,
      'LOAN_ISSUED',
      `Issued loan for "${bookTitle}" to ${cleanPatronName} (${cleanPatronId}).`,
      bookId
    );
    await client.query('COMMIT');

    const [books, loans] = await Promise.all([fetchAllBooks(db), fetchAllLoans(db)]);
    return res.json({ book: books.find((b) => b.id === bookId), loans });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[POST /api/books/:id/borrow]', err);
    return res.status(500).json({ error: 'Failed to issue loan' });
  } finally {
    client.release();
  }
});

app.post('/api/books/:id/return', requireDb, async (req, res) => {
  const bookId = parsePositiveInt(req.params.id);
  if (!bookId) return res.status(400).json({ error: 'Invalid book ID' });

  const todayIso = new Date().toISOString().split('T')[0];
  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const existingRes = await client.query<{ title: string }>('SELECT title FROM books WHERE id = $1 FOR UPDATE', [bookId]);
    if (existingRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Book not found' });
    }
    const bookTitle = existingRes.rows[0].title;

    await client.query(
      `UPDATE books SET
        is_out = FALSE,
        borrower = NULL,
        borrower_id = NULL,
        borrowed_date = NULL,
        due_display = NULL,
        due_date_iso = NULL,
        updated_at = NOW()
      WHERE id = $1`,
      [bookId]
    );

    // Preserve loan history: mark active loan returned rather than deleting
    await client.query(
      `UPDATE loans SET status = 'returned', returned_date = $1
       WHERE book_id = $2 AND status IN ('active', 'overdue')`,
      [todayIso, bookId]
    );

    await insertAuditLog(client, 'BOOK_RETURNED', `Checked in "${bookTitle}". Returned to shelf.`, bookId);
    await client.query('COMMIT');

    const [books, loans] = await Promise.all([fetchAllBooks(db), fetchAllLoans(db)]);
    return res.json({ book: books.find((b) => b.id === bookId), loans });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[POST /api/books/:id/return]', err);
    return res.status(500).json({ error: 'Failed to return book' });
  } finally {
    client.release();
  }
});

app.post('/api/books/:id/renew', requireDb, async (req, res) => {
  const bookId = parsePositiveInt(req.params.id);
  if (!bookId) return res.status(400).json({ error: 'Invalid book ID' });

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const existingRes = await client.query<{ title: string; is_out: boolean; due_date_iso: string | null }>(
      'SELECT title, is_out, due_date_iso FROM books WHERE id = $1 FOR UPDATE',
      [bookId]
    );
    if (existingRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Book not found' });
    }
    if (!existingRes.rows[0].is_out) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Book is not currently checked out' });
    }

    const baseDate = existingRes.rows[0].due_date_iso
      ? new Date(existingRes.rows[0].due_date_iso)
      : new Date();
    baseDate.setDate(baseDate.getDate() + 14);
    const newDueIso = baseDate.toISOString().split('T')[0];
    const newDueDisplay = baseDate.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });

    await client.query(
      `UPDATE books SET due_display = $1, due_date_iso = $2, updated_at = NOW() WHERE id = $3`,
      [newDueDisplay, newDueIso, bookId]
    );
    await client.query(
      `UPDATE loans SET due_date = $1, status = 'active'
       WHERE book_id = $2 AND status IN ('active', 'overdue')`,
      [newDueIso, bookId]
    );

    await insertAuditLog(
      client,
      'LOAN_ISSUED',
      `Renewed loan for "${existingRes.rows[0].title}". New due date: ${newDueDisplay}.`,
      bookId
    );
    await client.query('COMMIT');

    const [books, loans] = await Promise.all([fetchAllBooks(db), fetchAllLoans(db)]);
    return res.json({ book: books.find((b) => b.id === bookId), loans });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[POST /api/books/:id/renew]', err);
    return res.status(500).json({ error: 'Failed to renew loan' });
  } finally {
    client.release();
  }
});

// ============================================================================
// WAITLIST ROUTES
// ============================================================================
app.post('/api/books/:id/waitlist', requireDb, async (req, res) => {
  const bookId = parsePositiveInt(req.params.id);
  if (!bookId) return res.status(400).json({ error: 'Invalid book ID' });

  const { patronName, patronId, patronEmail, notes } = req.body as Partial<WaitlistEntry>;
  if (!patronName || !patronName.trim() || !patronId || !patronId.trim()) {
    return res.status(400).json({ error: 'patronName and patronId are required' });
  }

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const bookRes = await client.query<{ title: string }>('SELECT title FROM books WHERE id = $1', [bookId]);
    if (bookRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Book not found' });
    }

    const entry: WaitlistEntry = {
      id: `wl-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      bookId,
      bookTitle: bookRes.rows[0].title,
      patronName: patronName.trim(),
      patronId: patronId.trim(),
      patronEmail: patronEmail?.trim() || undefined,
      notes: notes?.trim() || undefined,
      dateAdded: new Date().toISOString().split('T')[0],
      status: 'waiting',
    };

    await upsertWaitlistRow(client, bookId, bookRes.rows[0].title, entry);
    await insertAuditLog(
      client,
      'WAITLIST_ADDED',
      `Added ${entry.patronName} to waitlist queue for Book #${bookId}.`,
      bookId
    );
    await client.query('COMMIT');

    const books = await fetchAllBooks(db);
    return res.status(201).json({ entry, book: books.find((b) => b.id === bookId) });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[POST /api/books/:id/waitlist]', err);
    return res.status(500).json({ error: 'Failed to add waitlist entry' });
  } finally {
    client.release();
  }
});

app.delete('/api/books/:id/waitlist/:waitlistId', requireDb, async (req, res) => {
  const bookId = parsePositiveInt(req.params.id);
  const waitlistId = paramStr(req.params.waitlistId);
  if (!bookId || !waitlistId) return res.status(400).json({ error: 'Invalid waitlist parameters' });

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM waitlist_entries WHERE id = $1 AND book_id = $2', [waitlistId, bookId]);
    await insertAuditLog(
      client,
      'WAITLIST_REMOVED',
      `Removed waitlist entry ${waitlistId} from Book #${bookId}.`,
      bookId
    );
    await client.query('COMMIT');

    const books = await fetchAllBooks(db);
    return res.json({ book: books.find((b) => b.id === bookId) });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[DELETE /api/books/:id/waitlist/:waitlistId]', err);
    return res.status(500).json({ error: 'Failed to remove waitlist entry' });
  } finally {
    client.release();
  }
});

// ============================================================================
// READING GOALS & DATABASE SNAPSHOT / MIGRATION ROUTES
// ============================================================================
app.get('/api/goals/:monthKey', requireDb, async (req, res) => {
  const monthKey = paramStr(req.params.monthKey);
  try {
    const db = getPool();
    const result = await db.query<{ month_key: string; month_name: string; target_count: number }>(
      'SELECT month_key, month_name, target_count FROM reading_goals WHERE month_key = $1',
      [monthKey]
    );
    if (result.rowCount === 0) {
      return res.json({ goal: null });
    }
    const r = result.rows[0];
    return res.json({
      goal: { monthKey: r.month_key, monthName: r.month_name, targetCount: r.target_count } satisfies ReadingGoal,
    });
  } catch (err) {
    console.error('[GET /api/goals/:monthKey]', err);
    return res.status(500).json({ error: 'Failed to load reading goal' });
  }
});

app.put('/api/goals/:monthKey', requireDb, async (req, res) => {
  const monthKey = paramStr(req.params.monthKey);
  const targetCount = Math.max(1, Math.min(100, Number(req.body?.targetCount) || 10));
  const monthName =
    typeof req.body?.monthName === 'string' && req.body.monthName.trim()
      ? req.body.monthName.trim()
      : monthKey;

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO reading_goals (month_key, month_name, target_count, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (month_key) DO UPDATE SET
         month_name = EXCLUDED.month_name,
         target_count = EXCLUDED.target_count,
         updated_at = NOW()`,
      [monthKey, monthName, targetCount]
    );
    await insertAuditLog(client, 'GOAL_UPDATED', `Updated monthly reading target for ${monthName} to ${targetCount} books.`);
    await client.query('COMMIT');
    return res.json({ goal: { monthKey, monthName, targetCount } });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[PUT /api/goals/:monthKey]', err);
    return res.status(500).json({ error: 'Failed to save reading goal' });
  } finally {
    client.release();
  }
});

app.get('/api/database/snapshot', requireDb, async (_req, res) => {
  try {
    const db = getPool();
    const [books, loans, patrons, readingGoals, auditLogs] = await Promise.all([
      fetchAllBooks(db),
      fetchAllLoans(db),
      fetchAllPatrons(db),
      fetchReadingGoals(db),
      fetchAuditLogs(db),
    ]);

    const waitlists: WaitlistEntry[] = [];
    for (const b of books) {
      if (b.waitlist) waitlists.push(...b.waitlist);
    }

    const activeLoansCount = books.filter((b) => b.out).length;
    const overdueCount = books.filter((b) => {
      if (!b.out || !b.dueDateIso) return false;
      return new Date(b.dueDateIso).getTime() < new Date().setHours(0, 0, 0, 0);
    }).length;
    const totalCirculationCount = books.reduce((acc, b) => acc + (b.timesBorrowed || 0), 0);

    const payload = {
      books,
      loans,
      waitlists,
      patrons,
      reading_goals: readingGoals,
      audit_logs: auditLogs,
    };
    const estimatedStorageBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');

    return res.json({
      version: '3.0.0-postgres',
      timestamp: new Date().toISOString(),
      tables: payload,
      metrics: {
        totalRecords:
          books.length + loans.length + waitlists.length + patrons.length + readingGoals.length + auditLogs.length,
        totalUniqueUsers: patrons.length,
        totalCirculationCount,
        activeLoansCount,
        overdueCount,
        waitlistCount: waitlists.length,
        estimatedStorageBytes,
      },
    });
  } catch (err) {
    console.error('[GET /api/database/snapshot]', err);
    return res.status(500).json({ error: 'Failed to build database snapshot' });
  }
});

// Merge existing browser localStorage records into PostgreSQL without deleting loan history
app.post('/api/database/sync-local', requireDb, async (req, res) => {
  const { books, loans, auditLogs, monthlyGoal } = req.body as {
    books?: Book[];
    loans?: LoanRecord[];
    auditLogs?: AuditLogEntry[];
    monthlyGoal?: ReadingGoal;
  };

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');

    if (Array.isArray(books)) {
      for (const b of books) {
        if (!b || typeof b.id !== 'number' || !b.title) continue;
        await upsertBookRow(client, b);
        if (Array.isArray(b.waitlist)) {
          for (const w of b.waitlist) {
            await upsertWaitlistRow(client, b.id, b.title, w);
          }
        }
        // Preserve active checkout in loans ledger if not already recorded
        if (b.out && b.borrower) {
          const borrowedDate = b.borrowedDate || new Date().toISOString().split('T')[0];
          const dueDate = b.dueDateIso || borrowedDate;
          if (b.borrowerId) {
            await client.query(
              `INSERT INTO patrons (id, name, role, books_borrowed_total, first_active_date, last_active_date)
               VALUES ($1, $2, $3, 1, $4, $4)
               ON CONFLICT (id) DO NOTHING`,
              [b.borrowerId, b.borrower, b.borrowerId.startsWith('FAC') ? 'Faculty' : 'Student', borrowedDate]
            );
          }
          await client.query(
            `INSERT INTO loans (id, book_id, book_title, patron_id, patron_name, borrowed_date, due_date, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (id) DO NOTHING`,
            [
              `loan-sync-${b.id}-${borrowedDate}`,
              b.id,
              b.title,
              b.borrowerId || null,
              b.borrower,
              borrowedDate,
              dueDate,
              new Date(dueDate).getTime() < new Date().setHours(0, 0, 0, 0) ? 'overdue' : 'active',
            ]
          );
        }
      }
    }

    if (Array.isArray(loans)) {
      for (const l of loans) {
        if (!l || !l.id || !l.bookTitle) continue;
        await client.query(
          `INSERT INTO loans (id, book_id, book_title, patron_id, patron_name, borrowed_date, due_date, returned_date, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO NOTHING`,
          [
            l.id,
            l.bookId || null,
            l.bookTitle,
            l.patronId || null,
            l.patronName,
            l.borrowedDate,
            l.dueDate,
            l.returnedDate || null,
            l.status || 'active',
          ]
        );
      }
    }

    if (Array.isArray(auditLogs)) {
      for (const a of auditLogs) {
        if (!a || !a.id || !a.details) continue;
        await client.query(
          `INSERT INTO audit_logs (id, timestamp, action, details, entity_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id) DO NOTHING`,
          [a.id, a.timestamp || new Date().toISOString(), a.action, a.details, a.entityId ? String(a.entityId) : null]
        );
      }
    }

    if (monthlyGoal && monthlyGoal.monthKey) {
      await client.query(
        `INSERT INTO reading_goals (month_key, month_name, target_count)
         VALUES ($1, $2, $3)
         ON CONFLICT (month_key) DO UPDATE SET target_count = EXCLUDED.target_count`,
        [monthlyGoal.monthKey, monthlyGoal.monthName || monthlyGoal.monthKey, Math.max(1, Math.min(100, monthlyGoal.targetCount || 10))]
      );
    }

    await client.query(`
      SELECT setval(pg_get_serial_sequence('books', 'id'), COALESCE((SELECT MAX(id) FROM books), 1), true);
    `);

    await client.query('COMMIT');
    const [mergedBooks, mergedLoans] = await Promise.all([fetchAllBooks(db), fetchAllLoans(db)]);
    return res.json({ books: mergedBooks, loans: mergedLoans });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[POST /api/database/sync-local]', err);
    return res.status(500).json({ error: 'Failed to synchronize local records' });
  } finally {
    client.release();
  }
});

app.post('/api/database/restore', requireDb, async (req, res) => {
  const { books } = req.body as { books?: Book[] };
  if (!Array.isArray(books)) {
    return res.status(400).json({ error: 'Invalid restore payload: books array required' });
  }

  const db = getPool();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    for (const b of books) {
      await upsertBookRow(client, b);
      if (Array.isArray(b.waitlist)) {
        for (const w of b.waitlist) {
          await upsertWaitlistRow(client, b.id, b.title, w);
        }
      }
    }
    await client.query(`
      SELECT setval(pg_get_serial_sequence('books', 'id'), COALESCE((SELECT MAX(id) FROM books), 1), true);
    `);
    await insertAuditLog(client, 'DB_RESTORED', `Restored ${books.length} books from JSON backup (loan history preserved).`);
    await client.query('COMMIT');

    const [updatedBooks, updatedLoans] = await Promise.all([fetchAllBooks(db), fetchAllLoans(db)]);
    return res.json({ books: updatedBooks, loans: updatedLoans });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[POST /api/database/restore]', err);
    return res.status(500).json({ error: 'Failed to restore database snapshot' });
  } finally {
    client.release();
  }
});

// ============================================================================
// SERVER BOOTSTRAP (Vite Dev Middleware or API-only Production Container)
// ============================================================================
async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const serveStatic = process.env.SERVE_STATIC === 'true';
  const port = Number(process.env.PORT || (isProd && !serveStatic ? 4000 : 3000));

  await initializeDatabase();

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (serveStatic) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`[Stackline Server] Listening on http://0.0.0.0:${port} (db=${isDatabaseAvailable() ? 'postgresql' : 'localStorage-fallback'})`);
  });
}

startServer().catch((err) => {
  console.error('[Stackline Server Fatal]', err);
  process.exit(1);
});
