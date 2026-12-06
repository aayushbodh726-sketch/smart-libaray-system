import { AuditLogEntry, Book, LoanRecord, ReadingGoal, WaitlistEntry } from '../types';
import { DatabaseSnapshot } from './databaseService';

export interface HealthStatus {
  ok: boolean;
  mode: 'postgres' | 'local-fallback';
  database: string;
}

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data && data.error) || `Request failed (${res.status})`);
  }
  return data as T;
}

export const apiClient = {
  async checkHealth(): Promise<HealthStatus | null> {
    try {
      const res = await fetch('/api/health');
      if (!res.ok) return null;
      return (await res.json()) as HealthStatus;
    } catch {
      return null;
    }
  },

  async getBooks(): Promise<{ books: Book[]; loans: LoanRecord[] }> {
    return requestJson<{ books: Book[]; loans: LoanRecord[] }>('/api/books');
  },

  async createBook(bookData: Partial<Book>): Promise<{ book: Book }> {
    return requestJson<{ book: Book }>('/api/books', {
      method: 'POST',
      body: JSON.stringify(bookData),
    });
  },

  async updateBook(bookId: number, bookData: Partial<Book>): Promise<{ book: Book }> {
    return requestJson<{ book: Book }>(`/api/books/${bookId}`, {
      method: 'PATCH',
      body: JSON.stringify(bookData),
    });
  },

  async deleteBook(bookId: number): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>(`/api/books/${bookId}`, {
      method: 'DELETE',
    });
  },

  async resetCatalog(): Promise<{ books: Book[]; loans: LoanRecord[] }> {
    return requestJson<{ books: Book[]; loans: LoanRecord[] }>('/api/books/reset', {
      method: 'POST',
    });
  },

  async borrowBook(
    bookId: number,
    patronName: string,
    patronId: string,
    days: number
  ): Promise<{ book: Book; loans: LoanRecord[] }> {
    return requestJson<{ book: Book; loans: LoanRecord[] }>(`/api/books/${bookId}/borrow`, {
      method: 'POST',
      body: JSON.stringify({ patronName, patronId, days }),
    });
  },

  async returnBook(bookId: number): Promise<{ book: Book; loans: LoanRecord[] }> {
    return requestJson<{ book: Book; loans: LoanRecord[] }>(`/api/books/${bookId}/return`, {
      method: 'POST',
    });
  },

  async renewBook(bookId: number): Promise<{ book: Book; loans: LoanRecord[] }> {
    return requestJson<{ book: Book; loans: LoanRecord[] }>(`/api/books/${bookId}/renew`, {
      method: 'POST',
    });
  },

  async addWaitlist(
    bookId: number,
    payload: { patronName: string; patronId: string; patronEmail?: string; notes?: string }
  ): Promise<{ entry: WaitlistEntry; book: Book }> {
    return requestJson<{ entry: WaitlistEntry; book: Book }>(`/api/books/${bookId}/waitlist`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async removeWaitlist(bookId: number, waitlistId: string): Promise<{ book: Book }> {
    return requestJson<{ book: Book }>(
      `/api/books/${bookId}/waitlist/${encodeURIComponent(waitlistId)}`,
      { method: 'DELETE' }
    );
  },

  async getGoal(monthKey: string): Promise<{ goal: ReadingGoal | null }> {
    return requestJson<{ goal: ReadingGoal | null }>(`/api/goals/${encodeURIComponent(monthKey)}`);
  },

  async saveGoal(monthKey: string, monthName: string, targetCount: number): Promise<{ goal: ReadingGoal }> {
    return requestJson<{ goal: ReadingGoal }>(`/api/goals/${encodeURIComponent(monthKey)}`, {
      method: 'PUT',
      body: JSON.stringify({ monthName, targetCount }),
    });
  },

  async getSnapshot(): Promise<DatabaseSnapshot> {
    return requestJson<DatabaseSnapshot>('/api/database/snapshot');
  },

  async syncLocal(payload: {
    books?: Book[];
    loans?: LoanRecord[];
    auditLogs?: AuditLogEntry[];
    monthlyGoal?: ReadingGoal;
  }): Promise<{ books: Book[]; loans: LoanRecord[] }> {
    return requestJson<{ books: Book[]; loans: LoanRecord[] }>('/api/database/sync-local', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async restoreSnapshot(books: Book[]): Promise<{ books: Book[]; loans: LoanRecord[] }> {
    return requestJson<{ books: Book[]; loans: LoanRecord[] }>('/api/database/restore', {
      method: 'POST',
      body: JSON.stringify({ books }),
    });
  },
};
