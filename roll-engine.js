/* ============================================================
   roll-engine.js — Phase 0 engine for the dice-roll Bible study
   ------------------------------------------------------------
   No UI. No dice. Pure math + state.
   Open the console and play:

     RollEngine.rollOne()                 // → { book, chapter, ref }
     RollEngine.rollN(4)                  // → 4 chapter refs, no repeats
     RollEngine.pool.bookCount()          // → 66, your shrinking "die"
     RollEngine.pool.markRead("Obadiah", 1)
     RollEngine.pool.bookCount()          // → 65, the die shrunk
     RollEngine.pool.markUnread("Obadiah", 1)  // restore (history-delete uses this)

     RollEngine.setWeights({
       books:    { "Psalms": 2, "Obadiah": 0.5 },
       sections: { wisdom: 2, "minor-prophets": 1.5 }
     })

     RollEngine.addFilter(item => item.book !== "Leviticus")
     RollEngine.clearFilters()

     RNG.setSeed("LIONHEART")             // lock in custom seed (PRNG mode)
     RNG.fresh()                          // back to crypto-random per call
     RNG.getSeed()                        // → "LIONHEART" or null

     RollEngine.simulate(10000)
     // → { "Psalms": 312, "Genesis": 184, ... }
     // Run weights, simulate, see which books actually got hit how often.

   Roll model: TWO-STAGE (matches the shrinking-die vision)
     1. Pick a book — weighted by bookMul × sectionMul × testamentMul,
        uniform across eligible books by default.
     2. Pick a chapter from that book's unread set — uniform within.

   Pool model: DERIVED
     The pool just tracks a Set of read refs. `remaining()` is computed
     on the fly from BIBLE_BOOKS minus read. That means markUnread (the
     history-delete restore path) is a one-line op with zero risk of
     pool/history desync.

   rollN / simulate are PURE — they never mutate the pool. Caller
   commits with markRead when ready. Re-rolls are free.
   ============================================================ */

