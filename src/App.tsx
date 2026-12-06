import React, { useState, useEffect, useMemo } from 'react';
import { Book, LoanRecord, ViewMode, AvailabilityFilter, SortOption, WaitlistEntry } from './types';
import { INITIAL_BOOKS } from './data/initialBooks';
import { isOverdue, isDueSoon, exportCatalogToCsv } from './utils/libraryUtils';
import { Header } from './components/Header';
import { StatsBar } from './components/StatsBar';
import { BookshelfView } from './components/BookshelfView';
import { CatalogGridView } from './components/CatalogGridView';
import { LoansTable } from './components/LoansTable';
import { AnalyticsView } from './components/AnalyticsView';
import { BookDetailModal } from './components/BookDetailModal';
import { CheckoutModal } from './components/CheckoutModal';
import { AddBookModal } from './components/AddBookModal';
import { BarcodeScannerModal } from './components/BarcodeScannerModal';
import { LibraryMap } from './components/LibraryMap';
import { LoanReceiptModal } from './components/LoanReceiptModal';
import { LibrarianView } from './components/LibrarianView';
import { ProgrammerDatabaseModal } from './components/ProgrammerDatabaseModal';
import { DatabaseService } from './services/databaseService';
import { apiClient } from './services/apiClient';
import { CheckCircle2, AlertCircle, Info } from 'lucide-react';

const STORAGE_KEY = 'stackline_library_books_v2';
const STORAGE_KEY_LOANS = 'stackline_library_loans_v2';
const STORAGE_KEY_PG_SYNC = 'stackline_pg_synced_v1';

