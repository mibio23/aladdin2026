/**
 * Base de données locale du mode sans Supabase (VITE_USE_LOCAL_MODE=true).
 *
 * Persiste toutes les "tables" et les fichiers téléversés dans IndexedDB
 * (base `aladdin-local`), avec un cache mémoire synchronisé. Les données de
 * démonstration sont semées au premier lancement puis restituées telles quelles :
 * tout ce que l'utilisateur crée ensuite survit aux rechargements.
 */

const DB_NAME = 'aladdin-local';
const STORE_NAME = 'kv';
const DB_VERSION = 1;
const FILE_KEY_PREFIX = 'file:';
const META_KEY = 'meta';

export type Row = Record<string, unknown>;

const tables = new Map<string, Row[]>();
/** "bucket/path" -> dataURL, hydraté depuis IndexedDB au démarrage. */
export const fileUrlCache = new Map<string, string>();

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB indisponible'));
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return dbPromise;
}

async function idbPut(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  return new Promise<T | undefined>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(key: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetAllKeys(): Promise<string[]> {
  const db = await openDb();
  return new Promise<string[]>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAllKeys();
    req.onsuccess = () => resolve(req.result.map((k) => String(k)));
    req.onerror = () => reject(req.error);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Accès aux tables
// ─────────────────────────────────────────────────────────────────────────────

export function getTable(name: string): Row[] {
  return tables.get(name) ?? [];
}

export function setTable(name: string, rows: Row[]): void {
  tables.set(name, rows);
  void idbPut(name, rows);
}

// ─────────────────────────────────────────────────────────────────────────────
// Fichiers (storage local)
// ─────────────────────────────────────────────────────────────────────────────

export async function putFile(bucket: string, path: string, dataUrl: string): Promise<void> {
  fileUrlCache.set(`${bucket}/${path}`, dataUrl);
  await idbPut(`${FILE_KEY_PREFIX}${bucket}/${path}`, dataUrl);
}

export async function removeFile(bucket: string, path: string): Promise<void> {
  fileUrlCache.delete(`${bucket}/${path}`);
  await idbDelete(`${FILE_KEY_PREFIX}${bucket}/${path}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Amorçage
// ─────────────────────────────────────────────────────────────────────────────

let readyPromise: Promise<void> | null = null;

/** Prêt quand les tables et fichiers sont chargés (et semés au 1er lancement). */
export function localDbReady(): Promise<void> {
  if (!readyPromise) {
    readyPromise = boot();
  }
  return readyPromise;
}

async function boot(): Promise<void> {
  try {
    const keys = await idbGetAllKeys();
    await Promise.all(
      keys.map(async (key) => {
        if (key.startsWith(FILE_KEY_PREFIX)) {
          const dataUrl = await idbGet<string>(key);
          if (dataUrl) fileUrlCache.set(key.slice(FILE_KEY_PREFIX.length), dataUrl);
        } else if (key !== META_KEY) {
          const rows = await idbGet<Row[]>(key);
          if (Array.isArray(rows)) tables.set(key, rows);
        }
      })
    );

    const meta = await idbGet<{ seeded: boolean; version: number }>(META_KEY);
    if (!meta) {
      await seed();
      await idbPut(META_KEY, { seeded: true, version: DB_VERSION, seededAt: new Date().toISOString() });
    }
  } catch (error) {
    // Mode dégradé : tables vides en mémoire plutôt qu'un crash au démarrage.
    console.warn('[Aladdin local] IndexedDB indisponible, données non persistées :', error);
  }
}

const CATEGORY_LABELS: Record<string, string> = {
  vehicules: 'Véhicules',
  immobilier: 'Immobilier',
  electronique: 'Électronique',
  telephone: 'Téléphones',
  informatique: 'Informatique',
  maison: 'Maison & Déco',
  mode: 'Mode & Beauté',
  emploi: 'Emploi',
  services: 'Services',
  loisirs: 'Loisirs & Sport',
  animaux: 'Animaux',
  alimentation: 'Alimentation',
  agriculture: 'Agriculture',
  materiel: 'Matériel professionnel',
  beaute: 'Beauté & Santé',
  bricolage: 'Bricolage & Jardin',
  enfant: 'Enfants & Puériculture',
  jeux: 'Jeux vidéo & Consoles',
  sport: 'Sport',
};

function labelFor(categoryId: string): string {
  return CATEGORY_LABELS[categoryId] ?? categoryId.charAt(0).toUpperCase() + categoryId.slice(1);
}

async function seed(): Promise<void> {
  // Imports dynamiques : évitent tout cycle d'import avec les modules qui
  // consomment le client Supabase.
  const [{ mockVehicleAnnouncements }, { generalAnnouncements }] = await Promise.all([
    import('@/data/mock/vehicleAnnouncements'),
    import('@/data/mock/generalAnnouncements'),
  ]);

  const now = new Date().toISOString();

  // ── Annonces (véhicules + générales) ────────────────────────────────────
  const vehicleRows: Row[] = mockVehicleAnnouncements.map((a) => ({
    ...a,
    attributes: undefined,
    vehicle_details: a.vehicleDetails,
    category_slug: a.category_id,
    subcategory_id: null,
    status: 'active',
    shop_id: null,
    global_announcement_number: null,
  }));
  const generalRows: Row[] = generalAnnouncements.map((a) => {
    const slug = String(a.categorySlug ?? 'divers');
    return {
      ...a,
      category_id: slug,
      category_slug: slug,
      subcategory_id: null,
      status: 'active',
      shop_id: null,
      global_announcement_number: null,
    };
  });
  const announcements = [...vehicleRows, ...generalRows];
  setTable('announcements', announcements);
  setTable('announcements_public', announcements);

  // ── Catégories référencées par les annonces (pour les jointures) ────────
  const categoryIds = Array.from(new Set(announcements.map((a) => String(a.category_id ?? '')))).filter(Boolean);
  const categories: Row[] = categoryIds.map((id, i) => ({
    id,
    name: labelFor(id),
    slug: id,
    description: null,
    icon: null,
    icon_name: null,
    image_url: null,
    parent_id: null,
    level: 0,
    is_active: true,
    is_featured: false,
    position_order: i + 1,
    sort_order: i + 1,
    created_at: now,
    updated_at: now,
  }));
  setTable('categories', categories);

  // ── Profils vendeurs ────────────────────────────────────────────────────
  const userIds = Array.from(new Set(announcements.map((a) => String(a.user_id ?? '')))).filter(Boolean);
  const profiles: Row[] = userIds.map((id, i) => ({
    id,
    email: `vendeur${i + 1}@aladdin.local`,
    full_name: `Vendeur Aladdin ${i + 1}`,
    first_name: 'Vendeur',
    last_name: `${i + 1}`,
    display_name: `Vendeur ${i + 1}`,
    avatar_url: `https://i.pravatar.cc/150?u=aladdin-${id}`,
    phone: `05550000${String(i).padStart(2, '0')}`,
    bio: 'Vendeur de démonstration (mode local).',
    wilaya: '16',
    commune: 'Alger',
    location: 'Alger',
    is_professional: i % 2 === 0,
    is_verified: true,
    created_at: now,
    updated_at: now,
  }));
  setTable('profiles', profiles);
  setTable(
    'profiles_public',
    profiles.map((p) => ({
      user_id: p.id,
      full_name: p.full_name,
      first_name: p.first_name,
      last_name: p.last_name,
      avatar_url: p.avatar_url,
      bio: p.bio,
      wilaya: p.wilaya,
      commune: p.commune,
      is_professional: p.is_professional,
      is_verified: p.is_verified,
      created_at: p.created_at,
    }))
  );

  // ── Boutiques de démonstration ──────────────────────────────────────────
  const shops: Row[] = [
    {
      id: 'shop-demo-1',
      owner_id: userIds[0] ?? 'u1',
      name: 'Garage Aladdin Motors',
      slug: 'garage-aladdin-motors',
      description: 'Vente et réparation de véhicules toutes marques à Alger.',
      rubrique: 'automobile',
      category: 'vehicules',
      wilaya: '16',
      city: 'Alger',
      address: 'Rue Didouche Mourad, Alger',
      phone: '0555112233',
      email: 'contact@aladdin-motors.dz',
      logo_url: 'https://images.unsplash.com/photo-1487754180451-c456f719a1fc?auto=format&fit=crop&q=80&w=400',
      image_url: 'https://images.unsplash.com/photo-1487754180451-c456f719a1fc?auto=format&fit=crop&q=80&w=1200',
      cover_url: 'https://images.unsplash.com/photo-1487754180451-c456f719a1fc?auto=format&fit=crop&q=80&w=1200',
      is_active: true,
      is_verified: true,
      rating: 4.6,
      reviews_count: 24,
      delivery_options: ['livraison'],
      payment_methods: ['espèces', 'virement'],
      opening_hours: {},
      shop_status: 'active',
      created_at: now,
      updated_at: now,
    },
    {
      id: 'shop-demo-2',
      owner_id: userIds[1] ?? 'u2',
      name: 'Aladdin Tech Store',
      slug: 'aladdin-tech-store',
      description: 'Smartphones, ordinateurs et accessoires à Oran.',
      rubrique: 'electronique',
      category: 'electronique',
      wilaya: '31',
      city: 'Oran',
      address: 'Boulevard de la Soummam, Oran',
      phone: '0661445566',
      email: 'contact@aladdin-tech.dz',
      logo_url: 'https://images.unsplash.com/photo-1498049794561-7780e7231661?auto=format&fit=crop&q=80&w=400',
      image_url: 'https://images.unsplash.com/photo-1498049794561-7780e7231661?auto=format&fit=crop&q=80&w=1200',
      cover_url: 'https://images.unsplash.com/photo-1498049794561-7780e7231661?auto=format&fit=crop&q=80&w=1200',
      is_active: true,
      is_verified: true,
      rating: 4.3,
      reviews_count: 11,
      delivery_options: ['livraison', 'point-relais'],
      payment_methods: ['espèces', 'carte'],
      opening_hours: {},
      shop_status: 'active',
      created_at: now,
      updated_at: now,
    },
    {
      id: 'shop-demo-3',
      owner_id: userIds[2] ?? 'u3',
      name: 'Déco Maison Aladdin',
      slug: 'deco-maison-aladdin',
      description: 'Meubles et décoration intérieure, Constantine.',
      rubrique: 'maison',
      category: 'maison',
      wilaya: '25',
      city: 'Constantine',
      address: 'Cité Daksi, Constantine',
      phone: '0770998877',
      email: 'contact@deco-aladdin.dz',
      logo_url: 'https://images.unsplash.com/photo-1586023492125-27b2c045efd7?auto=format&fit=crop&q=80&w=400',
      image_url: 'https://images.unsplash.com/photo-1586023492125-27b2c045efd7?auto=format&fit=crop&q=80&w=1200',
      cover_url: 'https://images.unsplash.com/photo-1586023492125-27b2c045efd7?auto=format&fit=crop&q=80&w=1200',
      is_active: true,
      is_verified: false,
      rating: 4.0,
      reviews_count: 5,
      delivery_options: ['livraison'],
      payment_methods: ['espèces'],
      opening_hours: {},
      shop_status: 'active',
      created_at: now,
      updated_at: now,
    },
  ];
  setTable('shops', shops);
  setTable('shop_reviews', []);

  // ── Offres de métiers / réparateurs ─────────────────────────────────────
  const jobOffers: Row[] = [
    {
      id: 'job-demo-1',
      user_id: userIds[0] ?? 'u1',
      title: 'Plombier chauffagiste — dépannage 24/7',
      description: 'Installation et dépannage sanitaire et chauffage. Devis gratuit.',
      profession: 'plombier',
      phone_numbers: ['0555112233'],
      email: 'plombier@aladdin.local',
      location: 'Alger',
      wilaya: '16',
      salary: null,
      images: [],
      logo_url: null,
      is_active: true,
      is_graduate: true,
      home_service: true,
      years_experience: 12,
      experience_level: 'expert',
      views_count: 42,
      created_at: now,
      updated_at: now,
    },
    {
      id: 'job-demo-2',
      user_id: userIds[1] ?? 'u2',
      title: 'Électricien certifié — mise aux normes',
      description: 'Travaux électriques domestiques et tertiaires, mise aux normes NF C.',
      profession: 'electricien',
      phone_numbers: ['0661445566'],
      email: 'electricien@aladdin.local',
      location: 'Oran',
      wilaya: '31',
      salary: null,
      images: [],
      logo_url: null,
      is_active: true,
      is_graduate: true,
      home_service: true,
      years_experience: 8,
      experience_level: 'confirme',
      views_count: 17,
      created_at: now,
      updated_at: now,
    },
    {
      id: 'job-demo-3',
      user_id: userIds[2] ?? 'u3',
      title: 'Mécanicien auto toutes marques',
      description: 'Diagnostic électronique, révision, freinage, climatisation.',
      profession: 'mecanicien',
      phone_numbers: ['0770998877'],
      email: 'mecanicien@aladdin.local',
      location: 'Constantine',
      wilaya: '25',
      salary: null,
      images: [],
      logo_url: null,
      is_active: true,
      is_graduate: false,
      home_service: false,
      years_experience: 15,
      experience_level: 'expert',
      views_count: 63,
      created_at: now,
      updated_at: now,
    },
  ];
  setTable('professional_job_offers', jobOffers);

  // ── Carrousel héro ──────────────────────────────────────────────────────
  setTable('hero_carousel_slides', [
    {
      id: 'hero-1',
      carousel_id: 1,
      image_url: 'https://images.unsplash.com/photo-1449965408869-eaa3f722e40d?auto=format&fit=crop&q=80&w=1600',
      title: 'Achetez et vendez partout en Algérie',
      text_position: 'bottom-left',
      text_style: 'bold',
      text_color: '#ffffff',
      font_size: 'text-4xl',
      font_family: null,
      animation_type: 'fade',
      display_order: 1,
      is_active: true,
      start_at: null,
      end_at: null,
      created_at: now,
      updated_at: now,
    },
    {
      id: 'hero-2',
      carousel_id: 1,
      image_url: 'https://images.unsplash.com/photo-1556761175-5973dc0f32e7?auto=format&fit=crop&q=80&w=1600',
      title: 'Des milliers d\'annonces vérifiées',
      text_position: 'bottom-left',
      text_style: 'bold',
      text_color: '#ffffff',
      font_size: 'text-4xl',
      font_family: null,
      animation_type: 'fade',
      display_order: 2,
      is_active: true,
      start_at: null,
      end_at: null,
      created_at: now,
      updated_at: now,
    },
    {
      id: 'hero-3',
      carousel_id: 1,
      image_url: 'https://images.unsplash.com/photo-1521737604893-d14cc237f11d?auto=format&fit=crop&q=80&w=1600',
      title: 'Créez votre boutique professionnelle',
      text_position: 'bottom-left',
      text_style: 'bold',
      text_color: '#ffffff',
      font_size: 'text-4xl',
      font_family: null,
      animation_type: 'fade',
      display_order: 3,
      is_active: true,
      start_at: null,
      end_at: null,
      created_at: now,
      updated_at: now,
    },
  ]);
  setTable('hero_carousel_settings', [{ id: 'settings-1', carousel_id: 1, autoplay: true, interval_ms: 6000, is_active: true, created_at: now, updated_at: now }]);

  // ── Recherche ───────────────────────────────────────────────────────────
  setTable('popular_keywords', [
    { id: 'kw-1', keyword: 'voiture', search_count: 320 },
    { id: 'kw-2', keyword: 'appartement', search_count: 240 },
    { id: 'kw-3', keyword: 'iphone', search_count: 198 },
    { id: 'kw-4', keyword: 'meuble', search_count: 121 },
    { id: 'kw-5', keyword: 'pc gamer', search_count: 95 },
  ]);
  setTable('search_suggestions', [
    { id: 'sg-1', suggested_query: 'voiture occasion alger', confidence_score: 0.9 },
    { id: 'sg-2', suggested_query: 'studio à louer', confidence_score: 0.8 },
    { id: 'sg-3', suggested_query: 'iphone 15 pro max', confidence_score: 0.95 },
  ]);

  // ── Tables vides mais fonctionnelles (CRUD local) ───────────────────────
  setTable('conversations', []);
  setTable('messages', []);
  setTable('announcement_favorites', []);
  setTable('pro_favorites', []);
  setTable('shop_favorites', []);
  setTable('notifications', []);
  setTable('reports', []);
  setTable('bookings', []);
  setTable('availability_slots', []);
  setTable('blocked_dates', []);
  setTable('user_presence', []);
  setTable('user_roles', []);
  setTable('user_privacy_consents', []);
  setTable('user_search_patterns', []);
  setTable('search_queries', []);
  setTable('search_results_clicks', []);
  setTable('contact_requests', []);
  setTable('business_contacts', []);
  setTable('advertising_banners', []);
  setTable('advertising_banner_translations', []);
  setTable('site_settings', []);
  setTable('categories_with_translations', []);
  setTable('category_translations', []);
  setTable('security_audit_log', []);
  setTable('ai_learning_data', []);
}
