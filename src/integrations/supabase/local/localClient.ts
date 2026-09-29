/**
 * Client Supabase local — remplace @supabase/supabase-js quand
 * VITE_USE_LOCAL_MODE=true. Implémente le sous-ensemble de l'API réellement
 * utilisé par l'application (PostgREST builder, auth, storage, realtime, rpc)
 * au-dessus de la base IndexedDB locale.
 *
 * Toute donnée créée (comptes, annonces, favoris, messages…) est persistée
 * dans le navigateur et survit aux rechargements.
 */

import {
  localDbReady,
  getTable,
  setTable,
  putFile,
  removeFile,
  fileUrlCache,
  type Row,
} from './localDb';

type Filter = { col: string; op: string; val: unknown };
type OrderSpec = { col: string; ascending: boolean };
type PostgrestError = { message: string; code?: string; details?: unknown; hint?: unknown };

const UUID = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/** Comparaison souple : '16' == 16, true == 'true' (les filtres arrivent en string). */
function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null);
  }
  return String(a) === String(b);
}

function toComparable(v: unknown): string | number {
  if (typeof v === 'number') return v;
  const s = v === null || v === undefined ? '' : String(v);
  const n = Number(s);
  return s !== '' && !Number.isNaN(n) ? n : s.toLowerCase();
}

function likeToRegExp(pattern: string, caseInsensitive: boolean): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '[\\s\\S]*');
  return new RegExp(`^${escaped}$`, caseInsensitive ? 'i' : undefined);
}

function evalFilter(row: Row, f: Filter): boolean {
  const value = row[f.col];
  switch (f.op) {
    case 'eq':
      return looseEqual(value, f.val);
    case 'neq':
      return !looseEqual(value, f.val);
    case 'is':
      return (value ?? null) === (f.val ?? null);
    case 'in': {
      const list = Array.isArray(f.val) ? f.val : String(f.val).split(',');
      return list.some((v) => looseEqual(value, v));
    }
    case 'gt':
      return toComparable(value) > toComparable(f.val);
    case 'gte':
      return toComparable(value) >= toComparable(f.val);
    case 'lt':
      return toComparable(value) < toComparable(f.val);
    case 'lte':
      return toComparable(value) <= toComparable(f.val);
    case 'like':
      return likeToRegExp(String(f.val), false).test(String(value ?? ''));
    case 'ilike':
      return likeToRegExp(String(f.val), true).test(String(value ?? ''));
    case 'contains': {
      const list = Array.isArray(value) ? value : [];
      const wanted = Array.isArray(f.val) ? f.val : [f.val];
      return wanted.every((w) => list.some((v) => looseEqual(v, w)));
    }
    default:
      return true;
  }
}

/** Analyse une expression `or` PostgREST : "col.op.val,col2.op2.val2". */
function parseOr(expr: string): Filter[] {
  return expr
    .replace(/^\(?|\)?$/g, '')
    .split(',')
    .map((part) => {
      const segments = part.split('.');
      // Dernier segment = valeur, avant-dernier = opérateur, le reste = colonne.
      const val = segments.pop() ?? '';
      const op = segments.pop() ?? 'eq';
      return { col: segments.join('.'), op, val: val === 'null' ? null : val };
    })
    .filter((f) => f.col);
}

// ─────────────────────────────────────────────────────────────────────────────
// Résolution des jointures embarquées (select `table(...)` / `alias:table(...)`)
// ─────────────────────────────────────────────────────────────────────────────

const JOIN_RULES: Array<{ table: string; keys: string[] }> = [
  { table: 'profiles_public', keys: ['user_id'] },
  { table: 'profiles', keys: ['user_id', 'owner_id', 'sender_id', 'receiver_id', 'reviewer_id'] },
  { table: 'announcements', keys: ['announcement_id', 'ad_id'] },
  { table: 'shops', keys: ['shop_id'] },
  { table: 'categories', keys: ['category_id', 'parent_id'] },
  { table: 'conversations', keys: ['conversation_id'] },
  { table: 'professional_job_offers', keys: ['job_offer_id', 'offer_id', 'subject_id'] },
];