const RNG = (() => {
  "use strict";

  // ── Two modes ──
  //   "crypto" → crypto.getRandomValues per call. True entropy, not seedable.
  //   "seeded" → Mulberry32 PRNG keyed off a user seed. Reproducible.
  // Default is crypto. setSeed flips to seeded; fresh() flips back.
  let mode  = "crypto";
  let label = null;   // human-readable seed string the user gave us
  let prng  = null;   // active PRNG fn when mode === "seeded"

  // FNV-1a 32-bit string hash → uint32 seed. Cheap, well-distributed,
  // good enough for a PRNG seed (not for security).
  function hashString(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  // Mulberry32 — tiny, fast, decent statistical quality. 2^32 period,
  // which is plenty for any rolling session. Returns [0, 1).
  function mulberry32(seed) {
    let state = seed >>> 0;
    return function next() {
      state = (state + 0x6D2B79F5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Crypto-backed uniform [0, 1). One Uint32 per call → 32 bits of entropy.
  const cryptoBuf = new Uint32Array(1);
  function cryptoRandom() {
    crypto.getRandomValues(cryptoBuf);
    return cryptoBuf[0] / 4294967296;
  }

  function random() {
    return mode === "seeded" ? prng() : cryptoRandom();
  }

  function setSeed(seedString) {
    if (seedString == null || seedString === "") { fresh(); return; }
    label = String(seedString);
    prng  = mulberry32(hashString(label));
    mode  = "seeded";
  }

  function fresh() {
    mode  = "crypto";
    label = null;
    prng  = null;
  }

  function getSeed() { return label; }
  function getMode() { return mode; }

  return { random, setSeed, fresh, getSeed, getMode };
})();


// ============================================================
// Section taxonomy — book → traditional canon division
// Used for section-level weighting (e.g. wisdom × 2).
// Every book belongs to exactly one section AND one testament.
// ============================================================
const SECTIONS = {
  "pentateuch":     ["Genesis", "Exodus", "Leviticus", "Numbers", "Deuteronomy"],
  "history":        ["Joshua", "Judges", "Ruth", "1 Samuel", "2 Samuel",
                     "1 Kings", "2 Kings", "1 Chronicles", "2 Chronicles",
                     "Ezra", "Nehemiah", "Esther"],
  "wisdom":         ["Job", "Psalms", "Proverbs", "Ecclesiastes", "Song of Solomon"],
  "major-prophets": ["Isaiah", "Jeremiah", "Lamentations", "Ezekiel", "Daniel"],
  "minor-prophets": ["Hosea", "Joel", "Amos", "Obadiah", "Jonah", "Micah",
                     "Nahum", "Habakkuk", "Zephaniah", "Haggai", "Zechariah", "Malachi"],
  "gospels":        ["Matthew", "Mark", "Luke", "John"],
  "acts":           ["Acts"],
  "pauline":        ["Romans", "1 Corinthians", "2 Corinthians", "Galatians",
                     "Ephesians", "Philippians", "Colossians", "1 Thessalonians",
                     "2 Thessalonians", "1 Timothy", "2 Timothy", "Titus", "Philemon"],
  "general":        ["Hebrews", "James", "1 Peter", "2 Peter",
                     "1 John", "2 John", "3 John", "Jude"],
  "revelation":     ["Revelation"],
};

// Reverse index: book → section. Built once.
const SECTION_OF = {};
for (const [section, books] of Object.entries(SECTIONS)) {
  for (const b of books) SECTION_OF[b] = section;
}

// Testament cutoff: first 39 books = OT, last 27 = NT.
const TESTAMENT_OF = {};
BIBLE_BOOKS.forEach((b, i) => { TESTAMENT_OF[b.name] = i < 39 ? "ot" : "nt"; });

// Sanity: every book should have a section.
for (const b of BIBLE_BOOKS) {
  if (!SECTION_OF[b.name]) console.warn(`[roll-engine] no section for "${b.name}"`);
}


// ============================================================
// ChapterPool — derived from a Set of "read" refs.
// ============================================================
class ChapterPool {
  constructor() {
    // refs as "Book Name|chapter" — pipe separator keeps "1 Samuel"
    // and chapter numbers unambiguous without parsing.
    this.read = new Set();
    this._bookMap = new Map();
    for (const b of BIBLE_BOOKS) this._bookMap.set(b.name, b.chapters);
  }

  refKey(book, chapter) { return `${book}|${chapter}`; }

  // ── Mutation (the only mutating ops on the pool) ──
  markRead(book, chapter)   { this.read.add(this.refKey(book, chapter)); }
  markUnread(book, chapter) { this.read.delete(this.refKey(book, chapter)); }
  isRead(book, chapter)     { return this.read.has(this.refKey(book, chapter)); }

  // Wipe everything — for "start a new Read" or testing.
  reset() { this.read.clear(); }

  // ── Queries ──
  totalChapters() {
    let sum = 0;
    for (const b of BIBLE_BOOKS) sum += b.chapters;
    return sum;
  }

  totalRead()      { return this.read.size; }
  totalRemaining() { return this.totalChapters() - this.totalRead(); }

  // All unread chapter numbers in a given book, ascending.
  unreadIn(book) {
    const total = this._bookMap.get(book);
    if (total == null) return [];
    const out = [];
    for (let c = 1; c <= total; c++) {
      if (!this.isRead(book, c)) out.push(c);
    }
    return out;
  }

  // Books that still have at least one unread chapter. The "die" reads
  // from this — when a book empties out, it drops off and the die shrinks.
  eligibleBooks() {
    const out = [];
    for (const b of BIBLE_BOOKS) {
      if (this.unreadIn(b.name).length > 0) out.push(b.name);
    }
    return out;
  }

  // Current "die size" — number of books still in play.
  bookCount() { return this.eligibleBooks().length; }

  // Every unread chapter as { book, chapter, ref }. Heavy — use sparingly.
  remaining() {
    const out = [];
    for (const b of BIBLE_BOOKS) {
      for (const c of this.unreadIn(b.name)) {
        out.push({ book: b.name, chapter: c, ref: `${b.name} ${c}` });
      }
    }
    return out;
  }
}


// ============================================================
// RollEngine — weights, filters, the two-stage roll
// ------------------------------------------------------------
// Exposed both as a singleton (RollEngine.rollOne() etc. for ad-hoc
// console play) AND as a factory (RollEngine.create() returns a fresh
// instance with its own pool/weights/filters). Each Read in Phase 1
// gets its own engine via the factory.
// ============================================================
function createEngine(opts) {
  "use strict";
  opts = opts || {};

  const pool = opts.pool || new ChapterPool();

  // Weight config. Multipliers compound:
  //   final book weight = (books[name] ?? 1)
  //                     × (sections[SECTION_OF[name]] ?? 1)
  //                     × (testaments[TESTAMENT_OF[name]] ?? 1)
  // Weight 0 makes a book impossible. Negative weights are clamped to 0.
  let weights = { books: {}, sections: {}, testaments: {} };

  // Filters are predicates on { book, chapter, ref }. ALL must return
  // truthy for a chapter to be eligible. Applied after the book is
  // picked, when narrowing the chapter set.
  let filters = [];

  // ── Weight math ──
  function bookWeight(book) {
    const bw = weights.books[book] ?? 1;
    const sw = weights.sections[SECTION_OF[book]] ?? 1;
    const tw = weights.testaments[TESTAMENT_OF[book]] ?? 1;
    return Math.max(0, bw * sw * tw);
  }

  // Generic weighted pick. items: array. weightFn: (item) → non-negative number.
  // Returns one item, or null if all weights are zero.
  function pickWeighted(items, weightFn) {
    if (items.length === 0) return null;
    let total = 0;
    const weightsArr = new Array(items.length);
    for (let i = 0; i < items.length; i++) {
      const w = weightFn(items[i]);
      weightsArr[i] = w;
      total += w;
    }
    if (total <= 0) return null;
    let r = RNG.random() * total;
    for (let i = 0; i < items.length; i++) {
      r -= weightsArr[i];
      if (r <= 0) return items[i];
    }
    // Floating-point fallback — should be unreachable.
    return items[items.length - 1];
  }

  // Filter check on a candidate { book, chapter, ref }.
  function passesFilters(item) {
    for (const f of filters) if (!f(item)) return false;
    return true;
  }

  // ── Core roll ──
  // Two-stage: pick a book (weighted), then pick a chapter (uniform
  // within the book's filtered-unread set). Pure — does NOT mutate pool.
  // Returns null if nothing rollable (pool empty / all filtered out).
  function rollOne(excludeRefs) {
    const exclude = excludeRefs instanceof Set ? excludeRefs : new Set(excludeRefs || []);

    // Eligible books = books with at least one unread chapter that
    // passes filters AND isn't in the current-roll exclude set.
    const eligible = [];
    for (const bName of pool.eligibleBooks()) {
      const total = pool._bookMap.get(bName);
      let hasOne = false;
      for (let c = 1; c <= total; c++) {
        if (pool.isRead(bName, c)) continue;
        const item = { book: bName, chapter: c, ref: `${bName} ${c}` };
        if (exclude.has(item.ref)) continue;
        if (!passesFilters(item)) continue;
        hasOne = true;
        break;
      }
      if (hasOne) eligible.push(bName);
    }
    if (eligible.length === 0) return null;

    const book = pickWeighted(eligible, bookWeight);
    if (book == null) return null;

    // Chapter set: unread, not excluded, passing filters. Uniform pick.
    const total = pool._bookMap.get(book);
    const candidates = [];
    for (let c = 1; c <= total; c++) {
      if (pool.isRead(book, c)) continue;
      const item = { book, chapter: c, ref: `${book} ${c}` };
      if (exclude.has(item.ref)) continue;
      if (!passesFilters(item)) continue;
      candidates.push(item);
    }
    if (candidates.length === 0) return null;
    return pickWeighted(candidates, () => 1);
  }

  // Roll N items without replacement WITHIN this call. Doesn't mutate
  // the pool — caller decides what to commit.
  function rollN(n) {
    const out = [];
    const exclude = new Set();
    for (let i = 0; i < n; i++) {
      const item = rollOne(exclude);
      if (item == null) break;
      out.push(item);
      exclude.add(item.ref);
    }
    return out;
  }

  // Run n INDEPENDENT rolls (with replacement across rolls) and return
  // a {bookName: count} histogram. Pure — pool unchanged. Great for
  // sanity-checking weights:
  //   setWeights({ books: { Psalms: 2 } })
  //   simulate(10000)
  //   → Psalms count should be ~2x the unweighted baseline.
  function simulate(n) {
    const counts = {};
    for (let i = 0; i < n; i++) {
      const item = rollOne();
      if (item == null) break;
      counts[item.book] = (counts[item.book] || 0) + 1;
    }
    return counts;
  }

  // ── Config ──
  // Pass partial — only the keys you provide get replaced. Pass null/
  // undefined to clear that bucket entirely.
  function setWeights(config) {
    if (!config) { weights = { books: {}, sections: {}, testaments: {} }; return; }
    if (config.books      !== undefined) weights.books      = config.books      || {};
    if (config.sections   !== undefined) weights.sections   = config.sections   || {};
    if (config.testaments !== undefined) weights.testaments = config.testaments || {};
  }
  function getWeights() {
    // Return a deep-ish clone so console pokes don't mutate engine state.
    return {
      books:      { ...weights.books },
      sections:   { ...weights.sections },
      testaments: { ...weights.testaments },
    };
  }

  function addFilter(fn) {
    if (typeof fn !== "function") throw new Error("Filter must be a function");
    filters.push(fn);
  }
  function clearFilters() { filters = []; }
  function getFilters()   { return filters.slice(); }

  // How many books are actually rollable RIGHT NOW — unread chapters
  // remain AND filters pass on at least one. This is the "die size"
  // the UI shows. A Read filtered to NT-only correctly shows d27 not d66.
  function rollableBookCount() {
    let count = 0;
    for (const bName of pool.eligibleBooks()) {
      const total = pool._bookMap.get(bName);
      for (let c = 1; c <= total; c++) {
        if (pool.isRead(bName, c)) continue;
        if (!passesFilters({ book: bName, chapter: c, ref: `${bName} ${c}` })) continue;
        count++;
        break;
      }
    }
    return count;
  }

  // Total chapters that pass all filters AND are unread — drives "remaining"
  // numbers in the UI when filters are active.
  function rollableRemaining() {
    let count = 0;
    for (const bName of pool.eligibleBooks()) {
      const total = pool._bookMap.get(bName);
      for (let c = 1; c <= total; c++) {
        if (pool.isRead(bName, c)) continue;
        if (!passesFilters({ book: bName, chapter: c, ref: `${bName} ${c}` })) continue;
        count++;
      }
    }
    return count;
  }

  // Total chapters that pass filters (ignoring read state) — the
  // "denominator" for a filtered Read. E.g. NT-only Read → 260.
  function rollableTotal() {
    let count = 0;
    for (const b of BIBLE_BOOKS) {
      for (let c = 1; c <= b.chapters; c++) {
        if (!passesFilters({ book: b.name, chapter: c, ref: `${b.name} ${c}` })) continue;
        count++;
      }
    }
    return count;
  }

  return {
    pool,
    rollOne, rollN, simulate,
    setWeights, getWeights,
    addFilter, clearFilters, getFilters,
    rollableBookCount, rollableRemaining, rollableTotal,
  };
}

// Default singleton — for ad-hoc console play. Reads use create().
const RollEngine = createEngine();
RollEngine.create      = createEngine;
RollEngine.SECTIONS    = SECTIONS;
RollEngine.SECTION_OF  = SECTION_OF;
RollEngine.TESTAMENT_OF = TESTAMENT_OF;

// Expose globally for console exploration.
window.RNG          = RNG;
window.RollEngine   = RollEngine;
window.ChapterPool  = ChapterPool;
