/**
 * Tests du client Supabase local (mode sans base de données).
 * La couche IndexedDB est remplacée par un stockage mémoire : on teste la
 * logique du builder de requêtes, de l'auth et des jointures embarquées.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const memTables = new Map<string, Array<Record<string, unknown>>>();
const savedAuthUsers: Array<Record<string, unknown>> = [];

vi.mock("./localDb", () => ({
  localDbReady: async () => undefined,
  getTable: (name: string) => memTables.get(name) ?? [],
  setTable: (name: string, rows: Array<Record<string, unknown>>) => {
    memTables.set(name, rows);
  },
  putFile: async () => undefined,
  removeFile: async () => undefined,
  fileUrlCache: new Map<string, string>(),
}));

import { localSupabaseClient } from "./localClient";

const uid = "11111111-1111-1111-1111-111111111111";
const uid2 = "22222222-2222-2222-2222-222222222222";

beforeEach(() => {
  memTables.clear();
  memTables.set("profiles", [
    { id: uid, full_name: "Vendeur Un", avatar_url: null },
    { id: uid2, full_name: "Vendeur Deux", avatar_url: null },
  ]);
  memTables.set("announcements", [
    { id: "a1", title: "Voiture", price: 1000, user_id: uid, category_id: "vehicules", created_at: "2026-01-01", views_count: 5, status: "active" },
    { id: "a2", title: "Vélo", price: 50, user_id: uid2, category_id: "loisirs", created_at: "2026-01-02", views_count: 3, status: "active" },
    { id: "a3", title: "Canapé", price: 200, user_id: uid, category_id: "maison", created_at: "2026-01-03", views_count: 0, status: "inactive" },
  ]);
  // l'auth locale persiste ses utilisateurs via setTable('_auth_users', ...)
  memTables.set("_auth_users", savedAuthUsers.splice(0, savedAuthUsers.length));
});

describe("Client local — builder de requêtes", () => {
  it("select * retourne toutes les lignes", async () => {
    const { data, error } = await localSupabaseClient.from("announcements").select("*");
    expect(error).toBeNull();
    expect(data).toHaveLength(3);
  });

  it("eq filtre et order trie", async () => {
    const { data } = await localSupabaseClient
      .from("announcements")
      .select("*")
      .eq("user_id", uid)
      .order("created_at", { ascending: false });
    expect(data).toHaveLength(2);
    expect((data as Array<Record<string, unknown>>)[0].id).toBe("a3");
  });

  it("neq / in / gte fonctionnent", async () => {
    const neq = await localSupabaseClient.from("announcements").select("id").neq("status", "inactive");
    expect(neq.data).toHaveLength(2);

    const inFilter = await localSupabaseClient.from("announcements").select("id").in("id", ["a1", "a3"]);
    expect(inFilter.data).toHaveLength(2);

    const gte = await localSupabaseClient.from("announcements").select("id").gte("price", 200);
    expect(gte.data).toHaveLength(2);
  });

  it("limit et count exact", async () => {
    const { data, count } = await localSupabaseClient
      .from("announcements")
      .select("*", { count: "exact" })
      .limit(2);
    expect(data).toHaveLength(2);
    expect(count).toBe(3);
  });

  it("single renvoie une erreur si vide, maybeSingle renvoie null", async () => {
    const vide = await localSupabaseClient.from("announcements").select("*").eq("id", "inexistant").single();
    expect(vide.error).not.toBeNull();

    const peutEtre = await localSupabaseClient.from("announcements").select("*").eq("id", "inexistant").maybeSingle();
    expect(peutEtre.data).toBeNull();
    expect(peutEtre.error).toBeNull();
  });

  it("insert assigne id + created_at et persiste", async () => {
    const { data, error } = await localSupabaseClient
      .from("announcements")
      .insert({ title: "Nouvelle", price: 10, user_id: uid, status: "active" } as Record<string, unknown>);
    expect(error).toBeNull();
    const inséré = data as Record<string, unknown>;
    expect(inséré.id).toBeTruthy();
    expect(inséré.created_at).toBeTruthy();

    const total = await localSupabaseClient.from("announcements").select("id", { count: "exact", head: true });
    expect(total.count).toBe(4);
  });

  it("update modifie les lignes filtrées", async () => {
    await localSupabaseClient.from("announcements").update({ price: 999 } as Record<string, unknown>).eq("id", "a1");
    const { data } = await localSupabaseClient.from("announcements").select("*").eq("id", "a1").single();
    expect((data as Record<string, unknown>).price).toBe(999);
  });

  it("upsert met à jour sur la clé de conflit, sinon insère", async () => {
    await localSupabaseClient
      .from("announcements")
      .upsert({ id: "a1", title: "Voiture modifiée" } as Record<string, unknown>, { onConflict: "id" });
    let { data } = await localSupabaseClient.from("announcements").select("*").eq("id", "a1").single();
    expect((data as Record<string, unknown>).title).toBe("Voiture modifiée");

    await localSupabaseClient
      .from("announcements")
      .upsert({ id: "a9", title: "Créée par upsert" } as Record<string, unknown>, { onConflict: "id" });
    ({ data } = await localSupabaseClient.from("announcements").select("*").eq("id", "a9").single());
    expect((data as Record<string, unknown>).title).toBe("Créée par upsert");
  });

  it("delete supprime les lignes filtrées", async () => {
    await localSupabaseClient.from("announcements").delete().eq("status", "inactive");
    const { count } = await localSupabaseClient.from("announcements").select("id", { count: "exact", head: true });
    expect(count).toBe(2);
  });
});

describe("Client local — jointures embarquées", () => {
  it("profiles(*) rejoint sur user_id", async () => {
    const { data } = await localSupabaseClient.from("announcements").select("*, profiles(*)").eq("id", "a1").single();
    const ligne = data as Record<string, unknown>;
    const profil = ligne.profiles as Record<string, unknown> | undefined;
    expect(profil).toBeDefined();
    expect(profil?.full_name).toBe("Vendeur Un");
  });

  it("la projection de colonnes explicites ne garde que celles-ci", async () => {
    const { data } = await localSupabaseClient.from("announcements").select("id, title").eq("id", "a2").single();
    const ligne = data as Record<string, unknown>;
    expect(Object.keys(ligne).sort()).toEqual(["id", "title"]);
  });
});

describe("Client local — authentification", () => {
  it("signUp crée un utilisateur, une session et un profil", async () => {
    const { data, error } = await localSupabaseClient.auth.signUp({
      email: "test@example.com",
      password: "motdepasse",
      options: { data: { full_name: "Test Utilisateur" } },
    });
    expect(error).toBeNull();
    expect(data.user?.email).toBe("test@example.com");
    expect(data.session).not.toBeNull();

    const session = await localSupabaseClient.auth.getSession();
    expect(session.data.session?.user.email).toBe("test@example.com");

    const profils = await localSupabaseClient.from("profiles").select("*").eq("id", data.user!.id);
    expect(profils.data).toHaveLength(1);
  });

  it("signUp refuse un email déjà utilisé", async () => {
    await localSupabaseClient.auth.signUp({ email: "doublon@example.com", password: "azerty123" });
    const second = await localSupabaseClient.auth.signUp({ email: "doublon@example.com", password: "azerty123" });
    expect(second.error).not.toBeNull();
  });

  it("signInWithPassword valide les identifiants", async () => {
    await localSupabaseClient.auth.signUp({ email: "user@test.com", password: "azerty123" });
    await localSupabaseClient.auth.signOut();

    const mauvais = await localSupabaseClient.auth.signInWithPassword({ email: "user@test.com", password: "faux" });
    expect(mauvais.error).not.toBeNull();

    const bon = await localSupabaseClient.auth.signInWithPassword({ email: "user@test.com", password: "azerty123" });
    expect(bon.error).toBeNull();
    expect(bon.data.session).not.toBeNull();
  });

  it("signOut efface la session et notifie", async () => {
    await localSupabaseClient.auth.signUp({ email: "event@test.com", password: "azerty123" });
    const evenements: string[] = [];
    localSupabaseClient.auth.onAuthStateChange((event) => {
      evenements.push(event);
    });
    await localSupabaseClient.auth.signOut();
    expect(evenements).toContain("SIGNED_OUT");
    const session = await localSupabaseClient.auth.getSession();
    expect(session.data.session).toBeNull();
  });
});

describe("Client local — rpc", () => {
  it("increment_view_count incrémente et persiste", async () => {
    await localSupabaseClient.rpc("increment_view_count", { announcement_uuid: "a1" });
    const { data } = await localSupabaseClient.from("announcements").select("views_count").eq("id", "a1").single();
    expect((data as Record<string, unknown>).views_count).toBe(6);
  });

  it("get_announcement_with_protected_contact retourne un tableau", async () => {
    const { data } = await localSupabaseClient.rpc("get_announcement_with_protected_contact", { announcement_id: "a1" });
    expect(Array.isArray(data)).toBe(true);
    expect((data as Array<Record<string, unknown>>).length).toBe(1);
  });
});