function resolveEmbedded(source: Row, target: string, fkHint: string | null): Row | null {
  const rules = JOIN_RULES.filter((r) => r.table === target);
  const candidates: string[] = [];
  if (fkHint) {
    // ex: fk_announcements_category → on retient la colonne *_id correspondant à la cible.
    const snakeTarget = target.replace(/_/g, '');
    const hintWords = fkHint.toLowerCase().split('_');
    if (hintWords.some((w) => snakeTarget.includes(w))) {
      for (const key of Object.keys(source)) {
        if (key.endsWith('_id') && key !== 'user_id') candidates.push(key);
      }
    }
  }
  candidates.push(...(rules[0]?.keys ?? []), `${target}_id`, `${target.replace(/_/g, '')}_id`);

  const targetRows = getTable(target);
  for (const key of candidates) {
    if (!(key in source) || source[key] === null || source[key] === undefined) continue;
    if (target === 'profiles_public') {
      const match = targetRows.find((t) => looseEqual(t.user_id, source[key]));
      if (match) return match;
    } else {
      const match = targetRows.find((t) => looseEqual(t.id, source[key]));
      if (match) return match;
    }
  }
  return null;
}

type SelectPart = {
  alias: string | null;
  column: string;
  embedded: string | null; // colonnes embarquées "…" ou '*'
  fkHint: string | null;
};

function parseSelect(columns: string): SelectPart[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of columns) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());

  return parts.map((part) => {
    const m = part.match(/^(?:([A-Za-z_][\w]*)\s*:\s*)?([A-Za-z_][\w]*)(?:!([A-Za-z_][\w]*))?(?:\((.*)\))?$/);
    if (!m) return { alias: null, column: part, embedded: null, fkHint: null };
    return {
      alias: m[1] ?? null,
      column: m[2],
      fkHint: m[3] ?? null,
      embedded: m[4] === undefined ? null : m[4],
    };
  });
}

function projectEmbedded(row: Row, part: SelectPart): Row | null {
  const joined = resolveEmbedded(row, part.column, part.fkHint);
  if (joined === null) return null;
  // Jointure plusieurs-à-un (clé étrangère sur la ligne source) → objet unique,
  // comme le renvoie PostgREST/supabase-js pour ce type de relation.
  return part.embedded === '*' || part.embedded === null ? joined : projectRow(joined, parseSelect(part.embedded));
}