export default function App() {
  // Books State with LocalStorage Persistence (never cleared on mount)
  const [books, setBooks] = useState<Book[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        return JSON.parse(saved);
      }
    } catch (e) {
      console.error('Failed to parse localStorage books', e);
    }
    return INITIAL_BOOKS;
  });

  // Historical & Active Loans Ledger (preserved across check-ins and reloads)
  const [loans, setLoans] = useState<LoanRecord[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_LOANS);
      if (saved) {
        return JSON.parse(saved);
      }
    } catch (e) {
      console.error('Failed to parse localStorage loans', e);
    }
    return [];
  });

  const [isPostgresConnected, setIsPostgresConnected] = useState(false);

  // Save to localStorage whenever books or loans change (kept intact as local backup)
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(books));
    } catch (e) {
      console.error('Failed to save to localStorage', e);
    }
  }, [books]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_LOANS, JSON.stringify(loans));
    } catch (e) {
      console.error('Failed to save loans to localStorage', e);
    }
  }, [loans]);

  // Connect to PostgreSQL backend if running & preserve/merge existing localStorage records once
  useEffect(() => {
    let active = true;
    async function connectBackend() {
      const health = await apiClient.checkHealth();
      if (!active || !health || health.mode !== 'postgres' || health.database !== 'connected') {
        return;
      }

      setIsPostgresConnected(true);
      try {
        const alreadySynced = localStorage.getItem(STORAGE_KEY_PG_SYNC) === 'true';
        const rawBooks = localStorage.getItem(STORAGE_KEY);
        const rawLoans = localStorage.getItem(STORAGE_KEY_LOANS);
        const rawAudit = localStorage.getItem('stackline_library_audit_v2');
        const rawGoal = localStorage.getItem('stackline_reading_goal_monthly');

        if (!alreadySynced && (rawBooks || rawLoans || rawAudit || rawGoal)) {
          const currentMonthKey = new Date().toISOString().slice(0, 7);
          const currentMonthName = new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
          const synced = await apiClient.syncLocal({
            books: rawBooks ? (JSON.parse(rawBooks) as Book[]) : undefined,
            loans: rawLoans ? (JSON.parse(rawLoans) as LoanRecord[]) : undefined,
            auditLogs: rawAudit ? JSON.parse(rawAudit) : undefined,
            monthlyGoal: rawGoal
              ? { monthKey: currentMonthKey, monthName: currentMonthName, targetCount: parseInt(rawGoal, 10) || 10 }
              : undefined,
          });
          localStorage.setItem(STORAGE_KEY_PG_SYNC, 'true');
          if (active) {
            setBooks(synced.books);
            setLoans(synced.loans);
          }
          return;
        }

        const remote = await apiClient.getBooks();
        if (active) {
          setBooks(remote.books);
          setLoans(remote.loans);
        }
      } catch (err) {
        console.warn('PostgreSQL sync fell back to localStorage:', err);
      }
    }

    connectBackend();
    return () => {
      active = false;
    };
  }, []);

  // UI Navigation & Filters
  const [viewMode, setViewMode] = useState<ViewMode>('shelf');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGenre, setSelectedGenre] = useState('');
  const [availabilityFilter, setAvailabilityFilter] = useState<AvailabilityFilter>('all');
  const [sortOption, setSortOption] = useState<SortOption>('title');

  // Modals state
  const [inspectingBook, setInspectingBook] = useState<Book | null>(null);
  const [borrowingBook, setBorrowingBook] = useState<Book | null>(null);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [isDatabaseModalOpen, setIsDatabaseModalOpen] = useState(false);
  const [editingBook, setEditingBook] = useState<Book | null>(null);
  const [prefillIsbn, setPrefillIsbn] = useState<string>('');
  const [targetBookLocation, setTargetBookLocation] = useState<string | null>(null);
  const [receiptData, setReceiptData] = useState<{
    book: Book;
    patronName: string;
    patronId: string;
    days: number;
  } | null>(null);

  const handleLocateOnMap = (shelfLocation: string) => {
    setTargetBookLocation(shelfLocation);
    setViewMode('map');
    setInspectingBook(null);
  };

  // Toast notification state
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'info' | 'warn' } | null>(null);

  const showToast = (text: string, type: 'success' | 'info' | 'warn' = 'success') => {
    setToastMessage({ text, type });
    setTimeout(() => {
      setToastMessage(null);
    }, 3800);
  };

  // Keyboard shortcut listener for '/' to focus search, 'b' to open scanner, 'd' for DB console & 'Escape' to close modals
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
        e.preventDefault();
        const searchInput = document.getElementById('library-search-input') as HTMLInputElement | null;
        if (searchInput) searchInput.focus();
      }
      if ((e.key === 'b' || e.key === 'B') && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
        e.preventDefault();
        setIsScannerOpen((prev) => !prev);
      }
      if ((e.key === 'd' || e.key === 'D') && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
        e.preventDefault();
        setIsDatabaseModalOpen((prev) => !prev);
      }
      if (e.key === 'Escape') {
        setInspectingBook(null);
        setBorrowingBook(null);
        setIsAddModalOpen(false);
        setIsScannerOpen(false);
        setIsDatabaseModalOpen(false);
        setEditingBook(null);
        setPrefillIsbn('');
        setReceiptData(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Genres list derived from all books
  const genres = useMemo(() => {
    return Array.from(new Set(books.map((b) => b.genre))).sort();
  }, [books]);

  // Overdue count
  const overdueCount = useMemo(() => {
    return books.filter(isOverdue).length;
  }, [books]);

  // Due Soon count (due in next 3 days)
  const dueSoonCount = useMemo(() => {
    return books.filter((b) => isDueSoon(b, 3)).length;
  }, [books]);

  // New Arrivals count
  const newArrivalsCount = useMemo(() => {
    return books.filter((b) => b.isNewArrival).length;
  }, [books]);

  // Filtered & Sorted books
  const filteredBooks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const result = books.filter((book) => {
      // Search matching
      const matchesSearch =
        !q ||
        book.title.toLowerCase().includes(q) ||
        book.author.toLowerCase().includes(q) ||
        book.genre.toLowerCase().includes(q) ||
        book.call.toLowerCase().includes(q) ||
        (book.isbn && book.isbn.toLowerCase().includes(q)) ||
        (book.borrower && book.borrower.toLowerCase().includes(q));

      // Genre matching
      const matchesGenre = !selectedGenre || book.genre === selectedGenre;

      // Availability matching
      let matchesAvail = true;
      if (availabilityFilter === 'avail') {
        matchesAvail = !book.out;
      } else if (availabilityFilter === 'out') {
        matchesAvail = book.out;
      } else if (availabilityFilter === 'due_soon') {
        matchesAvail = isDueSoon(book, 3);
      } else if (availabilityFilter === 'overdue') {
        matchesAvail = isOverdue(book);
      } else if (availabilityFilter === 'new_arrivals') {
        matchesAvail = Boolean(book.isNewArrival);
      }

      return matchesSearch && matchesGenre && matchesAvail;
    });

    // Sorting
    return result.sort((a, b) => {
      if (sortOption === 'title') {
        return a.title.localeCompare(b.title);
      } else if (sortOption === 'author') {
        return a.author.localeCompare(b.author);
      } else if (sortOption === 'call') {
        return a.call.localeCompare(b.call);
      } else if (sortOption === 'popularity') {
        return b.timesBorrowed - a.timesBorrowed;
      } else if (sortOption === 'status') {
        return (a.out === b.out ? 0 : a.out ? 1 : -1);
      }
      return 0;
    });
  }, [books, searchQuery, selectedGenre, availabilityFilter, sortOption]);

  // Book loan operations
  const handleInitiateBorrow = (book: Book) => {
    setBorrowingBook(book);
  };

  const handleConfirmBorrow = (bookId: number, patronName: string, patronId: string, days: number) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    const dueDateDisplay = d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
    const dueDateIso = d.toISOString().split('T')[0];
    const borrowDateIso = new Date().toISOString().split('T')[0];

    setBooks((prev) =>
      prev.map((b) => {
        if (b.id === bookId) {
          return {
            ...b,
            out: true,
            borrower: patronName,
            borrowerId: patronId,
            borrowedDate: borrowDateIso,
            due: dueDateDisplay,
            dueDateIso: dueDateIso,
            timesBorrowed: (b.timesBorrowed || 0) + 1,
          };
        }
        return b;
      })
    );

    // Refresh inspecting book if open
    setInspectingBook((prev) =>
      prev && prev.id === bookId
        ? {
            ...prev,
            out: true,
            borrower: patronName,
            borrowerId: patronId,
            due: dueDateDisplay,
            dueDateIso: dueDateIso,
            timesBorrowed: (prev.timesBorrowed || 0) + 1,
          }
        : prev
    );

    const targetBook = books.find((x) => x.id === bookId);
    setLoans((prev) => [
      {
        id: `loan-${Date.now()}-${bookId}`,
        bookId,
        bookTitle: targetBook?.title || 'Book',
        patronName,
        patronId,
        borrowedDate: borrowDateIso,
        dueDate: dueDateIso,
        status: 'active',
      },
      ...prev,
    ]);

    setBorrowingBook(null);
    if (targetBook) {
      setReceiptData({
        book: {
          ...targetBook,
          out: true,
          borrower: patronName,
          borrowerId: patronId,
          due: dueDateDisplay,
          dueDateIso: dueDateIso,
        },
        patronName,
        patronId,
        days,
      });
    }
    showToast(`Issued loan for "${targetBook?.title || 'Book'}" to ${patronName}.`, 'success');
    DatabaseService.logAudit('LOAN_ISSUED', `Issued loan for "${targetBook?.title}" to ${patronName} (${patronId}).`, bookId);

    if (isPostgresConnected) {
      apiClient
        .borrowBook(bookId, patronName, patronId, days)
        .then((res) => {
          if (res.book) {
            setBooks((prev) => prev.map((b) => (b.id === bookId ? res.book : b)));
          }
          if (res.loans) setLoans(res.loans);
        })
        .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
    }
  };

  const handleReturnBook = (bookId: number) => {
    const targetBook = books.find((x) => x.id === bookId);
    const returnedIso = new Date().toISOString().split('T')[0];

    setBooks((prev) =>
      prev.map((b) => {
        if (b.id === bookId) {
          const { borrower, borrowerId, due, dueDateIso, borrowedDate, ...rest } = b;
          return {
            ...rest,
            out: false,
          };
        }
        return b;
      })
    );

    // Preserve loan history rather than deleting records
    setLoans((prev) =>
      prev.map((l) =>
        l.bookId === bookId && (l.status === 'active' || l.status === 'overdue')
          ? { ...l, status: 'returned', returnedDate: returnedIso }
          : l
      )
    );

    setInspectingBook((prev) =>
      prev && prev.id === bookId
        ? {
            ...prev,
            out: false,
            borrower: undefined,
            borrowerId: undefined,
            due: undefined,
            dueDateIso: undefined,
          }
        : prev
    );

    DatabaseService.logAudit('BOOK_RETURNED', `Checked in "${targetBook?.title}". Returned to shelf.`, bookId);

    if (targetBook?.waitlist && targetBook.waitlist.length > 0) {
      const next = targetBook.waitlist[0];
      showToast(`Checked in "${targetBook.title}". Next in line: ${next.patronName} (${next.patronId})!`, 'info');
    } else {
      showToast(`Checked in "${targetBook?.title}". Returned to shelf.`, 'success');
    }

    if (isPostgresConnected) {
      apiClient
        .returnBook(bookId)
        .then((res) => {
          if (res.book) {
            setBooks((prev) => prev.map((b) => (b.id === bookId ? res.book : b)));
          }
          if (res.loans) setLoans(res.loans);
        })
        .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
    }
  };

  const handleAddWaitlist = (bookId: number, patronName: string, patronId: string, email?: string, notes?: string) => {
    const newEntry: WaitlistEntry = {
      id: `wl-${Date.now()}`,
      bookId,
      patronName,
      patronId,
      patronEmail: email,
      notes,
      dateAdded: new Date().toISOString().split('T')[0],
      status: 'waiting',
    };

    setBooks((prev) =>
      prev.map((b) => {
        if (b.id === bookId) {
          const queue = b.waitlist ? [...b.waitlist, newEntry] : [newEntry];
          return { ...b, waitlist: queue };
        }
        return b;
      })
    );

    setInspectingBook((prev) => {
      if (prev && prev.id === bookId) {
        const queue = prev.waitlist ? [...prev.waitlist, newEntry] : [newEntry];
        return { ...prev, waitlist: queue };
      }
      return prev;
    });

    DatabaseService.logAudit('WAITLIST_ADDED', `Added ${patronName} to waitlist queue for Book #${bookId}.`, bookId);
    showToast(`Added ${patronName} to waitlist queue for this volume!`, 'success');

    if (isPostgresConnected) {
      apiClient
        .addWaitlist(bookId, { patronName, patronId, patronEmail: email, notes })
        .then((res) => {
          if (res.book) {
            setBooks((prev) => prev.map((b) => (b.id === bookId ? res.book : b)));
            setInspectingBook((prev) => (prev && prev.id === bookId ? res.book : prev));
          }
        })
        .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
    }
  };

  const handleRemoveWaitlist = (bookId: number, waitlistId: string) => {
    setBooks((prev) =>
      prev.map((b) => {
        if (b.id === bookId && b.waitlist) {
          return { ...b, waitlist: b.waitlist.filter((w) => w.id !== waitlistId) };
        }
        return b;
      })
    );

    setInspectingBook((prev) => {
      if (prev && prev.id === bookId && prev.waitlist) {
        return { ...prev, waitlist: prev.waitlist.filter((w) => w.id !== waitlistId) };
      }
      return prev;
    });

    DatabaseService.logAudit('WAITLIST_REMOVED', `Removed waitlist entry ${waitlistId} from Book #${bookId}.`, bookId);
    showToast(`Removed patron from waitlist.`, 'info');

    if (isPostgresConnected) {
      apiClient
        .removeWaitlist(bookId, waitlistId)
        .then((res) => {
          if (res.book) {
            setBooks((prev) => prev.map((b) => (b.id === bookId ? res.book : b)));
            setInspectingBook((prev) => (prev && prev.id === bookId ? res.book : prev));
          }
        })
        .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
    }
  };

  const handleRenewLoan = (bookId: number) => {
    const targetBook = books.find((x) => x.id === bookId);
    if (!targetBook || !targetBook.out) return;

    const baseDate = targetBook.dueDateIso ? new Date(targetBook.dueDateIso) : new Date();
    baseDate.setDate(baseDate.getDate() + 14);
    const newDueDateDisplay = baseDate.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
    const newDueDateIso = baseDate.toISOString().split('T')[0];

    setBooks((prev) =>
      prev.map((b) => {
        if (b.id === bookId) {
          return {
            ...b,
            due: newDueDateDisplay,
            dueDateIso: newDueDateIso,
          };
        }
        return b;
      })
    );

    setLoans((prev) =>
      prev.map((l) =>
        l.bookId === bookId && (l.status === 'active' || l.status === 'overdue')
          ? { ...l, dueDate: newDueDateIso, status: 'active' }
          : l
      )
    );

    setInspectingBook((prev) =>
      prev && prev.id === bookId
        ? {
            ...prev,
            due: newDueDateDisplay,
            dueDateIso: newDueDateIso,
          }
        : prev
    );

    showToast(`Renewed loan for "${targetBook.title}". New due date: ${newDueDateDisplay}.`, 'info');

    if (isPostgresConnected) {
      apiClient
        .renewBook(bookId)
        .then((res) => {
          if (res.book) {
            setBooks((prev) => prev.map((b) => (b.id === bookId ? res.book : b)));
          }
          if (res.loans) setLoans(res.loans);
        })
        .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
    }
  };

  const handleQuickToggle = (book: Book, e: React.MouseEvent) => {
    e.stopPropagation();
    if (book.out) {
      handleReturnBook(book.id);
    } else {
      handleInitiateBorrow(book);
    }
  };

  // Add / Edit Book
  const handleSaveBook = (bookData: Partial<Book>) => {
    if (editingBook) {
      const targetId = editingBook.id;
      setBooks((prev) =>
        prev.map((b) => (b.id === targetId ? ({ ...b, ...bookData } as Book) : b))
      );
      setEditingBook(null);
      showToast(`Updated record for "${bookData.title}".`, 'info');
      DatabaseService.logAudit('BOOK_EDITED', `Updated catalog record for "${bookData.title}".`, targetId);

      if (isPostgresConnected) {
        apiClient
          .updateBook(targetId, bookData)
          .then((res) => {
            if (res.book) {
              setBooks((prev) => prev.map((b) => (b.id === targetId ? res.book : b)));
            }
          })
          .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
      }
    } else {
      const tempId = books.length ? Math.max(...books.map((b) => b.id)) + 1 : 1;
      const newBook: Book = {
        id: tempId,
        title: bookData.title || 'Untitled Book',
        author: bookData.author || 'Unknown Author',
        genre: bookData.genre || 'General',
        call: bookData.call || 'Z100 .A1',
        shelfLocation: bookData.shelfLocation || 'Stack 1A · Shelf 1',
        year: bookData.year,
        pages: bookData.pages,
        isbn: bookData.isbn,
        description: bookData.description,
        isNewArrival: bookData.isNewArrival ?? true,
        acquiredDate: bookData.acquiredDate || new Date().toISOString().split('T')[0],
        condition: bookData.condition || 'Mint / Brand New',
        supplier: bookData.supplier || 'Campus Stacks Intake',
        out: false,
        timesBorrowed: 0,
      };
      setBooks((prev) => [newBook, ...prev]);
      showToast(`Successfully cataloged "${newBook.title}" into library stacks.`, 'success');
      DatabaseService.logAudit('BOOK_ADDED', `Cataloged "${newBook.title}" by ${newBook.author} into ${newBook.shelfLocation}.`, tempId);

      if (isPostgresConnected) {
        apiClient
          .createBook(newBook)
          .then((res) => {
            if (res.book) {
              setBooks((prev) => prev.map((b) => (b.id === tempId ? res.book : b)));
            }
          })
          .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
      }
    }
  };

  const handleToggleNewArrival = (bookId: number) => {
    const current = books.find((b) => b.id === bookId);
    const nextState = current ? !current.isNewArrival : true;

    setBooks((prev) =>
      prev.map((b) => {
        if (b.id === bookId) {
          showToast(
            nextState
              ? `Marked "${b.title}" as Recent Arrival.`
              : `Marked "${b.title}" as Processed & Shelved.`,
            'info'
          );
          return { ...b, isNewArrival: nextState };
        }
        return b;
      })
    );
    setInspectingBook((prev) =>
      prev && prev.id === bookId ? { ...prev, isNewArrival: !prev.isNewArrival } : prev
    );

    if (isPostgresConnected) {
      apiClient
        .updateBook(bookId, { isNewArrival: nextState })
        .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
    }
  };

  const handleDeleteBook = (bookId: number) => {
    const book = books.find((b) => b.id === bookId);
    if (window.confirm(`Uncatalog "${book?.title || 'this book'}" from library inventory?`)) {
      setBooks((prev) => prev.filter((b) => b.id !== bookId));
      if (inspectingBook?.id === bookId) setInspectingBook(null);
      showToast(`Removed "${book?.title}" from catalog.`, 'info');
      DatabaseService.logAudit('BOOK_EDITED', `Uncataloged book #${bookId} (${book?.title}).`, bookId);

      if (isPostgresConnected) {
        apiClient
          .deleteBook(bookId)
          .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
      }
    }
  };

  // Reset to default dataset (preserves historical loan ledger)
  const handleResetCatalog = () => {
    if (window.confirm('Reset catalog back to initial campus books and circulation state? Historical loan records will be preserved.')) {
      setBooks(INITIAL_BOOKS);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(INITIAL_BOOKS));
      showToast('Catalog restored to default campus records.', 'info');

      if (isPostgresConnected) {
        apiClient
          .resetCatalog()
          .then((res) => {
            setBooks(res.books);
            setLoans(res.loans);
          })
          .catch((err) => showToast(`Database sync warning: ${err.message}`, 'warn'));
      }
    }
  };

  return (
    <div className="min-h-screen bg-[#EFE7D3] text-[#23281F] flex flex-col font-sans">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed bottom-6 right-6 z-50 animate-in slide-in-from-bottom duration-300">
          <div
            className={`flex items-center gap-2.5 px-4 py-3 rounded-lg shadow-xl font-mono-code text-xs border ${
              toastMessage.type === 'success'
                ? 'bg-[#1F3A2E] text-[#FAF5E8] border-[#4C7A5D]'
                : toastMessage.type === 'warn'
                ? 'bg-[#8C4A3B] text-white border-[#8C4A3B]'
                : 'bg-[#152922] text-[#FAF5E8] border-[#B8923F]'
            }`}
          >
            {toastMessage.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-[#B8923F]" />
            ) : toastMessage.type === 'warn' ? (
              <AlertCircle className="w-4 h-4 text-white" />
            ) : (
              <Info className="w-4 h-4 text-[#B8923F]" />
            )}
            <span>{toastMessage.text}</span>
          </div>
        </div>
      )}

      {/* Main Header */}
      <Header
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        selectedGenre={selectedGenre}
        setSelectedGenre={setSelectedGenre}
        availabilityFilter={availabilityFilter}
        setAvailabilityFilter={setAvailabilityFilter}
        sortOption={sortOption}
        setSortOption={setSortOption}
        genres={genres}
        viewMode={viewMode}
        setViewMode={setViewMode}
        onOpenAddModal={() => {
          setEditingBook(null);
          setPrefillIsbn('');
          setIsAddModalOpen(true);
        }}
        onOpenScanner={() => setIsScannerOpen(true)}
        onExportCsv={() => {
          exportCatalogToCsv(books);
          showToast('Catalog exported to CSV file.', 'info');
        }}
        onResetCatalog={handleResetCatalog}
        onOpenDatabaseModal={() => setIsDatabaseModalOpen(true)}
        overdueCount={overdueCount}
        dueSoonCount={dueSoonCount}
        newArrivalsCount={newArrivalsCount}
      />

      {/* Main Content Area */}
      <main className="max-w-6xl w-full mx-auto px-4 sm:px-8 py-4 flex-1">
        {/* Circulation Metrics Bar */}
        <StatsBar
          books={books}
          onSelectFilter={(filter) => setAvailabilityFilter(filter)}
        />

        {/* View Switcher Container */}
        {viewMode === 'shelf' && (
          <BookshelfView
            books={filteredBooks}
            onSelectBook={(book) => setInspectingBook(book)}
            filteredCount={filteredBooks.length}
          />
        )}

        {viewMode === 'grid' && (
          <div>
            <div className="flex justify-between items-center mb-4 pb-2 border-b border-[#23281F]/15">
              <span className="font-mono-code text-xs uppercase text-[#1F3A2E] font-semibold">
                Catalog Cards ({filteredBooks.length} titles matching)
              </span>
            </div>
            {filteredBooks.length === 0 ? (
              <div className="bg-[#FBF6E9] border-2 border-dashed border-[#23281F]/20 rounded-xl p-12 text-center my-6">
                <p className="font-serif-display text-xl text-[#1F3A2E] font-semibold mb-2">No catalog records found</p>
                <p className="text-sm text-[#23281F]/60 font-mono-code">Try clearing your search query or reset filters.</p>
              </div>
            ) : (
              <CatalogGridView
                books={filteredBooks}
                onSelectBook={(book) => setInspectingBook(book)}
                onQuickToggle={handleQuickToggle}
              />
            )}
          </div>
        )}

        {viewMode === 'circulation' && (
          <LoansTable
            books={books}
            onSelectBook={(book) => setInspectingBook(book)}
            onRenewLoan={handleRenewLoan}
            onReturnBook={handleReturnBook}
          />
        )}

        {viewMode === 'librarian' && (
          <LibrarianView
            books={books}
            onAddBook={handleSaveBook}
            onEditBook={(book) => {
              setEditingBook(book);
              setIsAddModalOpen(true);
            }}
            onDeleteBook={handleDeleteBook}
            onSelectBook={(book) => setInspectingBook(book)}
            onToggleNewArrival={handleToggleNewArrival}
            genres={genres}
          />
        )}

        {viewMode === 'analytics' && <AnalyticsView books={books} />}

        {viewMode === 'map' && (
          <LibraryMap
            books={books}
            onSelectBook={(book) => setInspectingBook(book)}
            targetBookLocation={targetBookLocation}
            onClearTargetBook={() => setTargetBookLocation(null)}
          />
        )}
      </main>

      {/* Footer */}
      <footer className="mt-16 border-t border-[#23281F]/15 bg-[#E4D9BE]/50 py-8 px-4 text-center">
        <div className="max-w-6xl mx-auto space-y-2">
          <div className="font-serif-display font-semibold text-sm text-[#1F3A2E]">
            Stackline Campus Library System · St. Jude Archival Stacks
          </div>
          <p className="font-mono-code text-[11px] text-[#23281F]/60 max-w-xl mx-auto">
            Interactive circulation desk, multi-tier visual bookshelf, and Dewey / LC call number cataloging.
            Data persists in browser local storage.
          </p>
          <div className="font-mono-code text-[10px] text-[#23281F]/40 pt-2">
            Catalog inventory: {books.length} titles · Active loans: {books.filter((b) => b.out).length}
          </div>
        </div>
      </footer>

      {/* Modals */}
      <BookDetailModal
        book={inspectingBook}
        onClose={() => setInspectingBook(null)}
        onInitiateBorrow={handleInitiateBorrow}
        onReturnBook={handleReturnBook}
        onRenewLoan={handleRenewLoan}
        onEditBook={(book) => {
          setInspectingBook(null);
          setEditingBook(book);
          setIsAddModalOpen(true);
        }}
        onLocateOnMap={handleLocateOnMap}
        onToggleNewArrival={handleToggleNewArrival}
        onAddWaitlist={handleAddWaitlist}
        onRemoveWaitlist={handleRemoveWaitlist}
        onOpenReceipt={(book) =>
          setReceiptData({
            book,
            patronName: book.borrower || '',
            patronId: book.borrowerId || '',
            days: 14,
          })
        }
      />

      <CheckoutModal
        book={borrowingBook}
        onClose={() => setBorrowingBook(null)}
        onConfirmBorrow={handleConfirmBorrow}
      />

      <AddBookModal
        isOpen={isAddModalOpen}
        onClose={() => {
          setIsAddModalOpen(false);
          setEditingBook(null);
          setPrefillIsbn('');
        }}
        onSaveBook={handleSaveBook}
        editingBook={editingBook}
        initialIsbn={prefillIsbn}
        genres={genres}
      />

      <BarcodeScannerModal
        isOpen={isScannerOpen}
        onClose={() => setIsScannerOpen(false)}
        books={books}
        onOpenBookDetail={(book) => {
          setIsScannerOpen(false);
          setInspectingBook(book);
        }}
        onInitiateBorrow={(book) => {
          setIsScannerOpen(false);
          setBorrowingBook(book);
        }}
        onReturnBook={(bookId) => {
          handleReturnBook(bookId);
        }}
        onCatalogUnknownIsbn={(scannedCode) => {
          setIsScannerOpen(false);
          setEditingBook(null);
          setPrefillIsbn(scannedCode);
          setIsAddModalOpen(true);
        }}
      />

      <LoanReceiptModal
        isOpen={Boolean(receiptData)}
        onClose={() => setReceiptData(null)}
        book={receiptData?.book || null}
        patronName={receiptData?.patronName}
        patronId={receiptData?.patronId}
        loanDurationDays={receiptData?.days}
      />

      {isDatabaseModalOpen && (
        <ProgrammerDatabaseModal
          isOpen={isDatabaseModalOpen}
          onClose={() => setIsDatabaseModalOpen(false)}
          books={books}
          loans={loans}
          onUpdateBooks={(restoredBooks) => {
            setBooks(restoredBooks);
            if (isPostgresConnected) {
              apiClient
                .restoreSnapshot(restoredBooks)
                .then((res) => {
                  setBooks(res.books);
                  setLoans(res.loans);
                })
                .catch((err) => showToast(`Database restore sync warning: ${err.message}`, 'warn'));
            }
          }}
          onShowToast={showToast}
        />
      )}
    </div>
  );
}
