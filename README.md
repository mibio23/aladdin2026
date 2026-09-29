# Aladdin — Annonces classées Algérie

Application React 19 + Vite + TypeScript + Tailwind + Supabase.

## Lancer en local

```bash
npm install
npm run dev        # http://localhost:8080
```

## Mode local (sans base de données Supabase)

Dans `.env`, positionnez :

```
VITE_USE_LOCAL_MODE=true
```

Toute l'application fonctionne alors **hors-ligne** : données, authentification et
téléversement d'images sont persistés dans le navigateur (IndexedDB). Les données de
démonstration (annonces, profils, boutiques) sont semées au premier lancement et
restituées telles quelles ensuite ; tout ce que vous créez (comptes, annonces,
favoris, messages) survit aux rechargements.

Pour réinitialiser les données locales : icône du site → « Effacer les données »
ou `localStorage.clear()` + suppression de la base `aladdin-local` dans DevTools.

Pour revenir au mode Supabase : `VITE_USE_LOCAL_MODE=false` (ou retirez la ligne).

## Scripts utiles

| Commande | Rôle |
|----------|------|
| `npm run dev` | Serveur de développement (port 8080) |
| `npm run build` | Build de production |
| `npm run test` | Tests Vitest |
| `npm run lint` | ESLint |
| `npm run typecheck` | Vérification TypeScript complète |