function projectRow(row: Row, parts: SelectPart[]): Row {
  const out: Row = {};
  let star = false;
  for (const part of parts) {
    if (part.column === '*') {
      star = true;
      continue;
    }
    if (part.embedded !== null) {
      out[part.alias ?? part.column] = projectEmbedded(row, part);
      continue;
    }
    out[part.alias ?? part.column] = row[part.column];
  }
  if (star) Object.assign(out, row);
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Builder de requête (chaîne thenable : `await supabase.from('x').select()…`)
// ─────────────────────────────────────────────────────────────────────────────

type RunOptions = { count?: 'exact' | 'planned' | 'estimated' | null; head?: boolean };

class LocalQuery implements PromiseLike<{ data: unknown; error: PostgrestError | null; count: number | null; status: number; statusText: string }> {
  private filters: Filter[] = [];
  private orFilters: Filter[][] = [];
  private orders: OrderSpec[] = [];
  private limitCount: number | null = null;
  private rangeFrom: number | null = null;
  private rangeTo: number | null = null;
  private mode: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
  private selectColumns = '*';
  private payload: Row | Row[] | null = null;
  private runOptions: RunOptions = {};
  private singleMode: 'single' | 'maybe' | null = null;
  private onConflict = 'id';

  constructor(private table: string) {}

  // ── Lecture ───────────────────────────────────────────────────────────
  select(columns?: string, options?: RunOptions & { count?: 'exact' | 'planned' | 'estimated' }): this {
    this.mode = 'select';
    this.selectColumns = columns ?? '*';
    if (options) this.runOptions = options;
    return this;
  }

  insert(values: Row | Row[], options?: { count?: 'exact' | 'planned' | 'estimated'; returning?: string; onConflict?: string; defaultToNull?: boolean }): this {
    this.mode = 'insert';
    this.payload = values;
    if (options?.count) this.runOptions.count = options.count;
    return this;
  }

  upsert(values: Row | Row[], options?: { count?: 'exact' | 'planned' | 'estimated'; returning?: string; onConflict?: string; ignoreDuplicates?: boolean }): this {
    this.mode = 'upsert';
    this.payload = values;
    if (options?.onConflict) this.onConflict = options.onConflict;
    if (options?.count) this.runOptions.count = options.count;
    return this;
  }

  update(values: Row, options?: { count?: 'exact' | 'planned' | 'estimated'; returning?: string }): this {
    this.mode = 'update';
    this.payload = values;
    if (options?.count) this.runOptions.count = options.count;
    return this;
  }

  delete(options?: { count?: 'exact' | 'planned' | 'estimated'; returning?: string }): this {
    this.mode = 'delete';
    if (options?.count) this.runOptions.count = options.count;
    return this;
  }

  // ── Filtres ───────────────────────────────────────────────────────────
  eq(col: string, val: unknown): this { this.filters.push({ col, op: 'eq', val }); return this; }
  neq(col: string, val: unknown): this { this.filters.push({ col, op: 'neq', val }); return this; }
  gt(col: string, val: unknown): this { this.filters.push({ col, op: 'gt', val }); return this; }
  gte(col: string, val: unknown): this { this.filters.push({ col, op: 'gte', val }); return this; }
  lt(col: string, val: unknown): this { this.filters.push({ col, op: 'lt', val }); return this; }
  lte(col: string, val: unknown): this { this.filters.push({ col, op: 'lte', val }); return this; }
  like(col: string, val: string): this { this.filters.push({ col, op: 'like', val }); return this; }
  ilike(col: string, val: string): this { this.filters.push({ col, op: 'ilike', val }); return this; }
  is(col: string, val: unknown): this { this.filters.push({ col, op: 'is', val }); return this; }
  in(col: string, val: unknown[]): this { this.filters.push({ col, op: 'in', val }); return this; }
  contains(col: string, val: unknown[]): this { this.filters.push({ col, op: 'contains', val }); return this; }
  textSearch(col: string, query: string): this {
    const words = String(query).split(/\s+/).filter(Boolean);
    for (const w of words) this.filters.push({ col, op: 'ilike', val: `%${w}%` });
    return this;
  }
  or(expr: string): this {
    this.orFilters.push(parseOr(expr));
    return this;
  }
  not(col: string, op: string, val: unknown): this {
    this.filters.push({ col, op: op === 'eq' ? 'neq' : op === 'is' ? 'is' : `not-${op}`, val: op === 'is' ? null : val });
    if (op === 'is') this.filters[this.filters.length - 1].op = 'is-not-null';
    return this;
  }
  filter(name: string, op: string, val: unknown): this { return this.eq(name, val); }

  order(col: string, options?: { ascending?: boolean; nullsFirst?: boolean; foreignTable?: unknown }): this {
    this.orders.push({ col, ascending: options?.ascending ?? true });
    return this;
  }
  range(from: number, to: number): this {
    this.rangeFrom = from;
    this.rangeTo = to;
    return this;
  }
  limit(n: number, _options?: unknown): this {
    this.limitCount = n;
    return this;
  }
  single(): this { this.singleMode = 'single'; return this; }
  maybeSingle(): this { this.singleMode = 'maybe'; return this; }
  abortSignal(_signal: unknown): this { return this; }
  throwOnError(): this { return this; }

  // ── Exécution ─────────────────────────────────────────────────────────
  private matchRows(rows: Row[], avecPagination = true): Row[] {
    let out = rows.filter((row) => this.filters.every((f) => this.evalNot(row, f)));
    if (this.orFilters.length > 0) {
      out = out.filter((row) =>
        this.orFilters.every((group) => group.some((f) => this.evalNot(row, f)))
      );
    }
    for (const o of this.orders) {
      out = [...out].sort((a, b) => {
        const av = toComparable(a[o.col]);
        const bv = toComparable(b[o.col]);
        const cmp = av === bv ? 0 : av > bv ? 1 : -1;
        return o.ascending ? cmp : -cmp;
      });
    }
    if (!avecPagination) return out;
    let slice = out;
    if (this.rangeFrom !== null) {
      slice = this.rangeTo !== null ? slice.slice(this.rangeFrom, this.rangeTo + 1) : slice.slice(this.rangeFrom);
    }
    if (this.limitCount !== null) slice = slice.slice(0, this.limitCount);
    return slice;
  }

  private evalNot(row: Row, f: Filter): boolean {
    if (f.op === 'is-not-null') return row[f.col] !== null && row[f.col] !== undefined;
    if (f.op.startsWith('not-')) {
      return !evalFilter(row, { ...f, op: f.op.slice(4) });
    }
    return evalFilter(row, f);
  }

  private async run(): Promise<{ data: unknown; error: PostgrestError | null; count: number | null; status: number; statusText: string }> {
    await localDbReady();
    const rows = getTable(this.table);

    if (this.mode === 'select') {
      const matched = this.matchRows(rows);
      // count exact PostgREST : total des lignes filtrées, sans limit/range.
      const total = this.runOptions.count ? this.matchRows(rows, false).length : null;
      if (this.runOptions.head) {
        return { data: null, error: null, count: total, status: 200, statusText: 'OK' };
      }
      const parts = parseSelect(this.selectColumns);
      let projected: unknown = matched.map((r) => projectRow(r, parts));
      if (this.singleMode === 'single') {
        if (matched.length === 0) {
          return {
            data: null,
            error: { message: 'Aucune ligne trouvée (mode local)', code: 'PGRST116' },
            count: total, status: 406, statusText: 'Not Acceptable',
          };
        }
        projected = projectRow(matched[0], parts);
      } else if (this.singleMode === 'maybe') {
        projected = matched.length > 0 ? projectRow(matched[0], parts) : null;
      }
      return { data: projected, error: null, count: total, status: 200, statusText: 'OK' };
    }

    if (this.mode === 'insert') {
      const list = (Array.isArray(this.payload) ? this.payload : [this.payload]).filter(Boolean) as Row[];
      const now = new Date().toISOString();
      const prepared = list.map((r) => ({
        created_at: now,
        updated_at: now,
        ...r,
        id: (r.id ?? UUID()) as string,
      }));
      rows.push(...prepared);
      setTable(this.table, rows);
      const data = Array.isArray(this.payload) ? prepared : prepared[0];
      return { data, error: null, count: this.runOptions.count ? prepared.length : null, status: 201, statusText: 'Created' };
    }

    if (this.mode === 'update') {
      const values = this.payload ?? {};
      const now = new Date().toISOString();
      const matched = this.matchRows(rows);
      for (const row of matched) Object.assign(row, values, { updated_at: now });
      setTable(this.table, rows);
      return { data: matched, error: null, count: this.runOptions.count ? matched.length : null, status: 200, statusText: 'OK' };
    }

    if (this.mode === 'upsert') {
      const list = (Array.isArray(this.payload) ? this.payload : [this.payload]).filter(Boolean) as Row[];
      const now = new Date().toISOString();
      const result: Row[] = [];
      for (const item of list) {
        const key = this.onConflict;
        const existing = rows.find((r) => key in item && looseEqual(r[key], item[key]));
        if (existing) {
          Object.assign(existing, item, { updated_at: now });
          result.push(existing);
        } else {
          const prepared = { created_at: now, updated_at: now, ...item, id: (item.id ?? UUID()) as string };
          rows.push(prepared);
          result.push(prepared);
        }
      }
      setTable(this.table, rows);
      return { data: Array.isArray(this.payload) ? result : result[0], error: null, count: result.length, status: 200, statusText: 'OK' };
    }

    // delete
    const matched = this.matchRows(rows);
    const remaining = rows.filter((r) => !matched.includes(r));
    setTable(this.table, remaining);
    return { data: matched, error: null, count: this.runOptions.count ? matched.length : null, status: 200, statusText: 'OK' };
  }

  then<TResult1 = { data: unknown; error: PostgrestError | null; count: number | null; status: number; statusText: string }, TResult2 = never>(
    onfulfilled?: ((value: { data: unknown; error: PostgrestError | null; count: number | null; status: number; statusText: string }) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): PromiseLike<TResult1 | TResult2> {
    return this.run().then(onfulfilled ?? undefined, onrejected ?? undefined);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Authentification locale
// ─────────────────────────────────────────────────────────────────────────────

type LocalAuthUser = {
  id: string;
  email: string;
  password: string; // mode local : stockage en clair dans le navigateur de l'utilisateur
  aud: string;
  role: string;
  created_at: string;
  confirmed_at: string;
  last_sign_in_at: string;
  app_metadata: Record<string, unknown>;
  user_metadata: Record<string, unknown>;
};

type LocalSession = {
  access_token: string;
  token_type: string;
  expires_in: number;
  expires_at: number;
  refresh_token: string;
  user: Omit<LocalAuthUser, 'password'>;
};

type AuthChangeEvent = 'INITIAL_SESSION' | 'SIGNED_IN' | 'SIGNED_OUT' | 'USER_UPDATED' | 'PASSWORD_RECOVERY';
type AuthListener = (event: AuthChangeEvent, session: LocalSession | null) => void;

const authListeners = new Set<AuthListener>();

function authUsers(): Row[] { return getTable('_auth_users'); }
function saveAuthUsers(rows: Row[]): void { setTable('_auth_users', rows); }
function currentSession(): LocalSession | null {
  const rows = getTable('_auth_session');
  return (rows[0] as unknown as LocalSession) ?? null;
}
function saveSession(session: LocalSession | null): void {
  setTable('_auth_session', session ? [session as unknown as Row] : []);
}
function publicUser(u: LocalAuthUser): Omit<LocalAuthUser, 'password'> {
  const { password: _password, ...rest } = u;
  return rest;
}
function makeSession(u: LocalAuthUser): LocalSession {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: `local-${u.id}-${now}`,
    token_type: 'bearer',
    expires_in: 3600 * 24 * 30,
    expires_at: now + 3600 * 24 * 30,
    refresh_token: `local-refresh-${u.id}`,
    user: publicUser(u),
  };
}
function notifyAuth(event: AuthChangeEvent, session: LocalSession | null): void {
  for (const cb of authListeners) {
    try { cb(event, session); } catch (e) { console.warn('[Aladdin local] listener auth erreur', e); }
  }
}

const localAuth = {
  async getSession(): Promise<{ data: { session: LocalSession | null }; error: PostgrestError | null }> {
    await localDbReady();
    return { data: { session: currentSession() }, error: null };
  },

  async getUser(): Promise<{ data: { user: Omit<LocalAuthUser, 'password'> | null }; error: PostgrestError | null }> {
    await localDbReady();
    const session = currentSession();
    return { data: { user: session?.user ?? null }, error: null };
  },

  async signUp(credentials: { email: string; password: string; options?: { data?: Record<string, unknown> } }): Promise<{ data: { user: Omit<LocalAuthUser, 'password'> | null; session: LocalSession | null }; error: PostgrestError | null }> {
    await localDbReady();
    const email = credentials.email?.trim().toLowerCase();
    if (!email || !credentials.password) {
      return { data: { user: null, session: null }, error: { message: 'Email et mot de passe requis' } };
    }
    const users = authUsers();
    if (users.some((u) => String(u.email).toLowerCase() === email)) {
      return { data: { user: null, session: null }, error: { message: 'Cet email est déjà utilisé (mode local)' } };
    }
    const now = new Date().toISOString();
    const user: LocalAuthUser = {
      id: UUID(),
      email,
      password: credentials.password,
      aud: 'authenticated',
      role: 'authenticated',
      created_at: now,
      confirmed_at: now,
      last_sign_in_at: now,
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: { ...credentials.options?.data, email },
    };
    users.push(user as unknown as Row);
    saveAuthUsers(users);

    // Profil lié pour l'application
    const profiles = getTable('profiles');
    if (!profiles.some((p) => p.id === user.id)) {
      profiles.push({
        id: user.id,
        email,
        full_name: (credentials.options?.data?.full_name as string) ?? credentials.email.split('@')[0],
        first_name: (credentials.options?.data?.first_name as string) ?? null,
        last_name: (credentials.options?.data?.last_name as string) ?? null,
        avatar_url: null,
        phone: null,
        bio: null,
        wilaya: null,
        commune: null,
        is_professional: false,
        is_verified: false,
        created_at: now,
        updated_at: now,
      });
      setTable('profiles', profiles);
    }

    const session = makeSession(user);
    saveSession(session);
    notifyAuth('SIGNED_IN', session);
    return { data: { user: publicUser(user), session }, error: null };
  },

  async signInWithPassword(credentials: { email: string; password: string }): Promise<{ data: { user: Omit<LocalAuthUser, 'password'> | null; session: LocalSession | null }; error: PostgrestError | null }> {
    await localDbReady();
    const email = credentials.email?.trim().toLowerCase();
    const found = authUsers().find(
      (u) => String(u.email).toLowerCase() === email && u.password === credentials.password
    ) as unknown as LocalAuthUser | undefined;
    if (!found) {
      return { data: { user: null, session: null }, error: { message: 'Email ou mot de passe incorrect (mode local)' } };
    }
    found.last_sign_in_at = new Date().toISOString();
    const session = makeSession(found);
    saveSession(session);
    notifyAuth('SIGNED_IN', session);
    return { data: { user: publicUser(found), session }, error: null };
  },

  async signOut(_options?: unknown): Promise<{ error: PostgrestError | null }> {
    await localDbReady();
    saveSession(null);
    notifyAuth('SIGNED_OUT', null);
    return { error: null };
  },

  onAuthStateChange(callback: AuthListener): { data: { subscription: { unsubscribe: () => void } } } {
    authListeners.add(callback);
    // supabase-js émet INITIAL_SESSION juste après l'abonnement.
    void localDbReady().then(() => {
      try { callback('INITIAL_SESSION', currentSession()); } catch { /* ignore */ }
    });
    return {
      data: {
        subscription: {
          unsubscribe: () => { authListeners.delete(callback); },
        },
      },
    };
  },

  async updateUser(attributes: { data?: Record<string, unknown>; [key: string]: unknown }): Promise<{ data: { user: Omit<LocalAuthUser, 'password'> | null }; error: PostgrestError | null }> {
    await localDbReady();
    const session = currentSession();
    if (!session) return { data: { user: null }, error: { message: 'Non connecté (mode local)' } };
    const users = authUsers();
    const found = users.find((u) => u.id === session.user.id) as unknown as LocalAuthUser | undefined;
    if (!found) return { data: { user: null }, error: { message: 'Utilisateur introuvable' } };
    if (attributes.data) found.user_metadata = { ...found.user_metadata, ...attributes.data };
    if (typeof attributes.email === 'string' && attributes.email) found.email = attributes.email;
    saveAuthUsers(users);
    const updated = makeSession(found);
    saveSession(updated);
    notifyAuth('USER_UPDATED', updated);
    return { data: { user: publicUser(found) }, error: null };
  },

  async resetPasswordForEmail(_email: string, _options?: unknown): Promise<{ data: unknown; error: PostgrestError | null }> {
    return { data: {}, error: null };
  },

  async setSession(_session: unknown): Promise<{ data: { session: LocalSession | null }; error: PostgrestError | null }> {
    return { data: { session: currentSession() }, error: null };
  },

  async signInWithOAuth(_params: unknown): Promise<{ data: { url: string }; error: PostgrestError | null }> {
    return { data: { url: '' }, error: { message: 'OAuth non supporté en mode local' } };
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Storage local (images téléversées → IndexedDB, URL = dataURL)
// ─────────────────────────────────────────────────────────────────────────────

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

const localStorageApi = {
  from(bucket: string) {
    return {
      async upload(path: string, file: Blob | File | ArrayBuffer | string): Promise<{ data: { path: string } | null; error: PostgrestError | null }> {
        try {
          await localDbReady();
          let blob: Blob;
          if (file instanceof Blob) blob = file;
          else if (file instanceof ArrayBuffer) blob = new Blob([file]);
          else blob = new Blob([file]);
          const dataUrl = await blobToDataUrl(blob);
          await putFile(bucket, path, dataUrl);
          return { data: { path }, error: null };
        } catch (e) {
          return { data: null, error: { message: `Échec du téléversement local : ${String(e)}` } };
        }
      },
      getPublicUrl(path: string): { data: { publicUrl: string } } {
        const cached = fileUrlCache.get(`${bucket}/${path}`);
        return { data: { publicUrl: cached ?? `local://${bucket}/${path}` } };
      },
      async remove(path: string | string[]): Promise<{ data: unknown; error: PostgrestError | null }> {
        await localDbReady();
        const paths = Array.isArray(path) ? path : [path];
        for (const p of paths) await removeFile(bucket, p);
        return { data: paths, error: null };
      },
      async list(): Promise<{ data: Array<{ name: string; id: string | null }>; error: PostgrestError | null }> {
        await localDbReady();
        const entries = Array.from(fileUrlCache.keys())
          .filter((k) => k.startsWith(`${bucket}/`))
          .map((k) => ({ name: k.slice(bucket.length + 1), id: null }));
        return { data: entries, error: null };
      },
      async download(path: string): Promise<{ data: Blob | null; error: PostgrestError | null }> {
        await localDbReady();
        const dataUrl = fileUrlCache.get(`${bucket}/${path}`);
        if (!dataUrl) return { data: null, error: { message: 'Fichier local introuvable' } };
        const res = await fetch(dataUrl);
        return { data: await res.blob(), error: null };
      },
    };
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// Realtime (no-op : pas de websocket en mode local)
// ─────────────────────────────────────────────────────────────────────────────

type ChannelCallback = (...args: unknown[]) => void;

class LocalChannel {
  private handlers: Array<{ event: string; cb: ChannelCallback }> = [];
  constructor(public topic: string) {}
  on(_type: string, _filter: unknown, cb?: ChannelCallback): this {
    if (cb) this.handlers.push({ event: _type, cb });
    return this;
  }
  subscribe(statusCb?: (status: string, err?: Error) => void): { unsubscribe: () => void; activeState?: string } {
    queueMicrotask(() => statusCb?.('SUBSCRIBED'));
    return { unsubscribe: () => { /* no-op */ }, activeState: 'joined' };
  }
  unsubscribe(): Promise<'ok'> { return Promise.resolve('ok'); }
  send(): Promise<{ error: null }> { return Promise.resolve({ error: null }); }
  track(): Promise<{ error: null }> { return Promise.resolve({ error: null }); }
}

// ─────────────────────────────────────────────────────────────────────────────
// RPC locaux
// ─────────────────────────────────────────────────────────────────────────────

function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const s = String(phone);
  if (s.length <= 4) return s;
  return `${s.slice(0, 2)}•• ••• •• ${s.slice(-2)}`;
}

async function localRpc(fn: string, params: Record<string, unknown> = {}): Promise<{ data: unknown; error: PostgrestError | null }> {
  await localDbReady();
  const idParam = params.announcement_uuid ?? params.announcement_id ?? params.p_announcement_id ?? params.id;
  switch (fn) {
    case 'increment_view_count': {
      const rows = getTable('announcements');
      const row = rows.find((r) => looseEqual(r.id, idParam));
      if (row) {
        row.views_count = Number(row.views_count ?? 0) + 1;
        setTable('announcements', rows);
        const pub = getTable('announcements_public');
        const prow = pub.find((r) => looseEqual(r.id, idParam));
        if (prow) { prow.views_count = row.views_count; setTable('announcements_public', pub); }
      }
      return { data: true, error: null };
    }
    case 'increment_shop_view_count': {
      const rows = getTable('shops');
      const shopId = params.shop_uuid ?? params.shop_id ?? params.p_shop_id ?? idParam;
      const row = rows.find((r) => looseEqual(r.id, shopId));
      if (row) { row.views_count = Number(row.views_count ?? 0) + 1; setTable('shops', rows); }
      return { data: true, error: null };
    }
    case 'increment_professional_job_offer_view_count': {
      const rows = getTable('professional_job_offers');
      const offerId = params.offer_uuid ?? params.offer_id ?? params.p_offer_id ?? idParam;
      const row = rows.find((r) => looseEqual(r.id, offerId));
      if (row) { row.views_count = Number(row.views_count ?? 0) + 1; setTable('professional_job_offers', rows); }
      return { data: true, error: null };
    }
    case 'get_announcement_with_protected_contact': {
      const rows = getTable('announcements');
      const row = rows.find((r) => looseEqual(r.id, idParam));
      return { data: row ? [row] : [], error: null };
    }
    case 'get_public_profile_data':
    case 'get_masked_profile_contact': {
      const userId = params.p_user_id ?? params.user_id ?? params.profile_uuid;
      const profile = getTable('profiles').find((r) => looseEqual(r.id, userId)) ?? null;
      if (fn === 'get_masked_profile_contact' && profile) {
        return { data: { ...profile, phone: maskPhone(profile.phone as string) }, error: null };
      }
      return { data: profile, error: null };
    }
    case 'mask_phone_number':
      return { data: maskPhone(params.phone as string), error: null };
    case 'get_global_listing_total': {
      const n = getTable('announcements_public').filter((r) => r.status === undefined || looseEqual(r.status, 'active')).length;
      return { data: n, error: null };
    }
    case 'request_contact_access':
    case 'rate_limit_contact_access':
    case 'log_security_event':
    case 'admin_set_profile_locked':
      return { data: true, error: null };
    case 'get_security_audit_for_profile':
      return { data: [], error: null };
    default:
      console.debug(`[Aladdin local] rpc non implémenté : ${fn}`);
      return { data: null, error: null };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Point d'entrée
// ─────────────────────────────────────────────────────────────────────────────

export const localSupabaseClient = {
  from: (table: string) => new LocalQuery(table),
  rpc: (fn: string, params?: Record<string, unknown>) => localRpc(fn, params),
  channel: (topic: string) => new LocalChannel(topic),
  removeChannel: (_channel: unknown) => Promise.resolve('ok'),
  removeAllChannels: () => Promise.resolve('ok' as const),
  getChannels: () => [] as unknown[],
  auth: localAuth,
  storage: localStorageApi,
  functions: { invoke: async () => ({ data: null, error: { message: 'Edge Functions non supportées en mode local' } }) },
  realtime: { connect: () => {}, disconnect: () => {} },
};

console.info(
  '%c[Aladdin] Mode local actif — les données sont persistées dans ce navigateur (IndexedDB), sans Supabase.',
  'color:#2563eb;font-weight:bold'
);
