import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { categoriesKeys } from '@/services/supabaseCategoriesService';
import { useSafeI18nWithRouter } from '@/lib/i18n/i18nContextWithRouter';

// Hook pour le prefetching intelligent des catégories
export const useCategoryPrefetch = () => {
  const queryClient = useQueryClient();
  const { language } = useSafeI18nWithRouter();

  // Précharger les catégories pour une langue spécifique
  const prefetchCategories = useCallback((lang?: string) => {
    const targetLanguage = lang || language;
    
    queryClient.prefetchQuery({
      queryKey: categoriesKeys.list(targetLanguage),
      queryFn: async () => {
        // Import dynamique pour éviter les imports circulaires
        const { fetchCategoriesFromSupabase } = await import('@/services/supabaseCategoriesService');
        return fetchCategoriesFromSupabase(targetLanguage);
      },
      staleTime: 1000 * 60 * 60 * 24, // 24 heures
    });
  }, [language, queryClient]);

  // Précharger les catégories featured
  const prefetchFeaturedCategories = useCallback((lang?: string) => {
    const targetLanguage = lang || language;
    
    queryClient.prefetchQuery({
      queryKey: categoriesKeys.featured(targetLanguage),
      queryFn: async () => {
        // Import dynamique pour éviter les imports circulaires
        const { supabase } = await import('@/integrations/supabase/client');
        const { createIcon } = await import('@/utils/iconMapper');
        
        const result = await supabase
          .from('categories_with_translations')
          .select('id, slug, name, icon, translations')
          .eq('is_active', true)
          .order('level', { ascending: true })
          .limit(10);
        
        // La vue `categories_with_translations` expose `icon` côté DB mais pas dans les types générés
        const data = result.data as unknown as Array<Record<string, unknown>> | null;
        const error = result.error;

        if (error) {
          throw new Error(`Impossible de charger les catégories featured: ${error.message}`);
        }

        return (data || []).map((category) => ({
          id: String(category.id || ''),
          slug: String(category.slug || ''),
          name: String(category.name || ''),
          icon: category.icon ? createIcon(String(category.icon)) : undefined,
          description: '',
          subcategories: [],
          href: `/category/${String(category.slug)}`,
        }));
      },
      staleTime: 1000 * 60 * 60 * 12, // 12 heures
    });
  }, [language, queryClient]);

  // Précharger les catégories au survol (avec délai pour éviter les requêtes inutiles)
  const prefetchOnHover = useCallback((callback: () => void, delay: number = 200) => {
    let timeoutId: ReturnType<typeof setTimeout>;
    
    return () => {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(callback, delay);
    };
  }, []);

  // Précharger les catégories au focus
  const prefetchOnFocus = useCallback((callback: () => void) => {
    return () => {
      // Précharger immédiatement au focus
      callback();
    };
  }, []);

  // Précharger les catégories pour les langues voisines
  const prefetchNeighborLanguages = useCallback(() => {
    const languages = ['fr', 'ar', 'en'];
    const currentIndex = languages.indexOf(language);
    
    // Précharger la langue actuelle et les langues voisines
    const languagesToPrefetch = [
      language,
      ...(currentIndex > 0 ? [languages[currentIndex - 1]] : []),
      ...(currentIndex < languages.length - 1 ? [languages[currentIndex + 1]] : []),
    ];

    languagesToPrefetch.forEach((lang, index) => {
      // Échelonner les requêtes pour éviter la surcharge
      setTimeout(() => {
        queryClient.prefetchQuery({
          queryKey: categoriesKeys.list(lang),
          queryFn: async () => {
            const { fetchCategoriesFromSupabase } = await import('@/services/supabaseCategoriesService');
            return fetchCategoriesFromSupabase(lang);
          },
          staleTime: 1000 * 60 * 60 * 24,
        });
        
        queryClient.prefetchQuery({
          queryKey: categoriesKeys.featured(lang),
          queryFn: async () => {
            const { supabase } = await import('@/integrations/supabase/client');
            const { createIcon } = await import('@/utils/iconMapper');
            
            const result = await supabase
              .from('categories_with_translations')
              .select('id, slug, name, icon, translations')
              .eq('is_active', true)
                .order('level', { ascending: true })
                .limit(10);
            
              const data = result.data as unknown as Array<Record<string, unknown>> | null;
            const error = result.error;

            if (error) {
              throw new Error(`Impossible de charger les catégories featured: ${error.message}`);
            }

            return (data || []).map((category) => ({
              id: String(category.id || ''),
              slug: String(category.slug || ''),
              name: String(category.name || ''),
              icon: category.icon ? createIcon(String(category.icon)) : undefined,
              description: '',
              subcategories: [],
              href: `/category/${String(category.slug)}`,
            }));
          },
          staleTime: 1000 * 60 * 60 * 12,
        });
      }, index * 100);
    });
  }, [language, queryClient]);

  // Précharger les catégories lors de l'interaction avec la navigation
  const prefetchOnNavigationInteraction = useCallback(() => {
    // Précharger les catégories pour la langue actuelle
    prefetchCategories();
    prefetchFeaturedCategories();
    
    // Précharger les langues voisines en arrière-plan
    setTimeout(() => {
      prefetchNeighborLanguages();
    }, 500);
  }, [prefetchCategories, prefetchFeaturedCategories, prefetchNeighborLanguages]);

  return {
    prefetchCategories,
    prefetchFeaturedCategories,
    prefetchOnHover,
    prefetchOnFocus,
    prefetchOnNavigationInteraction,
    prefetchNeighborLanguages,
  };
};

export default useCategoryPrefetch;
