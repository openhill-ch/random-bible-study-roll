/* ============================================================
   reads.js — Phase 1: Reads, history, persistence
   ------------------------------------------------------------
   Console play:

     // Make a new Read (long-running study)
     const r = Reads.create({ name: "Full Bible Run" });

     r.settings.dailyCount = 4;
     r.roll();                // → array of 4 chapter refs (COMMITTED to history)
     r.roll();                // → another 4, also committed
     r.history();             // → all entries, newest last
     r.progress();            // → { read, remaining, total, percent }
     r.bookCount();           // → 65 or 66, the shrinking die

     // Granular history delete restores the chapter to the pool
     const ent = r.history()[0];
     r.deleteEntry(ent.id);   // → Genesis 1 (or whatever) is rollable again
     r.bookCount();           // → may bump back up

     // Multiple Reads side by side
     const r2 = Reads.create({ name: "NT Only", mode: "completion" });
     r2.engine.addFilter(it => RollEngine.TESTAMENT_OF[it.book] === "nt");
     Reads.list();            // → both Reads
     Reads.get(r.id);         // → first one back

     // Persistent across reloads — refresh the page and run:
     Reads.list().forEach(x => console.log(x.name, x.totalRead()));

     // Reset for testing
     Reads.clearAll();

   Storage model: in-memory state, async persistence behind the scenes.
   localStorage now → Capacitor Preferences later. Call sites stay sync.
   ============================================================ */

const Reads = (() => {
  "use strict";

  const STORAGE_KEY = "rbs.reads.v1";

  // ── UUID — prefer native, fall back to a hand-rolled v4 ──
  function uuid() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) {
      return crypto.randomUUID();
    }
    const a = crypto.getRandomValues(new Uint8Array(16));
    a[6] = (a[6] & 0x0f) | 0x40; // version 4
    a[8] = (a[8] & 0x3f) | 0x80; // variant 10
    const h = Array.from(a, b => b.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
  }

  function todayISO() {
    return new Date().toISOString().slice(0, 10);
  }

  // Short, readable random seed token — 6 hex chars from crypto entropy.
  // Used when the user rolls without providing their own seed text.
  // Stored in history so any roll is reproducible by reusing the token.
  function randomSeedToken() {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0].toString(16).padStart(8, "0").slice(0, 6);
  }

  // ── Filter descriptors ──
  // Engine filters are functions, which can't survive JSON serialization.
  // We persist filters as small descriptor objects and compile them back
  // into functions whenever a Read loads or its filters change.
  //
  //   { type: "testament",    value:  "ot" | "nt" }
  //   { type: "sections",     values: [ "wisdom", "gospels", ... ] }
  //   { type: "includeBooks", values: [ "Psalms" ] }   // ONLY these
  //   { type: "excludeBooks", values: [ "Leviticus" ] }
  const FILTER_FACTORIES = {
    testament: (d) => {
      const v = d.value;
      return (item) => RollEngine.TESTAMENT_OF[item.book] === v;
    },
    sections: (d) => {
      const vs = new Set(d.values || []);
      return (item) => vs.has(RollEngine.SECTION_OF[item.book]);
    },
    includeBooks: (d) => {
      const vs = new Set(d.values || []);
      return (item) => vs.has(item.book);
    },
    excludeBooks: (d) => {
      const vs = new Set(d.values || []);
      return (item) => !vs.has(item.book);
    },
  };

  function compileFilters(descriptors) {
    const fns = [];
    for (const d of descriptors || []) {
      const factory = FILTER_FACTORIES[d.type];
      if (factory) fns.push(factory(d));
    }
    return fns;
  }

  // ── Templates / presets ──
  // One-tap recipes that set dailyCount, weights, and filters all at once.
  // Pure data; UI just lists them and lets you apply one.
  const TEMPLATES = [
    {
      id: "full",        name: "Full Bible",         dailyCount: 3,
      blurb: "Roll the whole canon, no bias.",
      filters: [], weights: { books: {}, sections: {}, testaments: {} },
    },
    {
      id: "ot-only",     name: "Old Testament Only", dailyCount: 4,
      blurb: "All 39 books, 929 chapters.",
      filters: [{ type: "testament", value: "ot" }],
      weights: { books: {}, sections: {}, testaments: {} },
    },
    {
      id: "nt-month",    name: "NT in a Month",      dailyCount: 9,
      blurb: "260 chapters, ~30 days. Heavy daily load.",
      filters: [{ type: "testament", value: "nt" }],
      weights: { books: {}, sections: {}, testaments: {} },
    },
    {
      id: "gospels",     name: "Gospels Only",       dailyCount: 3,
      blurb: "Matthew, Mark, Luke, John.",
      filters: [{ type: "sections", values: ["gospels"] }],
      weights: { books: {}, sections: {}, testaments: {} },
    },
    {
      id: "wisdom",      name: "Wisdom Pursuit",     dailyCount: 3,
      blurb: "Job, Psalms, Proverbs, Ecclesiastes, Song of Solomon.",
      filters: [{ type: "sections", values: ["wisdom"] }],
      weights: { books: {}, sections: {}, testaments: {} },
    },
    {
      id: "psalms",      name: "Just Psalms",        dailyCount: 5,
      blurb: "150 chapters of prayer + praise.",
      filters: [{ type: "includeBooks", values: ["Psalms"] }],
      weights: { books: {}, sections: {}, testaments: {} },
    },
    {
      id: "minor-prophets", name: "Minor Prophets",  dailyCount: 2,
      blurb: "Hosea through Malachi. 67 chapters.",
      filters: [{ type: "sections", values: ["minor-prophets"] }],
      weights: { books: {}, sections: {}, testaments: {} },
    },
    {
      id: "major-prophets", name: "Major Prophets",  dailyCount: 4,
      blurb: "Isaiah, Jeremiah, Lamentations, Ezekiel, Daniel.",
      filters: [{ type: "sections", values: ["major-prophets"] }],
      weights: { books: {}, sections: {}, testaments: {} },
    },
    {
      id: "letters",     name: "All Letters",        dailyCount: 3,
      blurb: "Pauline + general epistles. 21 books.",
      filters: [{ type: "sections", values: ["pauline", "general"] }],
      weights: { books: {}, sections: {}, testaments: {} },
    },
    {
      id: "pentateuch",  name: "Pentateuch",         dailyCount: 3,
      blurb: "Genesis through Deuteronomy. The Law.",
      filters: [{ type: "sections", values: ["pentateuch"] }],
      weights: { books: {}, sections: {}, testaments: {} },
    },
  ];

  // ── Storage: hydrated once at load, written through on every change.
  //    Swap localStorage for Capacitor Preferences here; nothing else changes.
  function loadRaw() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      console.warn("[reads] storage parse failed, starting fresh:", e);
      return null;
    }
  }
  function persistRaw(data) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (e) {
      console.warn("[reads] persist failed:", e);
    }
  }

  // ── Read class ──
  // A Read is the long-running thing (your "Full Bible Run" or
  // "Wisdom Pursuit"). It owns its own engine and history.
  class Read {
    constructor(spec) {
      this.id         = spec.id || uuid();
      this.name       = spec.name || "Untitled Read";
      this.mode       = spec.mode || "completion";
      this.createdAt  = spec.createdAt || new Date().toISOString();
      this.settings   = Object.assign({
        dailyCount:  3,
        defaultSeed: "",   // optional. Pre-fills the per-roll seed input.
                          //  Blank → roll-time input wins; if that's also blank,
                          //  a random token is generated and recorded.
        weights:     { books: {}, sections: {}, testaments: {} },
        filters:     [],   // array of filter descriptors (see FILTER_FACTORIES)
        templateId:  null, // last-applied template id, for UI highlighting
      }, spec.settings || {});

      // Each Read gets its own engine — independent pool, weights, filters.
      this.engine = RollEngine.create();
      this.engine.setWeights(this.settings.weights);
      this._applyFiltersToEngine();

      // History is the source of truth. Pool state is DERIVED from it
      // so granular delete is a one-liner with zero desync risk.
      this._history = (spec.history || []).slice();
      this._rebuildPoolFromHistory();
    }

    // ── Internal: rebuild engine's pool from history ──
    _rebuildPoolFromHistory() {
      this.engine.pool.reset();
      for (const entry of this._history) {
        const [book, ch] = entry.item.split("|");
        this.engine.pool.markRead(book, parseInt(ch, 10));
      }
    }

    // ── Roll & commit ──
    // Rolls dailyCount (or n override) chapters and commits them to
    // history immediately. Trust-based: rolling IS the act of marking
    // them as your reading for today. Use deleteEntry to undo.
    //
    // Returns an array of { book, chapter, ref } — same shape as
    // RollEngine.rollN, with history entry id attached so the UI can
    // wire delete buttons directly.
    // Roll. Accepts opts.n (count override) and opts.seed (string override).
    // Seed precedence: explicit opts.seed → settings.defaultSeed → random token.
    // Every roll is seeded and the seed is recorded in history — no
    // unrecorded rolls. That means any past roll is exactly reproducible
    // by pasting its seed back in (given the same pool state).
    roll(opts) {
      // Back-compat: r.roll(4) still works as count.
      if (typeof opts === "number") opts = { n: opts };
      opts = opts || {};

      const count = opts.n != null ? opts.n : this.settings.dailyCount;

      let seed = (opts.seed != null) ? String(opts.seed).trim() : "";
      if (!seed) seed = (this.settings.defaultSeed || "").trim();
      // Caller can pre-declare that this seed was randomly generated
      // (e.g. the dice button in the UI pre-fills the field with a fresh
      // random token, which is still "random" even though the field
      // wasn't blank at roll time). If they don't pre-declare, we infer
      // from blank-field → engine generates → flag set.
      let seedWasGenerated = !!opts.seedWasGenerated;
      if (!seed) { seed = randomSeedToken(); seedWasGenerated = true; }

      RNG.setSeed(seed);

      const items = this.engine.rollN(count);
      if (items.length === 0) return [];

      const sessionId = uuid();
      const date      = todayISO();
      const weightsSnapshot = this.engine.getWeights();

      const committed = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const entry = {
          id:         uuid(),
          sessionId,
          date,
          rollIndex:  i,
          item:       `${it.book}|${it.chapter}`,
          ref:        it.ref,
          book:       it.book,
          chapter:    it.chapter,
          mode:       this.mode,
          weights:    weightsSnapshot,
          seed:       seed,
          seedWasGenerated,
        };
        this._history.push(entry);
        this.engine.pool.markRead(it.book, it.chapter);
        committed.push({ ...it, entryId: entry.id, sessionId, seed, seedWasGenerated });
      }

      Reads._save();
      return committed;
    }

    // Convenience: roll without committing. Useful for previewing what
    // a re-roll might look like. Pool is NOT touched.
    preview(n) {
      const count = n != null ? n : this.settings.dailyCount;
      return this.engine.rollN(count);
    }

    // ── History ──
    history(filter) {
      // Optional filter: { date, sessionId, book }. All keys ANDed.
      if (!filter) return this._history.slice();
      return this._history.filter(e => {
        if (filter.date      && e.date      !== filter.date)      return false;
        if (filter.sessionId && e.sessionId !== filter.sessionId) return false;
        if (filter.book      && e.book      !== filter.book)      return false;
        return true;
      });
    }

    // Group entries by session — most useful shape for rendering.
    // Returns array of { sessionId, date, mode, seed, weights, items: [...] }
    // ordered newest session first.
    sessions() {
      const map = new Map();
      for (const e of this._history) {
        if (!map.has(e.sessionId)) {
          map.set(e.sessionId, {
            sessionId: e.sessionId,
            date:      e.date,
            mode:      e.mode,
            seed:      e.seed,
            weights:   e.weights,
            items:     [],
          });
        }
        map.get(e.sessionId).items.push(e);
      }
      const out = Array.from(map.values());
      // Sort items within each session by rollIndex
      for (const s of out) s.items.sort((a, b) => a.rollIndex - b.rollIndex);
      // Sort sessions newest first by date+sessionId (sessionId is UUID,
      // not chronological, but within same day this is at least stable).
      out.sort((a, b) => b.date.localeCompare(a.date));
      return out;
    }

    // Granular delete. Removes the entry from history AND restores the
    // chapter to the rollable pool. Returns true if found+deleted.
    deleteEntry(entryId) {
      const idx = this._history.findIndex(e => e.id === entryId);
      if (idx < 0) return false;
      const e = this._history[idx];
      this._history.splice(idx, 1);
      this.engine.pool.markUnread(e.book, e.chapter);
      Reads._save();
      return true;
    }

    // Delete a whole session (all entries with that sessionId). All
    // chapters in the session go back into the pool.
    deleteSession(sessionId) {
      const removed = this._history.filter(e => e.sessionId === sessionId);
      if (removed.length === 0) return 0;
      this._history = this._history.filter(e => e.sessionId !== sessionId);
      for (const e of removed) this.engine.pool.markUnread(e.book, e.chapter);
      Reads._save();
      return removed.length;
    }

    // ── Stats ──
    // bookCount + progress are FILTER-AWARE — they reflect what's
    // actually rollable given the current Read's filters, not the raw
    // 66 books / 1189 chapters. So an NT-only Read shows d27 and out
    // of 260 chapters.
    totalRead()      { return this.engine.pool.totalRead(); }
    totalRemaining() { return this.engine.rollableRemaining(); }
    bookCount()      { return this.engine.rollableBookCount(); }
    progress() {
      const total     = this.engine.rollableTotal();
      const remaining = this.engine.rollableRemaining();
      const read      = total - remaining;
      return {
        read,
        remaining,
        total,
        percent:   total === 0 ? 0 : (read / total) * 100,
      };
    }

    // ── Settings ──
    // Update weights + push into the engine in one shot.
    setWeights(config) {
      this.settings.weights = config || { books: {}, sections: {}, testaments: {} };
      this.engine.setWeights(this.settings.weights);
      Reads._save();
    }

    // ── Filter descriptors → engine filter functions ──
    // Compiles settings.filters and pushes the resulting predicate
    // functions to the engine. Called on load + whenever filters change.
    _applyFiltersToEngine() {
      this.engine.clearFilters();
      for (const fn of compileFilters(this.settings.filters)) {
        this.engine.addFilter(fn);
      }
    }

    setFilters(descriptors) {
      this.settings.filters = Array.isArray(descriptors) ? descriptors.slice() : [];
      this.settings.templateId = null; // manual change → no longer matches a template
      this._applyFiltersToEngine();
      Reads._save();
    }

    // ── Templates ──
    // Applies a preset (weights + filters + dailyCount) in one go.
    // The user can still tweak settings afterward; we just stamp the
    // template id so the UI can show "Wisdom Pursuit ✓".
    applyTemplate(templateId) {
      const t = TEMPLATES.find(x => x.id === templateId);
      if (!t) return false;
      this.settings.dailyCount = t.dailyCount;
      this.settings.weights    = JSON.parse(JSON.stringify(t.weights));
      this.settings.filters    = JSON.parse(JSON.stringify(t.filters));
      this.settings.templateId = t.id;
      this.engine.setWeights(this.settings.weights);
      this._applyFiltersToEngine();
      Reads._save();
      return true;
    }

    // ── Serialization (used by Reads._save) ──
    // Filters are functions — not persistable. They're ephemeral per-session.
    // Weights, history, settings all round-trip cleanly through JSON.
    toJSON() {
      return {
        id:         this.id,
        name:       this.name,
        mode:       this.mode,
        createdAt:  this.createdAt,
        settings:   this.settings,
        history:    this._history,
      };
    }
  }

  // ── In-memory registry ──
  const byId = new Map();

  function hydrate() {
    const raw = loadRaw();
    if (!raw || !Array.isArray(raw.reads)) return;
    for (const spec of raw.reads) {
      const r = new Read(spec);
      byId.set(r.id, r);
    }
  }

  function _save() {
    persistRaw({
      version: 1,
      reads:   Array.from(byId.values(), r => r.toJSON()),
    });
  }

  function create(spec) {
    spec = spec || {};
    const read = new Read(spec);
    byId.set(read.id, read);
    _save();
    return read;
  }

  function list() {
    return Array.from(byId.values());
  }

  function get(id) {
    return byId.get(id) || null;
  }

  function remove(id) {
    if (!byId.has(id)) return false;
    byId.delete(id);
    _save();
    return true;
  }

  // Wipe everything — for testing. Confirms first to avoid accidents.
  function clearAll(confirmString) {
    if (confirmString !== "YES_WIPE") {
      console.warn("[reads] clearAll requires 'YES_WIPE' argument as confirmation");
      return false;
    }
    byId.clear();
    localStorage.removeItem(STORAGE_KEY);
    return true;
  }

  // Boot
  hydrate();

  return {
    create, list, get, remove, clearAll, _save,
    randomSeed: randomSeedToken,
    TEMPLATES,
    // Re-export from RollEngine for UI convenience (rendering section names etc.)
    SECTIONS:     RollEngine.SECTIONS,
    SECTION_OF:   RollEngine.SECTION_OF,
    TESTAMENT_OF: RollEngine.TESTAMENT_OF,
  };
})();

window.Reads = Reads;
